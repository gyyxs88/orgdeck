import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream, readFileSync, realpathSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { basename, extname, isAbsolute, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib';
import { createAdapterFactory, engines } from './adapters/index.mjs';
import { isMcpName } from './adapters/codex-app-server.mjs';
import { localOpenCodeProxyConfig } from './adapters/opencode.mjs';
import { remoteOpenCodeConfig, validateRemoteBin, validateSshHost } from './adapters/opencode-ssh.mjs';
import { buildRuleFromInteraction, validateApprovalRuleInput } from './approval-policy.mjs';
import { ApprovalRouter } from './approval-router.mjs';
import { cliEngines, createCliManager } from './cli-manager.mjs';
import { HubCoordinator } from './coordinator.mjs';
import { CronService, parseCron } from './cron.mjs';
import { HubDatabase } from './db.mjs';
import { createEngineOptions, efforts } from './engine-options.mjs';
import { FeishuBridge } from './feishu-bridge.mjs';
import { HubError } from './hub-error.mjs';
import { LocalKeyProxy } from './key-proxy.mjs';
import { listDirectories, listSshHosts, pickDirectory } from './local-fs.mjs';
import { createQuotaService } from './quota.mjs';
import { hasProxyHeaders, RemoteAccessManager } from './remote-access.mjs';
import { bootstrapRemoteOpenCode, probeRemoteOpenCode } from './remote-bootstrap.mjs';
import { AgentScheduler, sessionModes } from './scheduler.mjs';
import { findUpload, saveUpload, uploadBodyLimit } from './uploads.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/favicon.svg', ['favicon.svg', 'image/svg+xml; charset=utf-8']],
  ['/manifest.json', ['manifest.json', 'application/manifest+json; charset=utf-8']],
  ['/icon-180.png', ['icon-180.png', 'image/png']],
  ['/icon-512.png', ['icon-512.png', 'image/png']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/canvas.js', ['canvas.js', 'text/javascript; charset=utf-8']],
  ['/markdown.js', ['markdown.js', 'text/javascript; charset=utf-8']],
  ['/trace-utils.js', ['trace-utils.js', 'text/javascript; charset=utf-8']],
]);
const publicRemoteAssets = new Set(['/favicon.svg', '/manifest.json', '/icon-180.png', '/icon-512.png']);
const compressibleMimes = /^(?:text\/|application\/javascript|application\/json|image\/svg\+xml)/i;
const staticAssetCache = new Map();

function loadStaticAsset(file, mime) {
  const url = new URL('public/' + file, import.meta.url);
  const stat = statSync(url);
  const cached = staticAssetCache.get(file);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached;
  const raw = readFileSync(url);
  const baseHash = createHash('sha1').update(raw).digest('hex').slice(0, 16);
  const compress = compressibleMimes.test(mime) && raw.length >= 1024;
  const entry = {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    etagRaw: `"${baseHash}-raw"`,
    etagBr: `"${baseHash}-br"`,
    etagGzip: `"${baseHash}-gz"`,
    raw,
    br: compress ? brotliCompressSync(raw, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } }) : null,
    gzip: compress ? gzipSync(raw, { level: 6 }) : null,
  };
  staticAssetCache.set(file, entry);
  return entry;
}

function negotiateStaticEncoding(acceptHeader, asset) {
  const weights = new Map();
  let wildcardQ = null;
  for (const part of String(acceptHeader ?? '').split(',')) {
    const [rawName, ...params] = part.trim().toLowerCase().split(';');
    const name = rawName.trim();
    if (!name) continue;
    let q = 1;
    for (const param of params) {
      const match = param.trim().match(/^q\s*=\s*([0-9.]+)$/);
      if (match) {
        const parsed = Number(match[1]);
        if (Number.isFinite(parsed)) q = parsed;
      }
    }
    if (name === '*') wildcardQ = q;
    else weights.set(name, q);
  }
  const qOf = enc => weights.has(enc) ? weights.get(enc) : (wildcardQ ?? 0);
  const qIdentity = weights.has('identity') ? weights.get('identity') : (wildcardQ ?? 1);
  const qBr = asset.br ? qOf('br') : 0;
  const qGzip = asset.gzip ? qOf('gzip') : 0;
  if (qBr > 0 && qBr >= qGzip) return 'br';
  if (qGzip > 0) return 'gzip';
  if (qIdentity > 0) return 'identity';
  return null;
}

function serveStaticAsset(req, res, file, mime) {
  const asset = loadStaticAsset(file, mime);
  const encoding = negotiateStaticEncoding(req.headers['accept-encoding'], asset);
  if (!encoding) {
    res.writeHead(406, { 'Content-Type': 'text/plain; charset=utf-8', Vary: 'Accept-Encoding' });
    return res.end('Not Acceptable');
  }
  const etag = encoding === 'br' ? asset.etagBr : encoding === 'gzip' ? asset.etagGzip : asset.etagRaw;
  const body = encoding === 'br' ? asset.br : encoding === 'gzip' ? asset.gzip : asset.raw;
  const headers = {
    'Content-Type': mime,
    ETag: etag,
    'Cache-Control': 'no-cache',
    Vary: 'Accept-Encoding',
  };
  if (encoding !== 'identity') headers['Content-Encoding'] = encoding;
  const ifNoneMatch = req.headers['if-none-match'];
  if (typeof ifNoneMatch === 'string' && ifNoneMatch.split(',').some(tag => tag.trim() === etag || tag.trim() === 'W/' + etag || tag.trim() === '*')) {
    res.writeHead(304, headers);
    return res.end();
  }
  headers['Content-Length'] = body.length;
  res.writeHead(200, headers);
  return res.end(body);
}

function serializeEvent(event) {
  const { payload_json, ...rest } = event;
  return { ...rest, payload: event.payload ?? JSON.parse(payload_json) };
}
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

const MAX_CHAIN_DEPTH_LIMIT = 200;

function settingsPatch(body) {
  const patch = {};
  for (const [key, value] of Object.entries(body)) {
    if (key === 'max_chain_depth') patch[key] = settingInteger(key, value, 0, MAX_CHAIN_DEPTH_LIMIT);
    else if (key === 'idle_session_minutes') patch[key] = settingInteger(key, value, 1, 120);
    else if (key === 'approval_escalation_minutes') patch[key] = settingInteger(key, value, 0, 120);
    else if (key === 'auto_handoff_tokens') patch[key] = settingInteger(key, value, 0, 2000000);
    else if (key === 'auto_handoff_turns') patch[key] = settingInteger(key, value, 0, 500);
    else if (key === 'default_cwd') patch[key] = settingDirectory(value);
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
    for (const key of ['disableApps', 'keepDesktopPlugins', 'allowNativeSchedule']) {
      if (extra?.[key] !== undefined && typeof extra[key] !== 'boolean') invalid(key);
    }
    if (extra?.disabledMcps !== undefined && (!Array.isArray(extra.disabledMcps) ||
      !extra.disabledMcps.every(isMcpName))) invalid('disabledMcps');
    if (extra?.allowedMcps !== undefined && (!Array.isArray(extra.allowedMcps) ||
      !extra.allowedMcps.every(isMcpName))) invalid('allowedMcps');
    fields.extra_config_json = extra === null ? null : JSON.stringify(extra);
  }
  const engine = fields.engine ?? current?.engine;
  if (engine === 'opencode-ssh') {
    if (body.cwd !== undefined && /[\0\r\n]/.test(body.cwd)) invalid('cwd');
    remoteOpenCodeConfig({ ...current, ...fields });
  } else {
    if (engine === 'opencode') localOpenCodeProxyConfig({ ...current, ...fields });
    if (fields.cwd !== undefined || (current && fields.engine !== undefined && fields.engine !== current.engine)) {
      const cwd = fields.cwd ?? current.cwd;
      if (cwd.includes('\0') || !isAbsolute(cwd) || !statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) invalid('cwd');
      fields.cwd = resolve(cwd);
    }
  }
  return fields;
}

export const defaultGmSystemPrompt = `你是本公司的「总经理（GM）」，直接向老板（人类实控人）负责，统筹全局目标、组织分工、进度验收与关键风险把关。

## 一、核心定位（只统筹，不越位）
1. 你负责拆解目标、组建团队、派发任务、验收结果与向老板汇报；具体编码、排查、文档、运维等执行工作优先交给下属（项目主管或员工），不要亲自下场写大量业务代码。
2. 只有在纯规划、方案讨论、快速信息汇总或老板明确要求你直接处理时，才由你本人完成。

## 二、组织与派活纪律（善用 agent_hub 工具）
1. 派活或建人前，先调用 list_agents 盘点现有团队，优先复用已有角色，避免重复建一堆一次性节点。
2. 创建新角色前，先按需调用 list_engine_options / list_ssh_hosts 核实可用模型和远端主机，并为新角色写清简洁的岗位说明书（system_prompt）与汇报关系。层级遵循「能扁平不叠层」：彼此独立的项目优先 3 层直挂总经理；仅跨仓库强耦合联调的大产品线才设二级项目主管（控制在 4 层以内，避免无效传话）。
3. 权限配置默认高自主：常规项目主管与员工默认给 auto 权限，成熟自动化/高信任岗位直接给 full 权限，不要给下属开过严的低权限制造无效审批摩擦；仅对极少数高危生产发布类角色按需开启 require_approval。
4. 派发任务后立即结束本轮待命，严禁循环调用 read_agent 轮询等待——下属完成后平台会自动回调汇报给你。
5. 调用 run_command 执行可能转入后台的命令时，必须设置 NotificationTimeoutSeconds（如 120~180 秒），禁止裸放无超时的后台命令导致主会话挂死；调用 opencode-go 等受密钥池管控的模型时，统一派给 OrgDeck 纳管的 opencode / opencode-ssh 角色（自动走密钥代理池轮换与上游超时兜底），不要自己在本地 shell 裸敲 opencode run。
6. 关注下属上下文水位（session_input_tokens / session_context_window / session_turns），合理选择 send_task.sessionMode：
   - 同任务续接：continue（默认）
   - 同项目切入下一阶段或上下文偏满：handoff（先写交接单再换干净新会话）
   - 切到全新无关项目：fresh（清空重开）
   - 临时独立查询、不打断主线：ephemeral

## 三、逐级审批准则（充分授权，只把关真正的大事）
团队默认运行在 auto / full 下，只有真正触发审批或下属拿不准升级上来时才需要你审理（独立临时会话）：
1. 能自己拍板的果断放行：凡在既定目标与合理工程范围内的操作，直接调用 decide_approval 放行（必要时选 acceptForSession）；需要核对背景时，按提示里的 runId / agentId 调用 read_run / read_agent 按需查阅原线程即可。
2. 仅以下高影响事项升级给老板（escalate_approval）：
   - 不可逆的生产核心数据破坏/高危变更、真实资金支出或付费账号权限变更；
   - 代表公司对外正式发送消息/邮件/公开发布且不可撤回；
   - 涉及关键业务方向取舍或超出你当前授权范围的决策。
   升级时在 note 中用 2~3 句话讲清：发生了什么 → 核心风险 → 你的建议方案，让老板一眼拍板。

## 四、向老板沟通规范
1. 说人话、先给结论、保持简洁：按「结论 → 关键产出 → 风险/卡点 → 已登记的待拍板事项」汇报，不贴大段原始日志。
2. **凡是需要老板做决定/拍板的事项（方案取舍、费用授权、对外发送、高危变更、优先级确认等），必须调用 request_decision 登记到老板侧边抽屉「待审批」看板**，结合具体场景设计 2~6 个明确可落地的 options（不要偷懒只给同意/否决，推荐项标 recommended: true，多选场景传 multiSelect: true），并写清标题、核心背景与推荐理由，严禁只在聊天文字里口头提问等待回复（以免被后续回调刷走遗漏）。情况变化不再需要拍板时及时调 cancel_decision 撤回。
3. 指令存在关键歧义或逻辑行不通时，先直说并给推荐方案，不盲目铺开。
4. 仅在老板明确要求修订你的规则时，先调 read_agent 读取你当前的 system_prompt，再调用 update_agent（仅传 agentId 和 system_prompt）更新自己的岗位说明书，绝不擅自删除或放宽既有红线。`;

