import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream, statSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { isAbsolute, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { engines } from './adapters/index.mjs';
import { isMcpName } from './adapters/codex-app-server.mjs';
import { remoteOpenCodeConfig } from './adapters/opencode-ssh.mjs';
import { ApprovalRouter } from './approval-router.mjs';
import { cliEngines, createCliManager } from './cli-manager.mjs';
import { HubCoordinator } from './coordinator.mjs';
import { CronService, parseCron } from './cron.mjs';
import { HubDatabase } from './db.mjs';
import { createEngineOptions, efforts } from './engine-options.mjs';
import { HubError } from './hub-error.mjs';
import { listDirectories, listSshHosts, pickDirectory } from './local-fs.mjs';
import { createWecomNotifier, parseWecomWebhook, sendWecomTest } from './notifier.mjs';
import { AgentScheduler, sessionModes } from './scheduler.mjs';
import { findUpload, saveUpload, uploadBodyLimit } from './uploads.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/index.html', ['index.html', 'text/html']],
  ['/style.css', ['style.css', 'text/css']],
  ['/app.js', ['app.js', 'text/javascript']],
  ['/canvas.js', ['canvas.js', 'text/javascript']],
  ['/markdown.js', ['markdown.js', 'text/javascript']],
]);
const choices = {
  role: ['gm', 'manager', 'worker'],
  engine: engines,
  effort: efforts,
  permission_mode: ['readonly', 'workspace', 'auto', 'full'],
};
const mcpUpdateFields = [
  'agentId', 'name', 'engine', 'model', 'effort', 'service_tier', 'permission_mode', 'cwd', 'pinned',
  'archived', 'resetSession', 'auto_report_to', 'parent_agent_id', 'extra_config_json', 'system_prompt', 'require_approval',
  'handoff_summary',
];
const mcpCreateFields = [
  'name', 'role', 'engine', 'cwd', 'model', 'effort', 'service_tier', 'permission_mode',
  'auto_report_to', 'parent_agent_id', 'pinned', 'extra_config_json', 'system_prompt', 'require_approval',
];
const hubHeaders = ['x-hub-token', 'x-hub-caller-id', 'x-hub-caller-run-id'];
const isLoopback = address => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address);

function reply(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

async function readBody(req, { limit = 4 * 1024 * 1024, tooLarge = '请求超过 4 MiB', allowEmpty = false } = {}) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) {
      req.resume();
      throw new HubError(413, 'TOO_LARGE', tooLarge);
    }
    chunks.push(chunk);
  }
  if (allowEmpty && !size) return {};
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body && typeof body === 'object' && !Array.isArray(body)) return body;
  } catch { /* The caller receives a 400 for invalid JSON. */ }
  throw new HubError(400, 'INVALID_JSON', '请求正文需要是 JSON 对象');
}

function invalid(field) {
  throw new HubError(400, 'INVALID_INPUT', '无效字段：' + field);
}

function isCliArgument(value) {
  return typeof value === 'string' && !value.startsWith('-') && !/[\0\r\n]/.test(value);
}

function settingInteger(key, value, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) invalid(key);
  return value;
}

function settingDirectory(value) {
  if (typeof value !== 'string' || value.includes('\0') || !isAbsolute(value) ||
      (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(value))) invalid('default_cwd');
  let directory;
  try { directory = statSync(value, { throwIfNoEntry: false }); } catch { /* Unusable directory. */ }
  if (!directory?.isDirectory()) invalid('default_cwd');
  return resolve(value);
}

function settingWebhook(value, key) {
  if (value === null || (typeof value === 'string' && !value.trim())) return null;
  if (!parseWecomWebhook(value)) invalid(key);
  return value.trim();
}

function settingsPatch(body) {
  const patch = {};
  for (const [key, value] of Object.entries(body)) {
    if (key === 'max_chain_depth') patch[key] = settingInteger(key, value, 0, 30);
    else if (key === 'idle_session_minutes') patch[key] = settingInteger(key, value, 1, 120);
    else if (key === 'approval_escalation_minutes') patch[key] = settingInteger(key, value, 0, 120);
    else if (key === 'auto_handoff_tokens') patch[key] = settingInteger(key, value, 0, 2000000);
    else if (key === 'auto_handoff_turns') patch[key] = settingInteger(key, value, 0, 500);
    else if (key === 'default_cwd') patch[key] = settingDirectory(value);
    else if (key === 'wecom_webhook') patch[key] = settingWebhook(value, key);
    else invalid(key);
  }
  return patch;
}

function taskFields({ prompt, idempotencyKey, queue, sessionMode }) {
  if (typeof prompt !== 'string' || !prompt.trim()) invalid('prompt');
  if (idempotencyKey !== undefined && (typeof idempotencyKey !== 'string' || !idempotencyKey.trim())) invalid('idempotencyKey');
  if (queue !== undefined && typeof queue !== 'boolean') invalid('queue');
  if (sessionMode !== undefined && !sessionModes.includes(sessionMode)) invalid('sessionMode');
  return { prompt, idempotencyKey, queue, sessionMode };
}