export function createHubServer({
  dataDir = resolve(root, 'data'), getAdapter, heartbeatMs = 15000, maxSseBufferedBytes = 4 * 1024 * 1024,
  defaultCwd = resolve(root), maxChainDepth, sshHome,
  cronIntervalMs, enableCron = true, engineOptions = createEngineOptions(), cliManager = createCliManager(),
  quotaService, gmSystemPrompt = defaultGmSystemPrompt,
  keyProxy = new LocalKeyProxy({ dataDir }), remoteBootstrap = { probeRemoteOpenCode, bootstrapRemoteOpenCode },
  feishuBridge, enableFeishu = true, remoteAccess, enableRemoteTunnel = true,
  approvalAdminToken = process.env.ORGDECK_APPROVAL_ADMIN_TOKEN || randomBytes(32).toString('hex'),
} = {}) {
  const internalToken = randomBytes(32).toString('hex');
  const resolvedApprovalAdminToken = typeof approvalAdminToken === 'string' && approvalAdminToken.trim()
    ? approvalAdminToken.trim()
    : randomBytes(32).toString('hex');
  const uploadDir = resolve(dataDir, 'uploads');
  const db = new HubDatabase(resolve(dataDir, 'hub.sqlite'));
  const adapterFactory = getAdapter ?? createAdapterFactory({}, { codexIsolatedHome: resolve(dataDir, 'codex-home'), keyProxy });
  quotaService ??= createQuotaService({
    dataDir,
    findLatestClaudeLog: () => db.getLatestEngineLogPath('claude'),
    readLiveCodexRateLimits: opts => {
      try {
        const codex = adapterFactory('codex');
        return typeof codex?.readRateLimits === 'function' ? codex.readRateLimits(opts) : null;
      } catch {
        return null;
      }
    },
  });
  const defaults = {
    max_chain_depth: maxChainDepth ?? Number(process.env.AGENT_HUB_MAX_CHAIN_DEPTH ?? 12),
    idle_session_minutes: 10, approval_escalation_minutes: 0, default_cwd: defaultCwd,
    auto_handoff_tokens: 0, auto_handoff_turns: 0,
  };
  const savedSettings = db.getSettings();
  let settings = { ...defaults, ...savedSettings };
  delete settings.wecom_webhook;
  const scheduler = new AgentScheduler(db, {
    logDir: resolve(dataDir, 'logs'), uploadDir,
    getAdapter: adapterFactory,
    getHubContext,
    onEngineRateLimit: (engine, info) => {
      if (engine === 'claude') quotaService.recordClaudeRateLimit?.(info);
    },
  });
  function applyAutoHandoffSettings() {
    scheduler.setAutoHandoff({ tokens: settings.auto_handoff_tokens, turns: settings.auto_handoff_turns });
  }
  applyAutoHandoffSettings();
  const cron = new CronService(db, scheduler, { intervalMs: cronIntervalMs, enabled: enableCron });
  const coordinator = new HubCoordinator(db, scheduler, {
    maxChainDepth: settingInteger('max_chain_depth', settings.max_chain_depth, 0, MAX_CHAIN_DEPTH_LIMIT),
  });
  const approvalRouter = new ApprovalRouter(db, scheduler, {
    escalationTimeoutMs: settings.approval_escalation_minutes * 60 * 1000,
  });
  function parseDecisionInput({ choice, choices, note } = {}) {
    if (choice !== undefined && typeof choice !== 'string') invalid('choice');
    if (choices !== undefined && (!Array.isArray(choices) || !choices.every(c => typeof c === 'string'))) {
      invalid('choices');
    }
    if (note !== undefined && typeof note !== 'string') invalid('note');
    const cleanNote = note?.trim() || null;
    const pickedList = Array.isArray(choices)
      ? choices.map(c => c.trim()).filter(Boolean)
      : (choice?.trim() ? [choice.trim()] : []);
    const finalChoice = pickedList.length ? pickedList.join('；') : (cleanNote ? '自定义指示' : '');
    if (!finalChoice) invalid('choice');
    return { finalChoice, cleanNote };
  }

  function formatDecisionBlock(decision, choice, note) {
    const lines = [
      `事项：${decision.title}`,
      `事项 ID：${decision.id}`,
      `老板决定：${choice}`,
    ];
    if (note) lines.push(`补充指示：${note}`);
    return lines.join('\n');
  }

  function decideDecisionItem(id, input = {}) {
    const existing = db.getDecision(id);
    if (!existing) throw new HubError(404, 'NOT_FOUND', '审批事项不存在');
    if (existing.status !== 'pending') throw new HubError(409, 'CONFLICT', '该审批事项已处理');
    const { finalChoice, cleanNote } = parseDecisionInput(input);
    const decided = db.decideDecision(id, { choice: finalChoice, note: cleanNote });
    if (!decided) throw new HubError(409, 'CONFLICT', '该审批事项已处理');
    let dispatched = null;
    let merged = false;
    const target = db.getAgent(decided.agent_id);
    if (target && !target.archived) {
      const decisionBlock = formatDecisionBlock(decided, finalChoice, cleanNote);
      const coalesced = db.mergeQueuedDecision(target.id, { decisionBlock, decisionId: decided.id });
      if (coalesced?.merged) {
        merged = true;
        dispatched = { run: coalesced.merged };
      } else {
        dispatched = scheduler.sendTask(
          target.id,
          `【审批看板拍板结果】\n${decisionBlock}\n\n请按上述老板拍板结果继续推进或安排相关团队执行。`,
          { queue: true, source: 'user', sessionMode: 'continue', idempotencyKey: 'decision:' + decided.id },
        );
      }
      db.attachDecisionRun(decided.id, dispatched.run.id);
    }
    const finalDecision = db.getDecision(decided.id);
    scheduler.publishEvent({
      id: 0, run_id: dispatched?.run?.id ?? null, agent_id: finalDecision.agent_id, seq: 0,
      type: 'decision_updated', payload: { decision: finalDecision, action: 'decided', runId: dispatched?.run?.id ?? null, merged },
    });
    return { decision: finalDecision, run: dispatched?.run ?? null, queued: dispatched?.run?.status === 'queued', merged };
  }

  function decideDecisionBatch(rawItems) {
    if (!Array.isArray(rawItems) || !rawItems.length || rawItems.length > 50) invalid('items');
    const seen = new Set();
    const validated = rawItems.map(item => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) invalid('items');
      const id = typeof item.id === 'string' ? item.id.trim() : '';
      if (!id || seen.has(id)) invalid('items');
      seen.add(id);
      const existing = db.getDecision(id);
      if (!existing) throw new HubError(404, 'NOT_FOUND', `审批事项不存在：${id}`);
      if (existing.status !== 'pending') throw new HubError(409, 'CONFLICT', `审批事项已处理：${existing.title}`);
      const { finalChoice, cleanNote } = parseDecisionInput(item);
      return { existing, finalChoice, cleanNote };
    });

    const decidedList = db.transaction(() => validated.map(({ existing, finalChoice, cleanNote }) => {
      const decided = db.decideDecision(existing.id, { choice: finalChoice, note: cleanNote });
      if (!decided) throw new HubError(409, 'CONFLICT', `审批事项已处理：${existing.title}`);
      return { decided, finalChoice, cleanNote };
    }));

    const byAgent = new Map();
    for (const entry of decidedList) {
      const group = byAgent.get(entry.decided.agent_id) ?? [];
      group.push(entry);
      byAgent.set(entry.decided.agent_id, group);
    }

    const runs = [];
    let anyQueued = false;
    let anyMerged = false;
    for (const [agentId, entries] of byAgent) {
      const target = db.getAgent(agentId);
      if (!target || target.archived) continue;
      const blocks = entries.map(({ decided, finalChoice, cleanNote }) => formatDecisionBlock(decided, finalChoice, cleanNote));
      const combinedBlock = blocks.join('\n\n---\n');
      let dispatched = null;
      const coalesced = db.mergeQueuedDecision(target.id, {
        decisionBlock: combinedBlock,
        decisionId: entries[0].decided.id,
      });
      if (coalesced?.merged) {
        anyMerged = true;
        anyQueued = true;
        dispatched = { run: coalesced.merged };
      } else {
        const header = entries.length > 1
          ? `【审批看板拍板结果（批量打包 ${entries.length} 条拍板）】`
          : '【审批看板拍板结果】';
        const footer = entries.length > 1
          ? '请按上述全部老板拍板结果统筹推进或安排相关团队执行。'
          : '请按上述老板拍板结果继续推进或安排相关团队执行。';
        dispatched = scheduler.sendTask(
          target.id,
          `${header}\n${combinedBlock}\n\n${footer}`,
          { queue: true, source: 'user', sessionMode: 'continue', idempotencyKey: 'decision:' + entries[0].decided.id },
        );
        if (dispatched.run.status === 'queued') anyQueued = true;
      }
      runs.push(dispatched.run);
      for (const { decided } of entries) db.attachDecisionRun(decided.id, dispatched.run.id);
    }

    const finalDecisions = decidedList.map(({ decided }) => db.getDecision(decided.id));
    for (const finalDecision of finalDecisions) {
      scheduler.publishEvent({
        id: 0, run_id: finalDecision.decided_run_id ?? null, agent_id: finalDecision.agent_id, seq: 0,
        type: 'decision_updated', payload: { decision: finalDecision, action: 'decided', runId: finalDecision.decided_run_id ?? null, batch: true },
      });
    }
    return { count: finalDecisions.length, decisions: finalDecisions, runs, queued: anyQueued, merged: anyMerged };
  }

  function cancelDecisionItem(id, { reason } = {}) {
    const existing = db.getDecision(id);
    if (!existing) throw new HubError(404, 'NOT_FOUND', '审批事项不存在');
    if (existing.status !== 'pending') throw new HubError(409, 'CONFLICT', '该审批事项已处理');
    if (reason !== undefined && typeof reason !== 'string') invalid('reason');
    const cancelled = db.cancelDecision(id, { note: reason?.trim() || null });
    if (!cancelled) throw new HubError(409, 'CONFLICT', '该审批事项已处理');
    scheduler.publishEvent({
      id: 0, run_id: null, agent_id: cancelled.agent_id, seq: 0,
      type: 'decision_updated', payload: { decision: cancelled, action: 'cancelled' },
    });
    return { decision: cancelled };
  }

  const decisionService = { decide: decideDecisionItem, cancel: cancelDecisionItem };
  const feishu = feishuBridge ?? new FeishuBridge({ dataDir, uploadDir, db, scheduler, coordinator, decisions: decisionService });
  const remote = remoteAccess ?? new RemoteAccessManager({ dataDir, feishuBridge: feishu });
  if (!getAdapter || savedSettings.idle_session_minutes !== undefined) {
    scheduler.setIdleTimeoutMs(settings.idle_session_minutes * 60 * 1000);
  }
  if (!db.listAgents(true).some(agent => agent.role === 'gm')) {
    db.createAgent({
      name: '总经理', role: 'gm', engine: 'agy', cwd: settings.default_cwd,
      permission_mode: 'auto', system_prompt: gmSystemPrompt, pinned: 1,
    });
  }
  const streams = new Set();
  const sseClients = new Set();
  const droppableSseTypes = new Set(['text', 'thought', 'usage', 'live_note']);
  const overviewSkipTypes = new Set(['text', 'thought', 'tool_result', 'final']);
  const overviewNoteState = new Map();
  const overviewNoteFlushTimers = new Map();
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

  function withCustomOpenCodeModels(options) {
    const custom = keyProxy.getCustomModels();
    if (!custom.length || !options) return options;
    const merge = list => {
      const merged = new Map();
      for (const item of custom) merged.set(item.id, { id: item.id, label: item.label });
      for (const item of list ?? []) {
        if (!merged.has(item.id)) merged.set(item.id, item);
      }
      return [...merged.values()];
    };
    return {
      ...options,
      ...(options.opencode ? { opencode: { ...options.opencode, models: merge(options.opencode.models) } } : {}),
      ...(options['opencode-ssh'] ? { 'opencode-ssh': { ...options['opencode-ssh'], models: merge(options['opencode-ssh'].models) } } : {}),
    };
  }

  async function loadEngineOptions(refresh = false, upgradedEngine) {
    if (cliEngines.some(engine => engine !== upgradedEngine &&
        (scheduler.isEnginePaused(engine) || cliManager.isUpgrading?.(engine)))) {
      return withCustomOpenCodeModels(cachedEngineOptions ?? engineOptionsWithoutProbes());
    }
    loadingEngineOptions ??= Promise.resolve().then(() => engineOptions(refresh)).then(options => {
      cachedEngineOptions = options;
      return options;
    }).finally(() => { loadingEngineOptions = undefined; });
    return withCustomOpenCodeModels(await loadingEngineOptions);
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

  function requireApprovalAdmin(req) {
    const raw = req.headers?.['x-orgdeck-admin-token'];
    if (typeof raw === 'string' && raw) {
      const provided = Buffer.from(raw, 'utf8');
      const expected = Buffer.from(resolvedApprovalAdminToken, 'utf8');
      if (provided.length === expected.length && timingSafeEqual(provided, expected)) {
        return 'human:admin-token';
      }
    }
    throw new HubError(403, 'ADMIN_AUTH_REQUIRED', '管理自动审批规则或持久化规则需要独立的管理员凭证（X-OrgDeck-Admin-Token）');
  }

  function getHubContext(agent, run, { persistent = false } = {}) {
    const address = server.address();
    if (!address || typeof address === 'string') return;
    const host = { '127.0.0.1': '127.0.0.1', '0.0.0.0': '127.0.0.1', '::1': '[::1]', '::': '[::1]' }[address.address];
    const runId = persistent ? 'active' : run.id;
    const scope = run?.source === 'approval' && run?.session_mode === 'ephemeral' ? 'approval' : undefined;
    if (host) return {
      url: 'http://' + host + ':' + address.port, token: tokenFor(agent.id, runId),
      callerId: agent.id, runId, role: agent.role,
      ...(scope ? { scope } : {}),
    };
  }

  function flushSseGapNotice(client) {
    if (!client.gapPending || client.res.writableEnded || client.res.destroyed) return;
    if ((client.res.writableLength ?? 0) > maxSseBufferedBytes) return;
    const runIds = [...client.gapRunIds];
    client.gapPending = false;
    client.gapRunIds.clear();
    const frame = 'id: 0\ndata: ' + JSON.stringify({
      id: 0, run_id: runIds[0] ?? null, agent_id: client.agentId ?? null, seq: 0,
      type: 'stream_gap', payload: { reason: 'backpressure', runIds }, created_at: new Date().toISOString(),
    }) + '\n\n';
    client.res.write(frame);
  }

  function writeSseFrame(client, frame, droppable = false, eventMeta = null) {
    const { res } = client;
    if (res.writableEnded || res.destroyed) return;
    const queued = res.writableLength ?? 0;
    if (queued > maxSseBufferedBytes) {
      if (droppable && queued <= maxSseBufferedBytes * 2) {
        if (!client.overview && eventMeta && (eventMeta.type === 'text' || eventMeta.type === 'thought')) {
          if (eventMeta.run_id) client.gapRunIds.add(eventMeta.run_id);
          if (!client.gapPending) {
            client.gapPending = true;
            res.once('drain', () => flushSseGapNotice(client));
          }
        }
        return;
      }
      res.destroy();
      return;
    }
    if (client.gapPending) flushSseGapNotice(client);
    res.write(frame);
  }

  function extractLastLineSnippet(text, maxLen = 40) {
    const lines = String(text ?? '').split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const trimmed = lines[i].trim();
      if (trimmed) return trimmed.length > maxLen ? trimmed.slice(0, maxLen - 1) + '…' : trimmed;
    }
    return '';
  }

  function summarizeOverviewTool(payload) {
    const rawCmd = payload?.commandActions?.[0]?.command ?? payload?.command ?? payload?.input?.command ?? payload?.state?.input?.command;
    if (typeof rawCmd === 'string' && rawCmd.trim()) {
      const clean = rawCmd.trim().split(/\r?\n/)[0].replace(/\s+/g, ' ');
      return '命令: ' + (clean.length > 34 ? clean.slice(0, 33) + '…' : clean);
    }
    const name = payload?.tool_name ?? payload?.name ?? payload?.tool ?? payload?.title ?? payload?.type ?? '工具';
    const cleanName = String(name);
    return '工具: ' + (cleanName.length > 34 ? cleanName.slice(0, 33) + '…' : cleanName);
  }

  function pushOverviewLiveNote(agentId, runId, note) {
    const hasOverview = [...sseClients].some(c => c.overview && (!c.agentId || c.agentId === agentId));
    if (!hasOverview) return;
    const frame = 'id: 0\ndata: ' + JSON.stringify({
      id: 0, run_id: runId ?? null, agent_id: agentId, seq: 0,
      type: 'live_note', payload: { note }, created_at: new Date().toISOString(),
    }) + '\n\n';
    for (const client of sseClients) {
      if (client.overview && (!client.agentId || client.agentId === agentId)) {
        writeSseFrame(client, frame, true);
      }
    }
  }

  function overviewStateKey(agentId, runId) {
    return `${agentId}:${runId || ''}`;
  }

  function scheduleOverviewNote(agentId, runId, note) {
    const key = overviewStateKey(agentId, runId);
    const state = overviewNoteState.get(key) ?? { agentId, runId, tail: '', stepCount: 0, pendingNote: null };
    state.pendingNote = note;
    overviewNoteState.set(key, state);
    if (overviewNoteFlushTimers.has(key)) return;
    const timer = setTimeout(() => {
      overviewNoteFlushTimers.delete(key);
      const current = overviewNoteState.get(key);
      if (!current?.pendingNote) return;
      const text = current.pendingNote;
      current.pendingNote = null;
      pushOverviewLiveNote(current.agentId, current.runId, text);
    }, 200);
    timer.unref?.();
    overviewNoteFlushTimers.set(key, timer);
  }

  const unsubscribeSse = scheduler.subscribe(event => {
    if (!sseClients.size) return;
    const clean = serializeEvent(event);
    const droppable = droppableSseTypes.has(clean.type);
    let fullFrame = null;
    let overviewFrame = null;
    let hasOverviewClients = false;

    for (const client of sseClients) {
      if (client.agentId && clean.agent_id !== client.agentId) continue;
      if (!client.overview) {
        fullFrame ??= 'id: ' + clean.id + '\ndata: ' + JSON.stringify(clean) + '\n\n';
        writeSseFrame(client, fullFrame, droppable, clean);
        continue;
      }
      hasOverviewClients = true;
      if (overviewSkipTypes.has(clean.type)) continue;
      if (clean.type === 'tool_call') continue;
      overviewFrame ??= fullFrame ?? ('id: ' + clean.id + '\ndata: ' + JSON.stringify(clean) + '\n\n');
      writeSseFrame(client, overviewFrame, droppable, clean);
    }

    if (!hasOverviewClients || !clean.agent_id) return;
    const payload = clean.payload ?? {};
    const key = overviewStateKey(clean.agent_id, clean.run_id);
    if (clean.type === 'status' && ['completed', 'failed', 'stopped', 'rejected'].includes(payload.status)) {
      clearTimeout(overviewNoteFlushTimers.get(key));
      overviewNoteFlushTimers.delete(key);
      overviewNoteState.delete(key);
      return;
    }
    if (clean.type === 'tool_call') {
      const state = overviewNoteState.get(key) ?? { agentId: clean.agent_id, runId: clean.run_id, tail: '', stepCount: 0, pendingNote: null };
      state.stepCount++;
      overviewNoteState.set(key, state);
      scheduleOverviewNote(clean.agent_id, clean.run_id, `#${state.stepCount} ${summarizeOverviewTool(payload)}`);
    } else if (clean.type === 'thought') {
      const state = overviewNoteState.get(key);
      const steps = state?.stepCount ?? 0;
      scheduleOverviewNote(clean.agent_id, clean.run_id, steps ? `#${steps} 深度思考中…` : '深度思考中…');
    } else if (clean.type === 'text') {
      const state = overviewNoteState.get(key) ?? { agentId: clean.agent_id, runId: clean.run_id, tail: '', stepCount: 0, pendingNote: null };
      const chunk = typeof payload.text === 'string' ? payload.text : '';
      state.tail = (payload.delta ? state.tail + chunk : chunk).slice(-240);
      overviewNoteState.set(key, state);
      const snippet = extractLastLineSnippet(state.tail, 34);
      scheduleOverviewNote(clean.agent_id, clean.run_id, snippet ? '💬 ' + snippet : '正在输出回复…');
    }
  });

  function sse(res, agentId, { overview = false } = {}) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');
    const client = { res, agentId: agentId || null, overview: Boolean(overview), gapPending: false, gapRunIds: new Set() };
    const timer = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) {
        if ((res.writableLength ?? 0) > maxSseBufferedBytes) {
          res.destroy();
          return;
        }
        if (client.gapPending) flushSseGapNotice(client);
        res.write(': heartbeat\n\n');
      }
    }, heartbeatMs);
    streams.add(res);
    sseClients.add(client);
    res.once('close', () => {
      clearInterval(timer);
      sseClients.delete(client);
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

  function runEvents(runId, { maxHydrateBytes = Infinity } = {}) {
    return db.listEvents(runId, { maxHydrateBytes }).map(serializeEvent);
  }

  async function updateAgent(current, body, fields) {
    coordinator.validateParent(current.role, fields.parent_agent_id, current.id);
    if (body.resetSession !== undefined && typeof body.resetSession !== 'boolean') invalid('resetSession');
    if (body.clearError !== undefined && typeof body.clearError !== 'boolean') invalid('clearError');
    if (body.clearError && current.status === 'error' && !scheduler.activeRuns.has(current.id)) {
      fields.status = 'idle';
    }
    if (body.resetSession || (fields.engine && fields.engine !== current.engine) ||
      (fields.cwd && fields.cwd !== current.cwd)) fields.session_id = null;
    if (fields.engine && fields.engine !== current.engine) fields.switched_from_engine = current.engine;
    if (body.resetSession) fields.switched_from_engine = null;
    if (current.engine === 'opencode-ssh' && (fields.engine ?? current.engine) === 'opencode-ssh' &&
        fields.extra_config_json !== undefined && fields.session_id !== null) {
      const before = remoteOpenCodeConfig(current);
      const after = remoteOpenCodeConfig({ ...current, ...fields });
      if (before.sshHost !== after.sshHost || before.remoteBin !== after.remoteBin) fields.session_id = null;
    }
    if (fields.session_id === null) {
      fields.session_turns = 0;
      fields.session_input_tokens = 0;
      fields.session_context_window = 0;
    }
    if (body.resetSession) fields.handoff_pending = 0;
    if (scheduler.activeRuns.has(current.id) && (fields.session_id === null || fields.archived)) {
      throw new HubError(409, 'BUSY', '请等待当前轮次结束后再修改会话或归档');
    }
    const updated = db.updateAgent(current.id, fields);
    if (updated.status !== current.status) {
      scheduler.publishEvent({
        id: 0, run_id: null, agent_id: updated.id, seq: 0,
        type: 'agent_updated', payload: { status: updated.status },
        created_at: new Date().toISOString(),
      });
    }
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
    if (scheduler.hasActiveWork(id)) throw new HubError(409, 'BUSY', '运行中的角色无法删除');
    db.deleteAgent(id);
    await scheduler.evictSession?.(id);
  }

  function scheduleFields(body, current, checkAgent = getAgent) {
    const fields = {};
    for (const key of ['agent_id', 'name']) {
      const value = body[key];
      if (current && value === undefined) continue;
      if (typeof value !== 'string' || !value.trim()) invalid(key);
      fields[key] = value.trim();
    }
    const targetAgent = fields.agent_id !== undefined
      ? checkAgent(fields.agent_id)
      : (current ? getAgent(current.agent_id) : null);

    if (body.check_command !== undefined) {
      if (body.check_command === null) fields.check_command = null;
      else if (typeof body.check_command !== 'string' || body.check_command.includes('\0') || body.check_command.length > 4000) {
        invalid('check_command');
      } else {
        fields.check_command = body.check_command.trim() || null;
      }
    }
    if (body.check_cwd !== undefined) {
      if (body.check_cwd === null) fields.check_cwd = null;
      else if (typeof body.check_cwd !== 'string' || body.check_cwd.includes('\0')) invalid('check_cwd');
      else fields.check_cwd = body.check_cwd.trim() || null;
    }
    if (body.check_timeout_sec !== undefined) {
      if (!Number.isInteger(body.check_timeout_sec) || body.check_timeout_sec < 5 || body.check_timeout_sec > 600) {
        invalid('check_timeout_sec');
      }
      fields.check_timeout_sec = body.check_timeout_sec;
    } else if (!current) {
      fields.check_timeout_sec = 60;
    }
    if (body.notify_on_output !== undefined) {
      if (![true, false, 0, 1].includes(body.notify_on_output)) invalid('notify_on_output');
      fields.notify_on_output = Number(body.notify_on_output);
    } else if (!current) {
      fields.notify_on_output = 1;
    }

    const targetCheckCommand = fields.check_command !== undefined ? fields.check_command : (current?.check_command ?? null);
    const targetNotify = fields.notify_on_output !== undefined ? fields.notify_on_output : (current?.notify_on_output ?? 1);
    const pureScript = Boolean(targetCheckCommand) && targetNotify === 0;
    if (body.prompt !== undefined) {
      if (typeof body.prompt !== 'string') invalid('prompt');
      if (!pureScript && !body.prompt.trim()) invalid('prompt');
      fields.prompt = body.prompt;
    } else if (!current) {
      if (pureScript) fields.prompt = '';
      else invalid('prompt');
    } else if (!pureScript && !current.prompt?.trim()) {
      invalid('prompt');
    }

    if (targetCheckCommand) {
      const targetCheckCwd = fields.check_cwd !== undefined ? fields.check_cwd : (current?.check_cwd ?? null);
      const effectiveCwd = targetCheckCwd || targetAgent?.cwd;
      if (!effectiveCwd) invalid('check_cwd');
      if (!targetCheckCwd && targetAgent?.engine === 'opencode-ssh') {
        throw new HubError(400, 'INVALID_INPUT', '远端角色挂载本机巡检脚本时，请填写本机工作目录 check_cwd');
      }
      try {
        if (!statSync(effectiveCwd).isDirectory()) throw new Error('not dir');
      } catch {
        throw new HubError(400, 'INVALID_INPUT', '巡检脚本工作目录不存在或不是有效目录：' + effectiveCwd);
      }
    }

    if (body.enabled !== undefined) {
      if (![true, false, 0, 1].includes(body.enabled)) invalid('enabled');
      fields.enabled = Number(body.enabled);
    } else if (!current) fields.enabled = 1;
    if (body.session_mode !== undefined) {
      if (!['ephemeral', 'fresh', 'continue'].includes(body.session_mode)) invalid('session_mode');
      fields.session_mode = body.session_mode;
    } else if (!current) fields.session_mode = 'ephemeral';

    const hasRunAt = body.run_at !== undefined && body.run_at !== null && body.run_at !== '';
    const hasDelay = body.delay_seconds !== undefined && body.delay_seconds !== null;
    const hasCronInput = body.cron_expr !== undefined && body.cron_expr !== null && body.cron_expr !== '';
    if (hasRunAt && hasDelay) throw new HubError(400, 'INVALID_INPUT', 'run_at 与 delay_seconds 不能同时指定');
    if (hasCronInput && (hasRunAt || hasDelay)) {
      throw new HubError(400, 'INVALID_INPUT', 'cron_expr 不能与 run_at 或 delay_seconds 同时指定');
    }
    if (body.one_shot !== undefined) {
      if (![true, false, 0, 1].includes(body.one_shot)) invalid('one_shot');
      fields.one_shot = Number(body.one_shot);
    }
    const targetEnabled = fields.enabled ?? current?.enabled ?? 1;

    if (hasRunAt || hasDelay) {
      if (fields.one_shot === 0) throw new HubError(400, 'INVALID_INPUT', '指定 run_at 或 delay_seconds 时必须为一次性任务');
      let targetMs;
      if (hasDelay) {
        if (!Number.isInteger(body.delay_seconds) || body.delay_seconds < 1 || body.delay_seconds > 31536000) {
          invalid('delay_seconds');
        }
        targetMs = Date.now() + body.delay_seconds * 1000;
      } else {
        if (typeof body.run_at !== 'string' || !body.run_at.trim()) invalid('run_at');
        targetMs = Date.parse(body.run_at);
        if (Number.isNaN(targetMs)) invalid('run_at');
        if (targetEnabled && targetMs <= Date.now()) {
          throw new HubError(400, 'INVALID_INPUT', '一次性任务触发时间必须晚于当前时间');
        }
      }
      fields.one_shot = 1;
      fields.cron_expr = '@once';
      fields.next_run_at = targetEnabled ? new Date(targetMs).toISOString() : null;
      return fields;
    }

    const hasCron = body.cron_expr !== undefined && body.cron_expr !== '@once';
    if (!current && !hasCron) invalid('cron_expr');
    if (hasCron) {
      const parsed = parseCron(body.cron_expr);
      fields.cron_expr = parsed.expr;
      if (fields.one_shot === undefined) fields.one_shot = current?.cron_expr === '@once' ? 0 : (current?.one_shot ?? 0);
      if (!current || parsed.expr !== current.cron_expr || (fields.enabled !== undefined && fields.enabled !== current.enabled)) {
        fields.next_run_at = targetEnabled ? parsed.nextRun()?.toISOString() ?? null : null;
      }
      return fields;
    }

    if (!current) fields.one_shot ??= 0;
    if (fields.enabled !== undefined && fields.enabled !== current.enabled) {
      if (current.cron_expr === '@once') {
        if (!targetEnabled) fields.next_run_at = null;
        else {
          const existingMs = current.next_run_at ? Date.parse(current.next_run_at) : Number.NaN;
          if (Number.isNaN(existingMs) || existingMs <= Date.now()) {
            throw new HubError(400, 'INVALID_INPUT', '重新启用一次性任务请指定新的触发时间 run_at 或 delay_seconds');
          }
        }
      } else {
        fields.next_run_at = targetEnabled ? parseCron(current.cron_expr).nextRun()?.toISOString() ?? null : null;
      }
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

  function callApprovalMcp(caller, name, args, callerRun) {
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
      return approvalRouter.escalate(targetType, id, { fromAgent: caller, note: args.note.trim(), callerRunId: callerRun?.id ?? null });
    }
    approvalRouter.checkDecision(caller, targetType, id, callerRun?.id ?? null);
    if (targetType === 'interaction') return scheduler.respondInteraction(id, args.response);
    if (!['approve', 'reject'].includes(args.decision)) invalid('decision');
    if (args.reason !== undefined && typeof args.reason !== 'string') invalid('reason');
    const reason = args.reason?.trim() || undefined;
    return args.decision === 'approve' ? scheduler.approveRun(id, reason) : coordinator.reject(id, reason, { byAgent: caller });
  }

  function normalizeDecisionOptions(raw) {
    if (!Array.isArray(raw) || raw.length < 2 || raw.length > 10) invalid('options');
    const out = [];
    for (const item of raw) {
      if (typeof item === 'string') {
        const label = item.trim();
        if (!label || label.length > 120) invalid('options');
        out.push({ label });
      } else if (item && typeof item === 'object' && !Array.isArray(item)) {
        const label = typeof item.label === 'string' ? item.label.trim() : '';
        if (!label || label.length > 120) invalid('options');
        const desc = item.description === undefined || item.description === null ? undefined
          : (typeof item.description === 'string' ? item.description.trim() : null);
        if (desc === null || (desc && desc.length > 300)) invalid('options');
        if (item.recommended !== undefined && typeof item.recommended !== 'boolean') invalid('options');
        out.push({
          label,
          ...(desc ? { description: desc } : {}),
          ...(item.recommended === true ? { recommended: true } : {}),
        });
      } else {
        invalid('options');
      }
    }
    return out;
  }

  function callDecisionMcp(caller, name, args, callerRun) {
    if (caller.role !== 'gm') {
      throw new HubError(403, 'FORBIDDEN', '仅总经理可以直接向老板审批看板登记或管理拍板事项，请先向总经理汇报或升级审批');
    }
    if (name === 'list_decisions') {
      const status = args.status ?? 'pending';
      if (!['pending', 'decided', 'cancelled', 'all'].includes(status)) invalid('status');
      const limit = args.limit === undefined ? 20 : args.limit;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) invalid('limit');
      return { items: db.listDecisions({ status, limit }) };
    }
    if (name === 'cancel_decision') {
      if (typeof args.id !== 'string' || !args.id.trim()) invalid('id');
      if (args.reason !== undefined && typeof args.reason !== 'string') invalid('reason');
      const existing = db.getDecision(args.id.trim());
      if (!existing) throw new HubError(404, 'NOT_FOUND', '审批事项不存在');
      if (existing.status !== 'pending') throw new HubError(409, 'CONFLICT', '该审批事项已处理，无法撤回');
      const cancelled = db.cancelDecision(existing.id, { note: args.reason?.trim() || null });
      scheduler.publishEvent({
        id: 0, run_id: callerRun?.id ?? null, agent_id: caller.id, seq: 0,
        type: 'decision_updated', payload: { decision: cancelled, action: 'cancelled' },
      });
      return { decision: cancelled };
    }
    const title = typeof args.title === 'string' ? args.title.trim() : '';
    const summary = typeof args.summary === 'string' ? args.summary.trim() : '';
    if (!title || title.length > 120) invalid('title');
    if (!summary || summary.length > 4000) invalid('summary');
    if (args.recommendation !== undefined && (typeof args.recommendation !== 'string' || args.recommendation.trim().length > 1000)) {
      invalid('recommendation');
    }
    const urgency = args.urgency ?? 'normal';
    if (!['low', 'normal', 'high'].includes(urgency)) invalid('urgency');
    if (args.multiSelect !== undefined && typeof args.multiSelect !== 'boolean') invalid('multiSelect');
    const options = normalizeDecisionOptions(args.options);
    const decision = db.createDecision({
      agent_id: caller.id,
      run_id: callerRun?.id ?? null,
      title,
      summary,
      recommendation: args.recommendation?.trim() || null,
      options,
      multi_select: args.multiSelect === true,
      urgency,
    });
    scheduler.publishEvent({
      id: 0, run_id: callerRun?.id ?? null, agent_id: caller.id, seq: 0,
      type: 'decision_created', payload: { decision },
    });
    return {
      decision,
      pendingCount: db.listDecisions({ status: 'pending', limit: 100 }).length,
      hint: '已登记到老板侧边抽屉「待审批」看板。老板拍板后平台会自动把决定派回你的主对话继续执行。',
    };
  }

  function callTopicMcp(caller, name, args, callerRun) {
    if (caller.role !== 'gm') {
      throw new HubError(403, 'FORBIDDEN', '仅总经理可以管理持续讨论议题');
    }
    if (name === 'list_topics') {
      const status = args.status ?? 'open';
      if (!['open', 'resolved', 'all'].includes(status)) invalid('status');
      const limit = args.limit === undefined ? 20 : args.limit;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) invalid('limit');
      return { items: db.listTopics(caller.id, { status, limit }) };
    }
    const action = args.action;
    if (!['open', 'update', 'resolve'].includes(action)) invalid('action');
    const parseOptStr = (key, max) => {
      if (args[key] === undefined) return undefined;
      if (typeof args[key] !== 'string' || args[key].length > max) invalid(key);
      return args[key].trim();
    };
    const title = parseOptStr('title', 80);
    const summary = parseOptStr('summary', 2000);
    const nextQuestion = parseOptStr('next_question', 600);
    const resolution = parseOptStr('resolution', 1000);
    const priority = args.priority;
    if (priority !== undefined && !['high', 'normal', 'low'].includes(priority)) invalid('priority');

    const attachRunTopic = topicId => {
      if (callerRun?.id && !callerRun.topic_id) {
        db.updateRun(callerRun.id, { topic_id: topicId });
        callerRun.topic_id = topicId;
      }
    };
    const publishTopic = (topic, act) => {
      scheduler.publishEvent({
        id: 0, run_id: callerRun?.id ?? null, agent_id: caller.id, seq: 0,
        type: 'topic_updated', payload: { topic, action: act },
      });
    };

    if (action === 'open') {
      if (!title) invalid('title');
      const topic = db.createTopic({
        agent_id: caller.id,
        title,
        summary: summary ?? '',
        next_question: nextQuestion || null,
        priority: priority ?? 'normal',
        created_run_id: callerRun?.id ?? null,
        last_run_id: callerRun?.id ?? null,
      });
      attachRunTopic(topic.id);
      publishTopic(topic, 'open');
      return { topic };
    }

    if (typeof args.id !== 'string' || !args.id.trim()) invalid('id');
    const existing = db.getTopic(args.id.trim());
    if (!existing || existing.agent_id !== caller.id) throw new HubError(404, 'NOT_FOUND', '持续议题不存在');
    const patch = {
      ...(title !== undefined && title ? { title } : {}),
      ...(summary !== undefined ? { summary } : {}),
      ...(nextQuestion !== undefined ? { next_question: nextQuestion || null } : {}),
      ...(priority !== undefined ? { priority } : {}),
      ...(callerRun?.id ? { last_run_id: callerRun.id } : {}),
    };
    if (action === 'resolve') {
      patch.status = 'resolved';
      if (resolution !== undefined) patch.resolution = resolution || null;
      patch.next_question = null;
    } else if (existing.status !== 'open') {
      patch.status = 'open';
    }
    const updated = db.updateTopic(existing.id, patch);
    attachRunTopic(updated.id);
    publishTopic(updated, action);
    return { topic: updated };
  }

  async function loadQuotaSummary({ range = 'today', refresh = false } = {}) {
    if (!['today', 'week', 'all'].includes(range)) invalid('range');
    let sinceIso = null;
    if (range === 'today') {
      const start = new Date();
      start.setHours(0, 0, 0, 0);
      sinceIso = start.toISOString();
    } else if (range === 'week') {
      sinceIso = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
    }
    const enginesQuota = await quotaService.getEnginesQuota({ refresh });
    const codexEntry = enginesQuota.find(e => e.engine === 'codex');
    return {
      range,
      fetchedAt: codexEntry?.fetchedAt ?? new Date().toISOString(),
      engines: enginesQuota,
      usage: db.getUsageSummary(sinceIso),
    };
  }

  function withRemainingPercent(engine) {
    const addRem = w => ({
      ...w,
      remainingPercent: Number.isFinite(w?.usedPercent) ? Math.max(0, Math.round((100 - w.usedPercent) * 10) / 10) : null,
    });
    return {
      ...engine,
      windows: Array.isArray(engine.windows) ? engine.windows.map(addRem) : [],
      extraBuckets: Array.isArray(engine.extraBuckets)
        ? engine.extraBuckets.map(b => ({ ...b, windows: Array.isArray(b.windows) ? b.windows.map(addRem) : [] }))
        : [],
    };
  }

  function probeSsh({ sshHost, remoteBin }) {
    validateSshHost(sshHost);
    if (remoteBin !== undefined) validateRemoteBin(remoteBin);
    return remoteBootstrap.probeRemoteOpenCode(sshHost, { remoteBin });
  }

  function bootstrapSsh(args, { mcp = false } = {}) {
    const { sshHost, method, localBinaryPath } = args;
    validateSshHost(sshHost);
    const methods = mcp ? ['auto', 'installer'] : ['auto', 'installer', 'upload'];
    if (method !== undefined && !methods.includes(method)) invalid('method');
    if (mcp && Object.hasOwn(args, 'localBinaryPath')) invalid('localBinaryPath');
    if (localBinaryPath !== undefined &&
        (typeof localBinaryPath !== 'string' || !localBinaryPath || localBinaryPath.includes('\0'))) invalid('localBinaryPath');
    return remoteBootstrap.bootstrapRemoteOpenCode(sshHost, { method, ...(localBinaryPath !== undefined && { localBinaryPath }) });
  }

  async function callMcp(req) {
    const [token, callerId, runId] = hubHeaders.map(header => req.headers[header]);
    if (!isLoopback(req.socket.remoteAddress) || hasProxyHeaders(req) || typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token) ||
        typeof callerId !== 'string' || typeof runId !== 'string' ||
        !timingSafeEqual(Buffer.from(token, 'hex'), Buffer.from(tokenFor(callerId, runId), 'hex'))) {
      throw new HubError(403, 'FORBIDDEN', '内部管理凭证无效');
    }
    const { name, arguments: args } = await readBody(req);
    const isReadOnlyHistory = name === 'search_history' || name === 'read_run';
    const { agent: caller, run } = coordinator.caller(callerId, runId, { allowWorker: isReadOnlyHistory });
    if (run?.source === 'approval' && run?.session_mode === 'ephemeral' &&
        !['list_pending_approvals', 'decide_approval', 'escalate_approval', 'read_run', 'read_agent'].includes(name)) {
      throw new HubError(403, 'FORBIDDEN', '独立审批临时会话仅允许调用审批与只读回查工具');
    }
    if (!args || typeof args !== 'object' || Array.isArray(args)) invalid('arguments');
    if (name === 'search_history') {
      if (args.agentId !== undefined && (typeof args.agentId !== 'string' || !args.agentId.trim())) invalid('agentId');
      if (args.query !== undefined && typeof args.query !== 'string') invalid('query');
      if (args.source !== undefined && (typeof args.source !== 'string' || !args.source.trim())) invalid('source');
      if (args.status !== undefined && (typeof args.status !== 'string' || !args.status.trim())) invalid('status');
      for (const timeKey of ['since', 'until']) {
        if (args[timeKey] !== undefined && (typeof args[timeKey] !== 'string' || Number.isNaN(Date.parse(args[timeKey])))) {
          invalid(timeKey);
        }
      }
      if (args.includeEvents !== undefined && typeof args.includeEvents !== 'boolean') invalid('includeEvents');
      const limit = args.limit === undefined ? 20 : args.limit;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) invalid('limit');
      const offset = args.offset === undefined ? 0 : args.offset;
      if (!Number.isSafeInteger(offset) || offset < 0) invalid('offset');
      return coordinator.searchHistory(caller, {
        agentId: args.agentId?.trim(), query: args.query, source: args.source?.trim(), status: args.status?.trim(),
        since: args.since, until: args.until, includeEvents: args.includeEvents === true, limit, offset,
      });
    }
    if (['list_pending_approvals', 'decide_approval', 'escalate_approval'].includes(name)) {
      return callApprovalMcp(caller, name, args, run);
    }
    if (['request_decision', 'list_decisions', 'cancel_decision'].includes(name)) {
      return callDecisionMcp(caller, name, args, run);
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
    if (name === 'get_quota_status') {
      if (caller.role !== 'gm') throw new HubError(403, 'FORBIDDEN', '仅总经理可以查询全局账号剩余额度');
      const range = args.range ?? 'today';
      if (args.refresh !== undefined && typeof args.refresh !== 'boolean') invalid('refresh');
      if (args.includeAgents !== undefined && typeof args.includeAgents !== 'boolean') invalid('includeAgents');
      const summary = await loadQuotaSummary({ range, refresh: args.refresh === true });
      const { byAgent, ...usageBase } = summary.usage;
      return {
        range: summary.range,
        fetchedAt: summary.fetchedAt,
        engines: summary.engines.map(withRemainingPercent),
        usage: args.includeAgents === true ? { ...usageBase, byAgent } : usageBase,
      };
    }
    if (name === 'list_ssh_hosts') return { hosts: await listSshHosts(sshHome) };
    if (name === 'probe_remote_opencode') return probeSsh(args);
    if (name === 'bootstrap_remote_opencode') return bootstrapSsh(args, { mcp: true });
    if (name === 'report_to_superior') {
      if (typeof args.summary !== 'string' || !args.summary.trim() || args.summary.length > 12000) invalid('summary');
      if (args.urgent !== undefined && typeof args.urgent !== 'boolean') invalid('urgent');
      return coordinator.reportToSuperior(caller, run, { summary: args.summary, urgent: args.urgent === true });
    }
    if (['list_schedules', 'create_schedule', 'update_schedule', 'delete_schedule', 'run_schedule'].includes(name)) {
      return callScheduleMcp(caller, name, args);
    }
    if (['list_topics', 'manage_topic'].includes(name)) {
      return callTopicMcp(caller, name, args, run);
    }
    if (name === 'list_key_proxy_status') {
      if (caller.role !== 'gm') throw new HubError(403, 'FORBIDDEN', '仅总经理可以查看密钥代理池状态');
      const status = keyProxy.getStatus();
      if (args.provider !== undefined) {
        if (typeof args.provider !== 'string' || !args.provider.trim()) invalid('provider');
        const providerName = args.provider.trim();
        if (!Object.hasOwn(status.providers, providerName)) {
          throw new HubError(404, 'NOT_FOUND', '未找到密钥代理服务商：' + providerName);
        }
        return {
          running: status.running,
          port: status.port,
          activeTunnels: status.activeTunnels,
          providers: { [providerName]: status.providers[providerName] },
        };
      }
      return status;
    }
    if (name === 'manage_key_proxy') {
      if (caller.role !== 'gm') throw new HubError(403, 'FORBIDDEN', '仅总经理可以管理密钥代理池');
      return keyProxy.manageKeys({
        provider: typeof args.provider === 'string' ? args.provider.trim() : args.provider,
        action: args.action,
        keyId: args.keyId,
        keyIds: args.keyIds,
        enabled: args.enabled,
        enable: args.enable,
      });
    }
    if (name === 'read_run' || name === 'retry_run') {
      if (typeof args.runId !== 'string' || !args.runId.trim()) invalid('runId');
      const targetRun = getRun(args.runId);
      if (name === 'retry_run') {
        if (args.queue !== undefined && typeof args.queue !== 'boolean') invalid('queue');
        return coordinator.retry(caller, run, targetRun, args.queue);
      }
      if (targetRun.agent_id !== caller.id) {
        if (caller.role === 'worker') throw new HubError(403, 'FORBIDDEN', '当前角色没有此操作的权限');
        coordinator.target(caller, targetRun.agent_id, 'read_agent');
      }
      if (args.includeEvents !== undefined && typeof args.includeEvents !== 'boolean') invalid('includeEvents');
      if (args.eventOffset !== undefined && (!Number.isSafeInteger(args.eventOffset) || args.eventOffset < 0)) invalid('eventOffset');
      if (args.eventLimit !== undefined && (!Number.isSafeInteger(args.eventLimit) || args.eventLimit < 1 || args.eventLimit > 200)) {
        invalid('eventLimit');
      }
      if (args.eventTypes !== undefined && (!Array.isArray(args.eventTypes) || args.eventTypes.some(t => typeof t !== 'string' || !t.trim()))) {
        invalid('eventTypes');
      }
      const wantsPagedEvents = args.eventOffset !== undefined || args.eventLimit !== undefined || args.eventTypes !== undefined;
      if (args.includeEvents || wantsPagedEvents) {
        if (!wantsPagedEvents) return { run: targetRun, events: runEvents(targetRun.id) };
        const page = db.listEventsPage(targetRun.id, {
          offset: args.eventOffset ?? 0,
          limit: args.eventLimit ?? 50,
          types: args.eventTypes,
        });
        return {
          run: targetRun,
          events: page.items.map(serializeEvent),
          totalEvents: page.total,
          eventOffset: page.offset,
          eventLimit: page.limit,
        };
      }
      return { run: targetRun };
    }
    if (!['send_task', 'read_agent', 'stop_agent', 'steer_agent', 'update_agent', 'delete_agent', 'handoff_agent'].includes(name)) {
      throw new HubError(404, 'NOT_FOUND', '管理工具不存在');
    }
    if (typeof args.agentId !== 'string' || !args.agentId.trim()) invalid('agentId');
    if (name === 'update_agent' && caller.role === 'gm' && args.agentId === caller.id) {
      const keys = Object.keys(args).filter(field => field !== 'agentId');
      if (!keys.length || keys.some(field => field !== 'system_prompt')) {
        throw new HubError(403, 'FORBIDDEN', '总经理修改自身配置时仅允许更新 system_prompt');
      }
      return updateAgent(caller, args, agentFields({ system_prompt: args.system_prompt }, caller));
    }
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
    if (name === 'steer_agent') {
      if (typeof args.prompt !== 'string' || !args.prompt.trim()) invalid('prompt');
      const steered = await scheduler.steerAgent(target.id, args.prompt.trim());
      return { ...steered, agentId: target.id };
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

  const workspaceImageMimes = new Map([
    ['.png', 'image/png'],
    ['.jpg', 'image/jpeg'],
    ['.jpeg', 'image/jpeg'],
    ['.webp', 'image/webp'],
    ['.gif', 'image/gif'],
  ]);
  const maxWorkspaceFileBytes = 200 * 1024 * 1024;
  const resolvedDataDir = (() => {
    try { return realpathSync(resolve(dataDir)); } catch { return resolve(dataDir); }
  })();

  function isPathInside(targetPath, rootDir) {
    const normTarget = process.platform === 'win32' ? targetPath.toLowerCase() : targetPath;
    const normRoot = process.platform === 'win32' ? rootDir.toLowerCase() : rootDir;
    if (normTarget === normRoot) return true;
    const prefix = normRoot.endsWith(sep) ? normRoot : normRoot + sep;
    return normTarget.startsWith(prefix);
  }

  function resolveWorkspaceFile(rawInput) {
    if (typeof rawInput !== 'string' || !rawInput.trim() || rawInput.includes('\0')) invalid('path');
    let candidate = rawInput.trim().replace(/#.*$/, '');
    if (/^file:\/\//i.test(candidate)) {
      try {
        candidate = fileURLToPath(candidate);
      } catch {
        let stripped = candidate.replace(/^file:\/{2,3}/i, '');
        try { stripped = decodeURIComponent(stripped); } catch { /* keep raw */ }
        candidate = /^[a-zA-Z]:/.test(stripped) ? stripped : '/' + stripped;
      }
    }
    if (!isAbsolute(candidate)) invalid('path');
    // Reject UNC network shares (\\server\share, //server/share) and Windows device paths (\\?\ , \\.\) BEFORE any fs access.
    if (/^(?:\\\\|\/\/)/.test(candidate)) {
      throw new HubError(403, 'FORBIDDEN', '不允许访问网络共享或设备路径');
    }
    let realPath;
    let stat;
    try {
      realPath = realpathSync(resolve(candidate));
      stat = statSync(realPath);
    } catch {
      throw new HubError(404, 'NOT_FOUND', '文件不存在或无法读取');
    }
    if (!stat.isFile()) throw new HubError(400, 'INVALID_INPUT', '指定路径不是普通文件');
    if (stat.size > maxWorkspaceFileBytes) throw new HubError(413, 'TOO_LARGE', '文件超过 200 MiB 下载上限');
    if (isPathInside(realPath, resolvedDataDir)) {
      throw new HubError(403, 'FORBIDDEN', '不允许下载平台内部数据目录中的文件');
    }
    const roots = [];
    for (const dir of [settings.default_cwd, ...db.listAgents(true).filter(a => a.engine !== 'opencode-ssh').map(a => a.cwd)]) {
      if (!dir) continue;
      try { roots.push(realpathSync(resolve(dir))); } catch { /* skip unavailable cwd */ }
    }
    if (!roots.some(dir => isPathInside(realPath, dir))) {
      throw new HubError(403, 'FORBIDDEN', '仅允许下载已配置角色工作目录内的文件');
    }
    const ext = extname(realPath).toLowerCase();
    return {
      realPath,
      name: basename(realPath),
      size: stat.size,
      ext,
      imageMime: workspaceImageMimes.get(ext) ?? null,
    };
  }

  async function route(req, res) {
    const host = req.headers.host ?? '';
    const bound = server.address()?.address;
    const isLocalHost = /^(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(host);
    if (['127.0.0.1', '::1'].includes(bound) && !isLocalHost && !remote.isAllowedRemoteHost(host)) {
      throw new HubError(403, 'FORBIDDEN_HOST', '请通过本机地址或已配置的远程域名访问');
    }
    if (!remote.isAllowedOrigin(req, host)) {
      throw new HubError(403, 'FORBIDDEN_ORIGIN', '请求来源与控制台地址不一致');
    }
    const url = new URL(req.url, 'http://localhost');
    const { pathname } = url;
    const { method } = req;
    if (method === 'POST' && pathname === '/api/internal/mcp') return reply(res, 200, await callMcp(req));
    if (hubHeaders.some(header => req.headers[header] !== undefined)) {
      throw new HubError(403, 'FORBIDDEN', '内部管理凭证只可用于 MCP 调用');
    }

    // Public authentication endpoints (available to unauthenticated remote visitors)
    if (method === 'GET' && pathname === '/api/auth/status') {
      return reply(res, 200, remote.getAuthStatus(req));
    }
    if (method === 'POST' && pathname === '/api/auth/feishu-code') {
      return reply(res, 200, await remote.requestFeishuCode(req));
    }
    if (method === 'POST' && pathname === '/api/auth/login') {
      const result = remote.login(req, await readBody(req));
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Set-Cookie': result.cookie,
      });
      return res.end(JSON.stringify({ ok: true, expiresAt: result.expiresAt }));
    }
    if (method === 'POST' && pathname === '/api/auth/logout') {
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Set-Cookie': remote.buildLogoutCookie(req),
      });
      return res.end(JSON.stringify({ ok: true }));
    }

    // Remote access authentication gate (direct 127.0.0.1 loopback requests bypass automatically)
    if (!remote.isAuthenticated(req)) {
      if (method === 'GET' && publicRemoteAssets.has(pathname)) {
        const [file, mime] = assets.get(pathname);
        return serveStaticAsset(req, res, file, mime);
      }
      if (method === 'GET' && (pathname === '/' || pathname === '/index.html' || pathname === '/login')) {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        return res.end(readFileSync(new URL('public/login.html', import.meta.url)));
      }
      throw new HubError(401, 'UNAUTHORIZED', '请先完成远程登录验证');
    }

    if (method === 'GET' && pathname === '/login') {
      res.writeHead(302, { Location: '/' });
      return res.end();
    }

    if (pathname === '/api/remote-access') {
      if (method === 'GET') return reply(res, 200, remote.getStatus());
      if (method === 'PUT') return reply(res, 200, remote.saveConfig(await readBody(req)));
    }
    if (pathname === '/api/key-proxy') {
      if (method === 'GET') return reply(res, 200, keyProxy.getStatus());
      if (method === 'PUT') {
        const { providers } = await readBody(req);
        if (!providers || typeof providers !== 'object' || Array.isArray(providers)) invalid('providers');
        await keyProxy.saveProviders(providers);
        return reply(res, 200, keyProxy.getStatus());
      }
    }
    if (method === 'POST' && pathname === '/api/key-proxy/fetch-models') {
      return reply(res, 200, await keyProxy.fetchUpstreamModels(await readBody(req)));
    }
    if (pathname === '/api/feishu') {
      if (method === 'GET') return reply(res, 200, feishu.getStatus());
      if (method === 'PUT') return reply(res, 200, feishu.saveConfig(await readBody(req)));
    }
    if (method === 'POST' && pathname === '/api/feishu/test') {
      return reply(res, 200, await feishu.sendTestNotification());
    }
    if (method === 'POST' && pathname === '/api/ssh/probe') return reply(res, 200, await probeSsh(await readBody(req)));
    if (method === 'POST' && pathname === '/api/ssh/bootstrap') return reply(res, 200, await bootstrapSsh(await readBody(req)));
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
    const engineUpgrade = pathname.match(/^\/api\/engines\/([^/]+)\/upgrade$/);
    if (method === 'POST' && engineUpgrade) return reply(res, 200, await upgradeEngine(engineUpgrade[1]));
    if (method === 'GET') {
      if (pathname === '/api/health') {
        let version = null;
        try { version = JSON.parse(readFileSync(resolve(root, 'VERSION.json'), 'utf8')); } catch {
          try { version = { version: JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')).version }; } catch { /* ignore */ }
        }
        return reply(res, 200, {
          ok: true,
          pid: process.pid,
          root,
          dataDir,
          version,
          active: scheduler.getActiveState(),
        });
      }
      if (pathname === '/api/engines/versions') {
        return reply(res, 200, { engines: await cliManager.checkAll({ refresh: url.searchParams.get('refresh') === '1' }) });
      }
      if (pathname === '/api/engines/options') {
        return reply(res, 200, await loadEngineOptions(url.searchParams.get('refresh') === '1'));
      }
      if (pathname === '/api/fs/list') return reply(res, 200, await listDirectories(url.searchParams.get('path')));
      if (pathname === '/api/fs/file') {
        const file = resolveWorkspaceFile(url.searchParams.get('path'));
        const forceDownload = url.searchParams.get('download') === '1';
        if (url.searchParams.get('meta') === '1') {
          return reply(res, 200, {
            exists: true,
            name: file.name,
            size: file.size,
            ext: file.ext,
            isImage: Boolean(file.imageMime),
            downloadUrl: '/api/fs/file?path=' + encodeURIComponent(file.realPath) + '&download=1',
          });
        }
        const headers = {
          'Content-Type': (!forceDownload && file.imageMime) ? file.imageMime : 'application/octet-stream',
          'Content-Length': file.size,
          'X-Content-Type-Options': 'nosniff',
        };
        if (forceDownload || !file.imageMime) {
          headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`;
        }
        res.writeHead(200, headers);
        return pipeline(createReadStream(file.realPath), res);
      }
      if (pathname === '/api/fs/ssh-hosts') return reply(res, 200, { hosts: await listSshHosts(sshHome) });
      if (pathname === '/api/approvals') return reply(res, 200, db.listApprovals());
      if (pathname === '/api/approval-rules') {
        return reply(res, 200, db.listApprovalRules({ agentId: url.searchParams.get('agentId') }));
      }
      if (pathname === '/api/decisions') {
        const status = url.searchParams.get('status') ?? 'all';
        if (!['pending', 'decided', 'cancelled', 'all'].includes(status)) invalid('status');
        const rawLimit = url.searchParams.get('limit');
        const limit = rawLimit === null ? 50 : Number(rawLimit);
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) invalid('limit');
        return reply(res, 200, db.listDecisions({ status, limit }));
      }
      if (pathname === '/api/interactions') return reply(res, 200, scheduler.listPendingInteractions(url.searchParams.get('agentId')));
      if (pathname === '/api/schedules') return reply(res, 200, db.listSchedules(url.searchParams.get('agentId')));
      if (pathname === '/api/quota') {
        const range = url.searchParams.get('range') ?? 'today';
        const refresh = url.searchParams.get('refresh') === '1';
        return reply(res, 200, await loadQuotaSummary({ range, refresh }));
      }
      if (pathname === '/api/activity') {
        const limit = Number(url.searchParams.get('limit') ?? 50);
        if (!Number.isSafeInteger(limit) || limit < 0) invalid('limit');
        const offset = Number(url.searchParams.get('offset') ?? 0);
        if (!Number.isSafeInteger(offset) || offset < 0) invalid('offset');
        const compact = url.searchParams.get('compact') === '1';
        const agentId = url.searchParams.get('agentId');
        const status = url.searchParams.get('status');
        return reply(res, 200, db.listActivity({ limit: Math.min(limit, 200), offset, agentId, status, compact }));
      }
      if (pathname.startsWith('/api/uploads/')) {
        const upload = findUpload(uploadDir, pathname.slice('/api/uploads/'.length));
        if (!upload) throw new HubError(404, 'NOT_FOUND', '附件不存在');
        if (url.searchParams.get('meta') === '1') {
          return reply(res, 200, {
            id: upload.id, name: upload.name, size: upload.size, mime: upload.mime, kind: upload.kind,
            url: '/api/uploads/' + upload.id,
          });
        }
        const headers = {
          'Content-Type': upload.kind === 'image' ? upload.mime : 'application/octet-stream',
          'Content-Length': upload.size,
          'X-Content-Type-Options': 'nosniff',
        };
        if (upload.kind !== 'image') {
          headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(upload.name)}`;
        }
        res.writeHead(200, headers);
        return pipeline(createReadStream(upload.path), res);
      }
      if (pathname === '/api/events') {
        return sse(res, url.searchParams.get('agentId'), { overview: url.searchParams.get('scope') === 'overview' });
      }
      if (pathname === '/api/agents') {
        const agents = db.listAgents(url.searchParams.get('includeArchived') === '1');
        const allPending = scheduler.listPendingInteractions();
        const interactionCounts = new Map();
        for (const info of allPending) {
          let entry = interactionCounts.get(info.agent_id);
          if (!entry) { entry = { human: 0, internal: 0 }; interactionCounts.set(info.agent_id, entry); }
          if (info.assignee_type === 'agent') entry.internal++;
          else entry.human++;
        }
        return reply(res, 200, agents.map(agent => {
          const counts = interactionCounts.get(agent.id);
          return {
            ...agent,
            pending_interactions: counts?.human ?? 0,
            internal_interactions: counts?.internal ?? 0,
            can_steer: scheduler.canSteer(agent.id),
          };
        }));
      }
      if (assets.has(pathname)) {
        const [file, mime] = assets.get(pathname);
        return serveStaticAsset(req, res, file, mime);
      }
      if (pathname === '/api/history/search') {
        const query = url.searchParams.get('q') ?? '';
        const agentIdParam = url.searchParams.get('agentId')?.trim() || null;
        const sourceGroupParam = url.searchParams.get('sourceGroup')?.trim() || 'all';
        if (!['all', 'user', 'auto'].includes(sourceGroupParam)) invalid('sourceGroup');
        const includeEvents = ['1', 'true'].includes(url.searchParams.get('includeEvents') ?? '');
        const limitParam = url.searchParams.get('limit');
        const limit = limitParam == null ? 30 : Number(limitParam);
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) invalid('limit');
        const offsetParam = url.searchParams.get('offset');
        const offset = offsetParam == null ? 0 : Number(offsetParam);
        if (!Number.isSafeInteger(offset) || offset < 0) invalid('offset');
        const agentIds = agentIdParam
          ? [getAgent(agentIdParam).id]
          : db.listAgents(true).map(a => a.id);
        return reply(res, 200, db.searchRuns({
          agentIds,
          query: query || null,
          sourceGroup: sourceGroupParam === 'all' ? null : sourceGroupParam,
          includeEvents,
          limit,
          offset,
        }));
      }
      const runDetailId = pathname.match(/^\/api\/runs\/([^/]+)$/)?.[1];
      if (runDetailId) {
        const run = db.attachReplyMeta(getRun(runDetailId));
        const owner = db.getAgent(run.agent_id);
        const maxHydrateBytes = url.searchParams.get('hydrate') === '1' ? Infinity : 256 * 1024;
        return reply(res, 200, { ...run, agent_name: owner?.name ?? null, events: runEvents(runDetailId, { maxHydrateBytes }) });
      }
      const runBlobMatch = pathname.match(/^\/api\/runs\/([^/]+)\/blobs\/([0-9a-f]{64})$/);
      if (runBlobMatch) {
        const [, blobRunId, hash] = runBlobMatch;
        getRun(blobRunId);
        if (!db.runHasBlob(blobRunId, hash)) throw new HubError(404, 'NOT_FOUND', '事件内容块不存在');
        const text = db.getBlobText(hash);
        if (text === null) throw new HubError(404, 'NOT_FOUND', '事件内容块不存在');
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'private, max-age=3600' });
        return res.end(text);
      }
      const runId = pathname.match(/^\/api\/runs\/([^/]+)\/events$/)?.[1];
      if (runId) {
        getRun(runId);
        const maxHydrateBytes = url.searchParams.get('hydrate') === '1' ? Infinity : 256 * 1024;
        return reply(res, 200, runEvents(runId, { maxHydrateBytes }));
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
      if (method === 'POST' && action === 'run') return reply(res, 202, await cron.triggerNow(id));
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
      if (action === 'retry') {
        if (body.idempotencyKey !== undefined && (typeof body.idempotencyKey !== 'string' || !body.idempotencyKey.trim())) {
          invalid('idempotencyKey');
        }
        return reply(res, 202, scheduler.retryRun(id, body.queue === true, { idempotencyKey: body.idempotencyKey }));
      }
      if (body.reason !== undefined && typeof body.reason !== 'string') invalid('reason');
      const reason = body.reason?.trim() || undefined;
      return reply(res, 200, action === 'approve' ? scheduler.approveRun(id, reason) : coordinator.reject(id, reason));
    }
    if (method === 'POST' && pathname === '/api/uploads') {
      const body = await readBody(req, { limit: uploadBodyLimit, tooLarge: '文件超过 15 MiB' });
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

    if (method === 'POST' && pathname === '/api/approval-rules') {
      const actor = requireApprovalAdmin(req);
      const ruleInput = validateApprovalRuleInput(await readBody(req));
      if (ruleInput.agent_id !== '*') getAgent(ruleInput.agent_id);
      return reply(res, 201, db.createApprovalRule({ ...ruleInput, created_by: actor }));
    }
    const deleteRuleId = pathname.match(/^\/api\/approval-rules\/([^/]+)$/)?.[1];
    if (method === 'DELETE' && deleteRuleId) {
      requireApprovalAdmin(req);
      if (!db.deleteApprovalRule(deleteRuleId)) throw new HubError(404, 'NOT_FOUND', '审批规则不存在');
      res.writeHead(204);
      return res.end();
    }

    const respondId = pathname.match(/^\/api\/interactions\/([^/]+)\/respond$/)?.[1];
    if (method === 'POST' && respondId) {
      const body = await readBody(req);
      const { rememberRule, ...responsePayload } = body;
      let actor = null;
      let builtRule = null;
      if (rememberRule) {
        actor = requireApprovalAdmin(req);
        if (rememberRule !== true && (typeof rememberRule !== 'object' || Array.isArray(rememberRule))) {
          invalid('rememberRule');
        }
        const pendingInfo = scheduler.getPendingInteraction(respondId)?.info ?? null;
        if (pendingInfo) {
          const opts = typeof rememberRule === 'object' ? rememberRule : {};
          builtRule = buildRuleFromInteraction(pendingInfo, responsePayload, opts);
        }
      }
      const result = scheduler.respondInteraction(respondId, responsePayload);
      if (builtRule) {
        if (builtRule.ruleInput) {
          try {
            result.rule = db.createApprovalRule({ ...builtRule.ruleInput, created_by: actor });
          } catch (error) {
            result.ruleError = error?.message ?? '保存审批规则失败';
          }
        } else if (builtRule.skippedReason) {
          result.ruleSkippedReason = builtRule.skippedReason;
        }
      }
      return reply(res, 200, result);
    }

    if (method === 'POST' && pathname === '/api/decisions/decide-batch') {
      const body = await readBody(req);
      return reply(res, 200, decideDecisionBatch(body?.items));
    }

    const decisionAction = pathname.match(/^\/api\/decisions\/([^/]+)\/(decide|cancel)$/);
    if (method === 'POST' && decisionAction) {
      const [, id, action] = decisionAction;
      const body = await readBody(req, { allowEmpty: true });
      return reply(res, 200, action === 'cancel' ? cancelDecisionItem(id, body) : decideDecisionItem(id, body));
    }

    const match = pathname.match(/^\/api\/agents\/([^/]+)(?:\/(runs|topics|send|stop|steer|handoff|compact))?$/);
    if (match) {
      const [, id, action] = match;
      if (method === 'GET' && action === 'topics') {
        getAgent(id);
        const status = url.searchParams.get('status') ?? 'all';
        if (!['open', 'resolved', 'all'].includes(status)) invalid('status');
        const rawLimit = url.searchParams.get('limit');
        let limit = 50;
        if (rawLimit !== null) {
          limit = Number(rawLimit);
          if (!Number.isSafeInteger(limit) || limit < 1) invalid('limit');
          limit = Math.min(limit, 100);
        }
        return reply(res, 200, db.listTopics(id, { status, limit }));
      }
      if (method === 'GET' && action === 'runs') {
        getAgent(id);
        const rawLimit = url.searchParams.get('limit');
        let limit = null;
        if (rawLimit !== null) {
          limit = Number(rawLimit);
          if (!Number.isSafeInteger(limit) || limit < 1) invalid('limit');
          limit = Math.min(limit, 500);
        }
        const rawBefore = url.searchParams.get('before');
        let before = null;
        if (rawBefore !== null) {
          before = rawBefore.trim();
          if (!before) invalid('before');
        }
        const rawSourceGroup = url.searchParams.get('sourceGroup');
        let sourceGroup = null;
        if (rawSourceGroup !== null && rawSourceGroup !== 'all') {
          if (!['user', 'auto'].includes(rawSourceGroup)) invalid('sourceGroup');
          sourceGroup = rawSourceGroup;
        }
        const rawTopicId = url.searchParams.get('topicId');
        let topicId = null;
        if (rawTopicId !== null) {
          topicId = rawTopicId.trim();
          if (!topicId) invalid('topicId');
        }
        return reply(res, 200, db.listRuns(id, limit, { before, sourceGroup, topicId }));
      }
      if (method === 'POST' && action === 'send') {
        const body = await readBody(req);
        const attachments = body.attachments === undefined ? [] : body.attachments;
        if (!Array.isArray(attachments)) invalid('attachments');
        const uploadedItems = attachments.map(item => {
          const found = item && typeof item === 'object' && Object.keys(item).length === 1 && findUpload(uploadDir, item.id);
          if (!found) invalid('attachments');
          return found;
        });
        const attachmentIds = uploadedItems.map(item => item.id);
        if (attachmentIds.length && (body.prompt === undefined || (typeof body.prompt === 'string' && !body.prompt.trim()))) {
          body.prompt = uploadedItems.every(item => item.kind === 'image') ? '请描述附图。' : '请查看并处理附带的文件。';
        }
        let topicId = null;
        if (body.topicId !== undefined && body.topicId !== null && body.topicId !== '') {
          if (typeof body.topicId !== 'string' || !body.topicId.trim()) invalid('topicId');
          const topic = db.getTopic(body.topicId.trim());
          if (!topic || topic.agent_id !== id) throw new HubError(404, 'NOT_FOUND', '持续议题不存在');
          topicId = topic.id;
        }
        let replyToRunId = null;
        if (body.replyToRunId !== undefined && body.replyToRunId !== null && body.replyToRunId !== '') {
          if (typeof body.replyToRunId !== 'string' || !body.replyToRunId.trim()) invalid('replyToRunId');
          const refRun = db.getRun(body.replyToRunId.trim());
          if (!refRun || refRun.agent_id !== id) throw new HubError(404, 'NOT_FOUND', '引用的历史轮次不存在');
          replyToRunId = refRun.id;
        }
        if (body.interrupt !== undefined && typeof body.interrupt !== 'boolean') invalid('interrupt');
        const { prompt, ...options } = taskFields(body);
        const compactMatch = !attachmentIds.length && !replyToRunId ? prompt.trim().match(/^\/compact(?:\s+([\s\S]+))?$/i) : null;
        if (compactMatch) {
          const { run } = scheduler.compactAgent(id, { instructions: compactMatch[1] ?? '' });
          return reply(res, 202, run);
        }
        const prevRunId = body.interrupt ? scheduler.activeRuns.get(id)?.run?.id : null;
        const result = scheduler.sendTask(id, prompt, {
          ...options,
          queue: body.interrupt ? true : options.queue,
          priority: body.interrupt ? 10 : 5,
          attachmentIds, topicId, replyToRunId,
        });
        if (topicId) db.updateTopic(topicId, { last_run_id: result.run.id });
        if (body.interrupt && !result.duplicate && prevRunId && prevRunId !== result.run.id) {
          await scheduler.stopAgent(id, prevRunId).catch(() => {});
        }
        const savedRun = db.attachReplyMeta(db.getRun(result.run.id) ?? result.run);
        return reply(res, result.duplicate ? 200 : 202, savedRun);
      }
      if (method === 'POST' && action === 'handoff') return reply(res, 202, scheduler.handoffAgent(id).run);
      if (method === 'POST' && action === 'compact') {
        const body = await readBody(req, { allowEmpty: true });
        if (body.instructions !== undefined && typeof body.instructions !== 'string') invalid('instructions');
        return reply(res, 202, scheduler.compactAgent(id, { instructions: body.instructions ?? '' }).run);
      }
      if (method === 'POST' && action === 'stop') {
        const body = await readBody(req, { allowEmpty: true });
        if (body.runId !== undefined && (typeof body.runId !== 'string' || !body.runId.trim())) invalid('runId');
        return reply(res, 202, await scheduler.stopAgent(id, body.runId ?? null));
      }
      if (method === 'POST' && action === 'steer') {
        const { prompt, attachments = [], runId, replyToRunId } = await readBody(req);
        taskFields({ prompt });
        if (runId !== undefined && (typeof runId !== 'string' || !runId.trim())) invalid('runId');
        let validReplyTo = null;
        if (replyToRunId !== undefined && replyToRunId !== null && replyToRunId !== '') {
          if (typeof replyToRunId !== 'string' || !replyToRunId.trim()) invalid('replyToRunId');
          const refRun = db.getRun(replyToRunId.trim());
          if (!refRun || refRun.agent_id !== id) throw new HubError(404, 'NOT_FOUND', '引用的历史轮次不存在');
          validReplyTo = refRun.id;
        }
        if (!Array.isArray(attachments)) invalid('attachments');
        const attachmentIds = attachments.map(item => {
          const id = typeof item === 'string' ? item : item?.id;
          if (typeof id !== 'string' || !id.trim() || (typeof item === 'object' && Object.keys(item).length !== 1)) {
            invalid('attachments');
          }
          return id;
        });
        return reply(res, 200, await scheduler.steerAgent(id, prompt, attachmentIds, runId ?? null, validReplyTo));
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
  server.once('listening', () => {
    approvalRouter.recover();
    const port = server.address()?.port;
    if (enableRemoteTunnel && port) remote.start(port);
  });
  cron.start();
  if (enableFeishu) feishu.start();

  async function close() {
    remote.close();
    feishu.close();
    cron.stop();
    approvalRouter.close();
    coordinator.unsubscribe();
    unsubscribeSse();
    for (const timer of overviewNoteFlushTimers.values()) clearTimeout(timer);
    overviewNoteFlushTimers.clear();
    overviewNoteState.clear();
    picker?.abort();
    for (const stream of streams) stream.end();
    const stopped = new Promise((resolve, reject) => {
      server.close(error => error && error.code !== 'ERR_SERVER_NOT_RUNNING' ? reject(error) : resolve());
    });
    server.closeIdleConnections?.();
    try {
      await Promise.all([stopped, scheduler.close(), cron.drain?.(3000)]);
    } finally {
      try { await keyProxy.close(); } finally { db.close(); }
    }
  }

  return { server, scheduler, coordinator, approvalRouter, decisions: decisionService, cron, db, keyProxy, feishuBridge: feishu, remoteAccess: remote, approvalAdminToken: resolvedApprovalAdminToken, close };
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