function agentFields(body, current) {
  const creating = !current;
  const fields = {};
  for (const [key, allowed] of Object.entries(choices)) {
    if (key === 'role' && !creating) continue;
    if (body[key] === undefined) continue;
    if (!allowed.includes(body[key]) && !(key === 'effort' && body[key] === null)) invalid(key);
    fields[key] = body[key];
  }
  for (const key of ['name', 'cwd', 'model', 'service_tier', 'parent_agent_id', 'auto_report_to']) {
    if (body[key] === undefined) continue;
    const required = key === 'name' || key === 'cwd';
    if (typeof body[key] !== 'string' && !(body[key] === null && !required)) invalid(key);
    const value = body[key]?.trim() || null;
    if (required && !value) invalid(key);
    if (key === 'service_tier' && value && !/^[a-z0-9_-]+$/i.test(value)) invalid(key);
    fields[key] = value;
  }
  if (creating) {
    for (const key of ['name', 'role', 'engine', 'cwd']) if (!fields[key]) invalid(key);
  }
  for (const key of ['pinned', 'archived', 'require_approval']) {
    if (body[key] === undefined) continue;
    if (![true, false, 0, 1].includes(body[key])) invalid(key);
    fields[key] = Number(body[key]);
  }
  if (body.system_prompt !== undefined) {
    const prompt = body.system_prompt;
    if (prompt !== null && (typeof prompt !== 'string' || [...prompt].length > 16000)) invalid('system_prompt');
    fields.system_prompt = prompt;
  }
  if (body.handoff_summary !== undefined) {
    const summary = body.handoff_summary;
    if (summary !== null && (typeof summary !== 'string' || [...summary].length > 16000)) invalid('handoff_summary');
    if (summary?.trim()) {
      fields.handoff_summary = summary;
      fields.handoff_updated_at = new Date().toISOString();
      if (!current?.session_id) fields.handoff_pending = 1;
    } else {
      fields.handoff_summary = null;
      fields.handoff_updated_at = null;
      fields.handoff_pending = 0;
    }
  }
  if (body.extra_config_json !== undefined) {
    let extra;
    try {
      extra = typeof body.extra_config_json === 'string' ? JSON.parse(body.extra_config_json) : body.extra_config_json;
    } catch { invalid('extra_config_json'); }
    if (extra !== null && (!extra || typeof extra !== 'object' || Array.isArray(extra))) invalid('extra_config_json');
    if (extra?.agent !== undefined && (!isCliArgument(extra.agent) || !extra.agent.trim())) invalid('agent');
    if (extra?.project !== undefined && !isCliArgument(extra.project)) invalid('project');
    if (extra?.addDirs !== undefined && (!Array.isArray(extra.addDirs) ||
      extra.addDirs.some(dir => !isCliArgument(dir) || !dir.trim()))) invalid('addDirs');
    for (const key of ['disableApps', 'keepDesktopPlugins']) {
      if (extra?.[key] !== undefined && typeof extra[key] !== 'boolean') invalid(key);
    }
    if (extra?.disabledMcps !== undefined && (!Array.isArray(extra.disabledMcps) ||
      !extra.disabledMcps.every(isMcpName))) invalid('disabledMcps');
    fields.extra_config_json = extra === null ? null : JSON.stringify(extra);
  }
  const engine = fields.engine ?? current?.engine;
  if (engine === 'opencode-ssh') {
    if (body.cwd !== undefined && /[\0\r\n]/.test(body.cwd)) invalid('cwd');
    remoteOpenCodeConfig({ ...current, ...fields });
  } else if (fields.cwd !== undefined || (current && fields.engine !== undefined && fields.engine !== current.engine)) {
    const cwd = fields.cwd ?? current.cwd;
    if (cwd.includes('\0') || !isAbsolute(cwd) || !statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) invalid('cwd');
    fields.cwd = resolve(cwd);
  }
  return fields;
}

export function createHubServer({
  dataDir = resolve(root, 'data'), getAdapter, heartbeatMs = 15000, defaultCwd = resolve(root), maxChainDepth, wecom, sshHome,
  cronIntervalMs, enableCron = true, engineOptions = createEngineOptions(), cliManager = createCliManager(),
  fetchImpl = wecom?.fetchImpl ?? fetch,
} = {}) {
  const internalToken = randomBytes(32).toString('hex');
  const uploadDir = resolve(dataDir, 'uploads');
  const db = new HubDatabase(resolve(dataDir, 'hub.sqlite'));
  const { webhook = process.env.AGENT_HUB_WECOM_WEBHOOK } = wecom ?? {};
  const defaults = {
    max_chain_depth: maxChainDepth ?? Number(process.env.AGENT_HUB_MAX_CHAIN_DEPTH ?? 6),
    idle_session_minutes: 10, approval_escalation_minutes: 0, default_cwd: defaultCwd,
    auto_handoff_tokens: 100000, auto_handoff_turns: 20,
    wecom_webhook: parseWecomWebhook(webhook) ? webhook.trim() : null,
  };
  const savedSettings = db.getSettings();
  let settings = { ...defaults, ...savedSettings };
  const scheduler = new AgentScheduler(db, { logDir: resolve(dataDir, 'logs'), uploadDir, getAdapter, getHubContext });
  function applyAutoHandoffSettings() {
    scheduler.setAutoHandoff({ tokens: settings.auto_handoff_tokens, turns: settings.auto_handoff_turns });
  }
  applyAutoHandoffSettings();
  const cron = new CronService(db, scheduler, { intervalMs: cronIntervalMs, enabled: enableCron });
  const notify = createWecomNotifier({ getWebhook: () => settings.wecom_webhook, fetchImpl });
  const notifyRun = (run, warning, interaction) => notify(db.getAgent(run.agent_id), run, warning, interaction);
  const coordinator = new HubCoordinator(db, scheduler, {
    maxChainDepth: settingInteger('max_chain_depth', settings.max_chain_depth, 0, 30), onChainDepthExceeded: notifyRun,
  });
  const approvalRouter = new ApprovalRouter(db, scheduler, {
    escalationTimeoutMs: settings.approval_escalation_minutes * 60 * 1000,
  });
  if (!getAdapter || savedSettings.idle_session_minutes !== undefined) {
    scheduler.setIdleTimeoutMs(settings.idle_session_minutes * 60 * 1000);
  }
  const unsubscribeNotifier = scheduler.onRunFinished(notifyRun);
  const unsubscribeApprovalNotifier = scheduler.subscribe(event => {
    const { type, payload } = event;
    const escalated = type === 'approval_escalated';
    if (escalated ? !payload.toHuman :
      !['approval_required', 'interaction_required'].includes(type) || payload.assignee_type === 'agent') return;
    const run = db.getRun(event.run_id);
    const interaction = type === 'interaction_required' || (escalated && payload.targetType === 'interaction');
    if (run) void notifyRun(run, undefined, interaction ? payload : undefined);
  });
  if (!db.listAgents(true).some(agent => agent.role === 'gm')) {
    db.createAgent({ name: '总经理', role: 'gm', engine: 'agy', cwd: settings.default_cwd, pinned: 1 });
  }
  const streams = new Set();
  let picker;
  let cachedEngineOptions;
  let loadingEngineOptions;
  const engineOptionsWithoutProbes = createEngineOptions({ loadAgy: () => '', loadOpenCode: () => '' });

  function settingsResponse() {
    return {
      settings,
      runtime: { nodeVersion: process.version, platform: process.platform, dataDir, port: server.address()?.port },
    };
  }

  async function loadEngineOptions(refresh = false, upgradedEngine) {
    if (cliEngines.some(engine => engine !== upgradedEngine &&
        (scheduler.isEnginePaused(engine) || cliManager.isUpgrading?.(engine)))) {
      return cachedEngineOptions ?? engineOptionsWithoutProbes();
    }
    loadingEngineOptions ??= Promise.resolve().then(() => engineOptions(refresh)).then(options => {
      cachedEngineOptions = options;
      return options;
    }).finally(() => { loadingEngineOptions = undefined; });
    return loadingEngineOptions;
  }

  async function upgradeEngine(engine) {
    if (!cliEngines.includes(engine)) invalid('engine');
    if (scheduler.hasActiveEngine(engine)) throw new HubError(409, 'BUSY', '该引擎有运行中的任务，请稍候');
    scheduler.pauseEngine(engine);
    try {
      await loadingEngineOptions?.catch(() => {});
      await scheduler.evictEngineSessions(engine);
      const result = await cliManager.upgrade(engine);
      if (result.ok) await loadEngineOptions(true, engine);
      return result;
    } finally {
      scheduler.resumeEngine(engine);
    }
  }

  function tokenFor(callerId, runId) {
    return createHmac('sha256', internalToken).update(JSON.stringify([callerId, runId])).digest('hex');
  }

  function getHubContext(agent, run, { persistent = false } = {}) {
    const address = server.address();
    if (!address || typeof address === 'string') return;
    const host = { '127.0.0.1': '127.0.0.1', '0.0.0.0': '127.0.0.1', '::1': '[::1]', '::': '[::1]' }[address.address];
    const runId = persistent ? 'active' : run.id;
    if (host) return {
      url: 'http://' + host + ':' + address.port, token: tokenFor(agent.id, runId), callerId: agent.id, runId,
    };
  }

  function sse(res, agentId) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    res.write(': connected\n\n');
    const unsubscribe = scheduler.subscribe(event => {
      if (!res.writableEnded && (!agentId || event.agent_id === agentId)) {
        res.write('id: ' + event.id + '\ndata: ' + JSON.stringify(event) + '\n\n');
      }
    });
    const timer = setInterval(() => {
      if (!res.writableEnded) res.write(': heartbeat\n\n');
    }, heartbeatMs);
    streams.add(res);
    res.once('close', () => {
      clearInterval(timer);
      unsubscribe();
      streams.delete(res);
    });
  }

  function getAgent(id) {
    const agent = db.getAgent(id);
    if (!agent) throw new HubError(404, 'NOT_FOUND', '角色不存在');
    return agent;
  }

  function getSchedule(id) {
    const schedule = db.getSchedule(id);
    if (!schedule) throw new HubError(404, 'NOT_FOUND', '定时任务不存在');
    return schedule;
  }

  function getRun(id) {
    const run = db.getRun(id);
    if (!run) throw new HubError(404, 'NOT_FOUND', '轮次不存在');
    return run;
  }

  function runEvents(runId) {
    return db.listEvents(runId).map(event => ({ ...event, payload: JSON.parse(event.payload_json) }));
  }

  async function updateAgent(current, body, fields) {
    coordinator.validateParent(current.role, fields.parent_agent_id, current.id);
    if (body.resetSession !== undefined && typeof body.resetSession !== 'boolean') invalid('resetSession');
    if (body.resetSession || (fields.engine && fields.engine !== current.engine) ||
      (fields.cwd && fields.cwd !== current.cwd)) fields.session_id = null;
    if (current.engine === 'opencode-ssh' && (fields.engine ?? current.engine) === 'opencode-ssh' &&
        fields.extra_config_json !== undefined && fields.session_id !== null) {
      const before = remoteOpenCodeConfig(current);
      const after = remoteOpenCodeConfig({ ...current, ...fields });
      if (before.sshHost !== after.sshHost || before.remoteBin !== after.remoteBin) fields.session_id = null;
    }
    if (fields.session_id === null) {
      fields.session_turns = 0;
      fields.session_input_tokens = 0;
    }
    if (body.resetSession) fields.handoff_pending = 0;
    if (scheduler.activeRuns.has(current.id) && (fields.session_id === null || fields.archived)) {
      throw new HubError(409, 'BUSY', '请等待当前轮次结束后再修改会话或归档');
    }
    const updated = db.updateAgent(current.id, fields);
    if (updated.archived && !current.archived) approvalRouter.reviewerArchived(updated);
    if (body.resetSession || ['cwd', 'engine', 'extra_config_json', 'archived']
      .some(key => updated[key] !== current[key])) await scheduler.evictSession?.(current.id);
    return updated;
  }

  async function deleteAgent(id) {
    const agent = getAgent(id);
    if (agent.role === 'gm' && !db.listAgents(Boolean(agent.archived)).some(other => other.id !== id && other.role === 'gm')) {
      throw new HubError(409, 'LAST_GM', '不能删除唯一的总经理角色');
    }
    if (scheduler.activeRuns.has(id)) throw new HubError(409, 'BUSY', '运行中的角色无法删除');
    db.deleteAgent(id);
    await scheduler.evictSession?.(id);
  }

  function scheduleFields(body, current, checkAgent = getAgent) {
    const fields = {};
    for (const key of ['agent_id', 'name', 'prompt']) {
      const value = body[key];
      if (current && value === undefined) continue;
      if (typeof value !== 'string' || !value.trim()) invalid(key);
      fields[key] = key === 'prompt' ? value : value.trim();
    }
    if (fields.agent_id !== undefined) checkAgent(fields.agent_id);
    if (body.enabled !== undefined) {
      if (![true, false, 0, 1].includes(body.enabled)) invalid('enabled');
      fields.enabled = Number(body.enabled);
    } else if (!current) fields.enabled = 1;
    if (body.session_mode !== undefined) {
      if (!['ephemeral', 'fresh', 'continue'].includes(body.session_mode)) invalid('session_mode');
      fields.session_mode = body.session_mode;
    } else if (!current) fields.session_mode = 'ephemeral';

    let parsed;
    if (!current || body.cron_expr !== undefined) {
      parsed = parseCron(body.cron_expr);
      fields.cron_expr = parsed.expr;
    }
    if (!current || (parsed && parsed.expr !== current.cron_expr) ||
        (fields.enabled !== undefined && fields.enabled !== current.enabled)) {
      fields.next_run_at = (fields.enabled ?? current.enabled)
        ? (parsed ?? parseCron(current.cron_expr)).nextRun()?.toISOString() ?? null
        : null;
    }
    return fields;
  }

  function callScheduleMcp(caller, name, args) {
    if (name === 'list_schedules') {
      if (args.agentId !== undefined && (typeof args.agentId !== 'string' || !args.agentId.trim())) invalid('agentId');
      return coordinator.listSchedules(caller, args.agentId);
    }
    let schedule;
    if (name !== 'create_schedule') {
      if (typeof args.scheduleId !== 'string' || !args.scheduleId.trim()) invalid('scheduleId');
      schedule = getSchedule(args.scheduleId);
      coordinator.scheduleTarget(caller, schedule.agent_id);
    }
    if (name === 'delete_schedule') {
      db.deleteSchedule(schedule.id);
      return { deleted: true, scheduleId: schedule.id };
    }
    if (name === 'run_schedule') return cron.triggerNow(schedule.id);

    const fields = scheduleFields({ ...args, agent_id: args.agentId }, schedule,
      agentId => coordinator.scheduleTarget(caller, agentId));
    return schedule ? db.updateSchedule(schedule.id, fields) : db.createSchedule(fields);
  }

  function callApprovalMcp(caller, name, args) {
    if (name === 'list_pending_approvals') {
      if (args.includeSubordinateReviews !== undefined && typeof args.includeSubordinateReviews !== 'boolean') {
        invalid('includeSubordinateReviews');
      }
      return approvalRouter.listPending(caller, args);
    }
    const { targetType, id } = args;
    if (!['interaction', 'dispatch'].includes(targetType)) invalid('targetType');
    if (typeof id !== 'string' || !id.trim()) invalid('id');
    if (name === 'escalate_approval') {
      if (typeof args.note !== 'string' || !args.note.trim()) invalid('note');
      return approvalRouter.escalate(targetType, id, { fromAgent: caller, note: args.note.trim() });
    }
    approvalRouter.checkDecision(caller, targetType, id);
    if (targetType === 'interaction') return scheduler.respondInteraction(id, args.response);
    if (!['approve', 'reject'].includes(args.decision)) invalid('decision');
    if (args.reason !== undefined && typeof args.reason !== 'string') invalid('reason');
    const reason = args.reason?.trim() || undefined;
    return args.decision === 'approve' ? scheduler.approveRun(id, reason) : coordinator.reject(id, reason, { byAgent: caller });
  }

  async function callMcp(req) {
    const [token, callerId, runId] = hubHeaders.map(header => req.headers[header]);
    if (!isLoopback(req.socket.remoteAddress) || typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token) ||
        typeof callerId !== 'string' || typeof runId !== 'string' ||
        !timingSafeEqual(Buffer.from(token, 'hex'), Buffer.from(tokenFor(callerId, runId), 'hex'))) {
      throw new HubError(403, 'FORBIDDEN', '内部管理凭证无效');
    }
    const { name, arguments: args } = await readBody(req);
    const { agent: caller, run } = coordinator.caller(callerId, runId);
    if (!args || typeof args !== 'object' || Array.isArray(args)) invalid('arguments');
    if (['list_pending_approvals', 'decide_approval', 'escalate_approval'].includes(name)) {
      return callApprovalMcp(caller, name, args);
    }
    if (name === 'list_agents') {
      if (args.includeArchived !== undefined && typeof args.includeArchived !== 'boolean') invalid('includeArchived');
      return coordinator.list(caller, args.includeArchived);
    }
    if (name === 'create_agent') {
      for (const field of Object.keys(args)) if (!mcpCreateFields.includes(field)) invalid(field);
      return coordinator.create(caller, agentFields(args));
    }
    if (name === 'list_engine_options') {
      if (args.refresh !== undefined && typeof args.refresh !== 'boolean') invalid('refresh');
      return await loadEngineOptions(args.refresh === true);
    }
    if (name === 'list_ssh_hosts') return { hosts: await listSshHosts(sshHome) };
    if (['list_schedules', 'create_schedule', 'update_schedule', 'delete_schedule', 'run_schedule'].includes(name)) {
      return callScheduleMcp(caller, name, args);
    }
    if (name === 'read_run' || name === 'retry_run') {
      if (typeof args.runId !== 'string' || !args.runId.trim()) invalid('runId');
      const targetRun = getRun(args.runId);
      if (name === 'retry_run') {
        if (args.queue !== undefined && typeof args.queue !== 'boolean') invalid('queue');
        return coordinator.retry(caller, run, targetRun, args.queue);
      }
      if (targetRun.agent_id !== caller.id) coordinator.target(caller, targetRun.agent_id, 'read_agent');
      if (args.includeEvents !== undefined && typeof args.includeEvents !== 'boolean') invalid('includeEvents');
      return { run: targetRun, ...(args.includeEvents ? { events: runEvents(targetRun.id) } : {}) };
    }
    if (!['send_task', 'read_agent', 'stop_agent', 'update_agent', 'delete_agent', 'handoff_agent'].includes(name)) {
      throw new HubError(404, 'NOT_FOUND', '管理工具不存在');
    }
    if (typeof args.agentId !== 'string' || !args.agentId.trim()) invalid('agentId');
    const target = coordinator.target(caller, args.agentId, name === 'handoff_agent' ? 'update_agent' : name);
    if (name === 'handoff_agent') {
      const { run: handoff } = scheduler.handoffAgent(target.id);
      return { runId: handoff.id, status: handoff.status };
    }
    if (name === 'send_task') return coordinator.send(caller, run, target, taskFields(args));
    if (name === 'read_agent') {
      const limit = args.recentRuns === undefined ? 5 : args.recentRuns;
      if (!Number.isSafeInteger(limit) || limit < 0) invalid('recentRuns');
      return coordinator.read(target, Math.min(limit, 20));
    }
    if (name === 'stop_agent') {
      const stopped = await scheduler.stopAgent(target.id);
      return { runId: stopped.id, status: stopped.status };
    }
    if (name === 'delete_agent') {
      await deleteAgent(target.id);
      return { deleted: true, agentId: target.id };
    }
    for (const field of Object.keys(args)) if (!mcpUpdateFields.includes(field)) invalid(field);
    const fields = agentFields(args, target);
    coordinator.checkParentTarget(caller, fields.parent_agent_id);
    coordinator.checkReportTarget(caller, fields.auto_report_to);
    return updateAgent(target, args, fields);
  }

  async function route(req, res) {
    const host = req.headers.host ?? '';
    const bound = server.address()?.address;
    if (['127.0.0.1', '::1'].includes(bound) && !/^(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(host)) {
      throw new HubError(403, 'FORBIDDEN_HOST', '请通过本机地址访问');
    }
    if (req.headers.origin && req.headers.origin !== 'http://' + host) {
      throw new HubError(403, 'FORBIDDEN_ORIGIN', '请求来源与控制台地址不一致');
    }
    const url = new URL(req.url, 'http://localhost');
    const { pathname } = url;
    const { method } = req;
    if (method === 'POST' && pathname === '/api/internal/mcp') return reply(res, 200, await callMcp(req));
    if (hubHeaders.some(header => req.headers[header] !== undefined)) {
      throw new HubError(403, 'FORBIDDEN', '内部管理凭证只可用于 MCP 调用');
    }
    if (pathname === '/api/settings') {
      if (method === 'GET') return reply(res, 200, settingsResponse());
      if (method === 'PATCH') {
        const patch = settingsPatch(await readBody(req));
        settings = { ...defaults, ...db.setSettings(patch) };
        applyAutoHandoffSettings();
        coordinator.maxChainDepth = settings.max_chain_depth;
        if (patch.idle_session_minutes !== undefined) scheduler.setIdleTimeoutMs(settings.idle_session_minutes * 60 * 1000);
        if (patch.approval_escalation_minutes !== undefined) {
          approvalRouter.setEscalationTimeoutMs(settings.approval_escalation_minutes * 60 * 1000);
        }
        return reply(res, 200, settingsResponse());
      }
    }
    if (method === 'POST' && pathname === '/api/settings/test-wecom') {
      const { webhook = settings.wecom_webhook } = await readBody(req, { allowEmpty: true });
      const target = settingWebhook(webhook, 'webhook');
      if (!target) invalid('webhook');
      try {
        await sendWecomTest(target, { fetchImpl });
      } catch (error) {
        return reply(res, 502, { error: 'WECOM_FAILED', message: error.message });
      }
      return reply(res, 200, { ok: true });
    }
    const engineUpgrade = pathname.match(/^\/api\/engines\/([^/]+)\/upgrade$/);
    if (method === 'POST' && engineUpgrade) return reply(res, 200, await upgradeEngine(engineUpgrade[1]));
    if (method === 'GET') {
      if (pathname === '/api/health') return reply(res, 200, { ok: true, active: scheduler.getActiveState() });
      if (pathname === '/api/engines/versions') {
        return reply(res, 200, { engines: await cliManager.checkAll({ refresh: url.searchParams.get('refresh') === '1' }) });
      }
      if (pathname === '/api/engines/options') {
        return reply(res, 200, await loadEngineOptions(url.searchParams.get('refresh') === '1'));
      }
      if (pathname === '/api/fs/list') return reply(res, 200, await listDirectories(url.searchParams.get('path')));
      if (pathname === '/api/fs/ssh-hosts') return reply(res, 200, { hosts: await listSshHosts(sshHome) });
      if (pathname === '/api/approvals') return reply(res, 200, db.listApprovals());
      if (pathname === '/api/interactions') return reply(res, 200, scheduler.listPendingInteractions(url.searchParams.get('agentId')));
      if (pathname === '/api/schedules') return reply(res, 200, db.listSchedules(url.searchParams.get('agentId')));
      if (pathname === '/api/activity') {
        const limit = Number(url.searchParams.get('limit') ?? 50);
        if (!Number.isSafeInteger(limit) || limit < 0) invalid('limit');
        const agentId = url.searchParams.get('agentId');
        const status = url.searchParams.get('status');
        return reply(res, 200, db.listActivity({ limit: Math.min(limit, 200), agentId, status }));
      }
      if (pathname.startsWith('/api/uploads/')) {
        const image = findUpload(uploadDir, pathname.slice('/api/uploads/'.length));
        if (!image) throw new HubError(404, 'NOT_FOUND', '图片不存在');
        res.writeHead(200, { 'Content-Type': image.mime, 'Content-Length': image.size, 'X-Content-Type-Options': 'nosniff' });
        return pipeline(createReadStream(image.path), res);
      }
      if (pathname === '/api/events') return sse(res, url.searchParams.get('agentId'));
      if (pathname === '/api/agents') {
        const agents = db.listAgents(url.searchParams.get('includeArchived') === '1');
        return reply(res, 200, agents.map(agent => {
          const interactions = scheduler.listPendingInteractions(agent.id);
          const internal = interactions.filter(info => info.assignee_type === 'agent').length;
          return {
            ...agent, pending_interactions: interactions.length - internal, internal_interactions: internal,
            can_steer: scheduler.canSteer(agent.id),
          };
        }));
      }
      if (assets.has(pathname)) {
        const [file, mime] = assets.get(pathname);
        const content = readFileSync(new URL('public/' + file, import.meta.url));
        res.writeHead(200, { 'Content-Type': mime + '; charset=utf-8' });
        return res.end(content);
      }
      const runId = pathname.match(/^\/api\/runs\/([^/]+)\/events$/)?.[1];
      if (runId) {
        getRun(runId);
        return reply(res, 200, runEvents(runId));
      }
    }
    if (method === 'POST' && pathname === '/api/stop-all') {
      const { includeQueued = true } = await readBody(req, { allowEmpty: true });
      if (typeof includeQueued !== 'boolean') invalid('includeQueued');
      return reply(res, 200, await scheduler.stopAll({ includeQueued }));
    }
    if (method === 'POST' && pathname === '/api/schedules') {
      return reply(res, 201, db.createSchedule(scheduleFields(await readBody(req))));
    }
    const scheduleMatch = pathname.match(/^\/api\/schedules\/([^/]+)(?:\/(run))?$/);
    if (scheduleMatch) {
      const [, id, action] = scheduleMatch;
      if (method === 'POST' && action === 'run') return reply(res, 202, cron.triggerNow(id));
      if (!action && method === 'PATCH') {
        const body = await readBody(req);
        const schedule = getSchedule(id);
        return reply(res, 200, db.updateSchedule(id, scheduleFields(body, schedule)));
      }
      if (!action && method === 'DELETE') {
        if (!db.deleteSchedule(id)) throw new HubError(404, 'NOT_FOUND', '定时任务不存在');
        res.writeHead(204);
        return res.end();
      }
    }
    const runAction = pathname.match(/^\/api\/runs\/([^/]+)\/(approve|reject|retry)$/);
    if (method === 'POST' && runAction) {
      const [, id, action] = runAction;
      const body = await readBody(req, { allowEmpty: true });
      if (action !== 'reject' && body.queue !== undefined && typeof body.queue !== 'boolean') invalid('queue');
      if (action === 'retry') return reply(res, 202, scheduler.retryRun(id, body.queue === true));
      if (body.reason !== undefined && typeof body.reason !== 'string') invalid('reason');
      const reason = body.reason?.trim() || undefined;
      return reply(res, 200, action === 'approve' ? scheduler.approveRun(id, reason) : coordinator.reject(id, reason));
    }
    if (method === 'POST' && pathname === '/api/uploads') {
      const body = await readBody(req, { limit: uploadBodyLimit, tooLarge: '图片超过 15 MiB' });
      return reply(res, 201, await saveUpload(uploadDir, body));
    }
    if (method === 'POST' && pathname === '/api/fs/pick-directory') {
      const { initialDir } = await readBody(req, { allowEmpty: true });
      if (picker) throw new HubError(409, 'BUSY', '系统目录窗口已打开');
      picker = new AbortController();
      const cancel = () => picker?.abort();
      res.once('close', cancel);
      try {
        const result = await pickDirectory(initialDir, picker.signal);
        if (!res.destroyed) return reply(res, 200, result);
      } finally {
        res.off('close', cancel);
        picker = undefined;
      }
      return;
    }
    if (method === 'POST' && pathname === '/api/agents') {
      const fields = agentFields(await readBody(req));
      coordinator.validateParent(fields.role, fields.parent_agent_id);
      coordinator.validateReportTarget(fields.auto_report_to);
      if (fields.role === 'gm') fields.pinned ??= 1;
      else if (fields.auto_report_to === undefined) {
        fields.auto_report_to = db.listAgents(true).find(agent => agent.role === 'gm')?.id;
      }
      return reply(res, 201, db.createAgent(fields));
    }

    const respondId = pathname.match(/^\/api\/interactions\/([^/]+)\/respond$/)?.[1];
    if (method === 'POST' && respondId) {
      return reply(res, 200, scheduler.respondInteraction(respondId, await readBody(req)));
    }

    const match = pathname.match(/^\/api\/agents\/([^/]+)(?:\/(runs|send|stop|steer|handoff))?$/);
    if (match) {
      const [, id, action] = match;
      if (method === 'GET' && action === 'runs') {
        getAgent(id);
        return reply(res, 200, db.listRuns(id));
      }
      if (method === 'POST' && action === 'send') {
        const body = await readBody(req);
        const attachments = body.attachments === undefined ? [] : body.attachments;
        if (!Array.isArray(attachments)) invalid('attachments');
        const attachmentIds = attachments.map(item => {
          if (!item || typeof item !== 'object' || Object.keys(item).length !== 1 ||
              !findUpload(uploadDir, item.id)) invalid('attachments');
          return item.id;
        });
        if (attachmentIds.length && (body.prompt === undefined || (typeof body.prompt === 'string' && !body.prompt.trim()))) {
          body.prompt = '请描述附图。';
        }
        const { prompt, ...options } = taskFields(body);
        const result = scheduler.sendTask(id, prompt, { ...options, attachmentIds });
        return reply(res, result.duplicate ? 200 : 202, result.run);
      }
      if (method === 'POST' && action === 'handoff') return reply(res, 202, scheduler.handoffAgent(id).run);
      if (method === 'POST' && action === 'stop') return reply(res, 202, await scheduler.stopAgent(id));
      if (method === 'POST' && action === 'steer') {
        const { prompt, attachments = [] } = await readBody(req);
        taskFields({ prompt });
        if (!Array.isArray(attachments)) invalid('attachments');
        const attachmentIds = attachments.map(item => {
          const id = typeof item === 'string' ? item : item?.id;
          if (typeof id !== 'string' || !id.trim() || (typeof item === 'object' && Object.keys(item).length !== 1)) {
            invalid('attachments');
          }
          return id;
        });
        return reply(res, 200, await scheduler.steerAgent(id, prompt, attachmentIds));
      }
      if (!action && method === 'PATCH') {
        const body = await readBody(req);
        const current = getAgent(id);
        const fields = agentFields(body, current);
        coordinator.validateReportTarget(fields.auto_report_to, id);
        return reply(res, 200, await updateAgent(current, body, fields));
      }
      if (!action && method === 'DELETE') {
        await deleteAgent(id);
        res.writeHead(204);
        return res.end();
      }
    }
    throw new HubError(404, 'NOT_FOUND', '请求路径不存在');
  }

  const server = createServer((req, res) => {
    route(req, res).catch(error => {
      if (error?.code === 'ERR_STREAM_PREMATURE_CLOSE') return;
      if (!(error instanceof HubError)) console.error(error);
      if (res.destroyed || res.headersSent) {
        if (!res.destroyed) res.end();
        return;
      }
      reply(res, error.status ?? 500, { error: error.code ?? 'INTERNAL_ERROR', message: error.status ? error.message : '服务内部错误' });
    });
  });
  // Recovery launches real turns, which need the bound port for their MCP context.
  server.once('listening', () => approvalRouter.recover());
  cron.start();

  async function close() {
    cron.stop();
    approvalRouter.close();
    coordinator.unsubscribe();
    unsubscribeNotifier?.();
    unsubscribeApprovalNotifier?.();
    picker?.abort();
    for (const stream of streams) stream.end();
    const stopped = new Promise((resolve, reject) => {
      server.close(error => error && error.code !== 'ERR_SERVER_NOT_RUNNING' ? reject(error) : resolve());
    });
    server.closeIdleConnections?.();
    await Promise.all([stopped, scheduler.close()]);
    db.close();
  }

  return { server, scheduler, coordinator, approvalRouter, cron, db, close };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { server, close } = createHubServer({ dataDir: process.env.AGENT_HUB_DATA_DIR });
  const port = Number(process.env.PORT ?? 18800);
  const host = process.env.HOST ?? '127.0.0.1';
  server.listen(port, host, () => console.log('Agent Hub http://' + host + ':' + server.address().port));
  let closing = false;
  const shutdown = () => {
    if (!closing) {
      closing = true;
      close().catch(error => { console.error(error); process.exitCode = 1; });
    }
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}
