import { copyFileSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { CodexAdapter } from './codex.mjs';
import { hubEnvironment, hubEnvNames, hubMcpArgsFor, killProcessTree, readLines, readNdjson, settlesWithin, spawnPiped } from './process-utils.mjs';

const desktopPlugins = ['codex-app-tools', 'computer-use', 'unified-computer-use', 'browser', 'chrome']
  .map(name => name + '@openai-bundled');
const sandboxes = { readonly: 'read-only', workspace: 'workspace-write', auto: 'danger-full-access', full: 'danger-full-access' };
const interactionKinds = new Map([
  ['item/commandExecution/requestApproval', 'command_approval'],
  ['item/fileChange/requestApproval', 'file_approval'],
  ['item/permissions/requestApproval', 'permissions_approval'],
  ['mcpServer/elicitation/request', 'mcp_elicitation'],
  ['item/tool/requestUserInput', 'user_input'],
  ['execCommandApproval', 'command_approval'],
  ['applyPatchApproval', 'file_approval'],
]);
const legacyApprovals = new Set(['execCommandApproval', 'applyPatchApproval']);
const approvalDecisions = ['accept', 'acceptForSession', 'decline', 'cancel'];
const toolItems = new Set([
  'commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'collabAgentToolCall',
  'webSearch', 'imageView', 'imageGeneration',
]);
const tokenFields = ['inputTokens', 'outputTokens', 'totalTokens'];

const defaultCodexHome = env => env.CODEX_HOME || join(homedir(), '.codex');
const isolatedSyncFiles = ['auth.json', '.credentials.json', '.env', 'config.toml', 'opencodex-catalog.json', 'models_cache.json'];
const isolatedRolloutCache = new Map();

function findRolloutFile(dir, sessionId) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      const hit = findRolloutFile(full, sessionId);
      if (hit) return hit;
    } else if (entry.name.endsWith(`${sessionId}.jsonl`)) {
      return full;
    }
  }
  return null;
}

export function prepareIsolatedCodexHome(sourceHome, isolatedHome, resumeSessionId = null) {
  if (!sourceHome || !isolatedHome || resolve(sourceHome) === resolve(isolatedHome)) return;
  mkdirSync(isolatedHome, { recursive: true });
  for (const name of isolatedSyncFiles) {
    const src = join(sourceHome, name);
    let srcStat;
    try { srcStat = statSync(src); } catch { continue; }
    if (!srcStat.isFile()) continue;
    const dst = join(isolatedHome, name);
    let dstStat;
    try { dstStat = statSync(dst); } catch { /* Not copied yet. */ }
    if (!dstStat || srcStat.mtimeMs > dstStat.mtimeMs ||
        (srcStat.mtimeMs === dstStat.mtimeMs && dstStat.size !== srcStat.size)) {
      copyFileSync(src, dst);
    }
  }
  if (resumeSessionId) {
    const cacheKey = resolve(isolatedHome) + '\0' + resumeSessionId;
    const cachedPath = isolatedRolloutCache.get(cacheKey);
    const cachedValid = cachedPath && statSync(cachedPath, { throwIfNoEntry: false })?.isFile();
    if (!cachedValid) {
      if (cachedPath) isolatedRolloutCache.delete(cacheKey);
      const existing = findRolloutFile(join(isolatedHome, 'sessions'), resumeSessionId);
      if (existing) {
        if (isolatedRolloutCache.size > 4096) isolatedRolloutCache.clear();
        isolatedRolloutCache.set(cacheKey, existing);
      } else {
        const srcRollout = findRolloutFile(join(sourceHome, 'sessions'), resumeSessionId);
        if (srcRollout) {
          const dstRollout = join(isolatedHome, relative(sourceHome, srcRollout));
          mkdirSync(dirname(dstRollout), { recursive: true });
          copyFileSync(srcRollout, dstRollout);
          if (isolatedRolloutCache.size > 4096) isolatedRolloutCache.clear();
          isolatedRolloutCache.set(cacheKey, dstRollout);
        }
      }
    }
  }
}
const extraConfig = agent => JSON.parse(agent.extra_config_json ?? '{}') ?? {};
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const bareMcpName = /^[\w-]+(?![\s\S])/;
const tomlString = value => JSON.stringify(value).replaceAll('\x7f', '\\u007f');
export const isMcpName = name => typeof name === 'string' && name.trim().length > 0;
const isThreadControl = name => name.startsWith('codex-thread-control');

function parseTomlQuoted(text, pos) {
  const quote = text[pos];
  if (quote === "'") {
    const end = text.indexOf("'", pos + 1);
    if (end < 0) return null;
    return { value: text.slice(pos + 1, end), next: end + 1 };
  }
  if (quote === '"') {
    let i = pos + 1;
    while (i < text.length) {
      if (text[i] === '\\') { i += 2; continue; }
      if (text[i] === '"') {
        const raw = text.slice(pos, i + 1);
        try {
          const value = JSON.parse(raw.replace(/\\(?:U([\da-fA-F]{8})|.)/g, (escape, unicode) =>
            unicode ? JSON.stringify(String.fromCodePoint(parseInt(unicode, 16))).slice(1, -1) : escape));
          return { value, next: i + 1 };
        } catch {
          return null;
        }
      }
      i++;
    }
  }
  return null;
}

function parseTomlKeyPath(text, start = 0, stopChars = '=]') {
  const keys = [];
  let i = start;
  while (i < text.length) {
    while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i++;
    if (i >= text.length || stopChars.includes(text[i])) break;
    let key;
    if (text[i] === '"' || text[i] === "'") {
      const parsed = parseTomlQuoted(text, i);
      if (!parsed) return null;
      key = parsed.value;
      i = parsed.next;
    } else {
      const m = /^[\w-]+/.exec(text.slice(i));
      if (!m) return null;
      key = m[0];
      i += key.length;
    }
    keys.push(key);
    while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i++;
    if (text[i] === '.') { i++; continue; }
    break;
  }
  return keys.length ? { keys, next: i } : null;
}

function stripTomlComment(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inDouble) {
      if (ch === '\\') i++;
      else if (ch === '"') inDouble = false;
    } else if (inSingle) {
      if (ch === "'") inSingle = false;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

function applyInlineTableFields(info, rhs) {
  const trimmed = rhs.trim();
  if (!trimmed.startsWith('{')) return;
  const inner = trimmed.slice(1, trimmed.lastIndexOf('}') >= 0 ? trimmed.lastIndexOf('}') : undefined);
  let i = 0;
  while (i < inner.length) {
    while (i < inner.length && /[\s,]/.test(inner[i])) i++;
    if (i >= inner.length) break;
    const kp = parseTomlKeyPath(inner, i, '=');
    if (!kp || inner[kp.next] !== '=') break;
    const field = kp.keys.join('.');
    let valStart = kp.next + 1;
    while (valStart < inner.length && (inner[valStart] === ' ' || inner[valStart] === '\t')) valStart++;
    let depth = 0;
    let inSingle = false;
    let inDouble = false;
    let j = valStart;
    while (j < inner.length) {
      const ch = inner[j];
      if (inDouble) {
        if (ch === '\\') j++;
        else if (ch === '"') inDouble = false;
      } else if (inSingle) {
        if (ch === "'") inSingle = false;
      } else if (ch === '"') inDouble = true;
      else if (ch === "'") inSingle = true;
      else if (ch === '[' || ch === '{') depth++;
      else if (ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
      else if (ch === ',' && depth === 0) break;
      j++;
    }
    const val = inner.slice(valStart, j).trim();
    if (field === 'command') info.hasCommand = true;
    else if (field === 'url') info.hasUrl = true;
    else if (field === 'enabled' && /^false(?:\s|$)/.test(val)) info.disabled = true;
    else if (field === 'enabled' && /^true(?:\s|$)/.test(val)) info.disabled = false;
    i = j + 1;
  }
}

function parseTopLevelMcpInlineTable(rhs, ensureInfo) {
  const trimmed = rhs.trim();
  if (!trimmed.startsWith('{')) return;
  const inner = trimmed.slice(1, trimmed.lastIndexOf('}') >= 0 ? trimmed.lastIndexOf('}') : undefined);
  let i = 0;
  while (i < inner.length) {
    while (i < inner.length && /[\s,]/.test(inner[i])) i++;
    if (i >= inner.length) break;
    const kp = parseTomlKeyPath(inner, i, '=');
    if (!kp || inner[kp.next] !== '=') break;
    let valStart = kp.next + 1;
    while (valStart < inner.length && (inner[valStart] === ' ' || inner[valStart] === '\t')) valStart++;
    let depth = 0;
    let inSingle = false;
    let inDouble = false;
    let j = valStart;
    while (j < inner.length) {
      const ch = inner[j];
      if (inDouble) {
        if (ch === '\\') j++;
        else if (ch === '"') inDouble = false;
      } else if (inSingle) {
        if (ch === "'") inSingle = false;
      } else if (ch === '"') inDouble = true;
      else if (ch === "'") inSingle = true;
      else if (ch === '[' || ch === '{') depth++;
      else if (ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
      else if (ch === ',' && depth === 0) break;
      j++;
    }
    const val = inner.slice(valStart, j).trim();
    const info = ensureInfo(kp.keys[0]);
    if (kp.keys.length === 1) {
      applyInlineTableFields(info, val);
    } else if (kp.keys.length === 2) {
      const field = kp.keys[1];
      if (field === 'command') info.hasCommand = true;
      else if (field === 'url') info.hasUrl = true;
      else if (field === 'enabled' && /^false(?:\s|$)/.test(val)) info.disabled = true;
      else if (field === 'enabled' && /^true(?:\s|$)/.test(val)) info.disabled = false;
    }
    i = j + 1;
  }
}

function parseMcpServerSections(codexHome) {
  let config;
  try {
    config = readFileSync(join(codexHome, 'config.toml'), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return new Map();
    throw error;
  }
  const sections = new Map();
  const ensureInfo = name => {
    let info = sections.get(name);
    if (!info) {
      info = { name, hasCommand: false, hasUrl: false, disabled: false };
      sections.set(name, info);
    }
    return info;
  };
  let tablePrefix = [];
  for (const rawLine of config.split(/\r?\n/)) {
    const clean = stripTomlComment(rawLine).trim();
    if (!clean) continue;
    if (clean.startsWith('[')) {
      const isArrayTable = clean.startsWith('[[');
      const start = isArrayTable ? 2 : 1;
      const parsed = parseTomlKeyPath(clean, start, ']');
      const expectedClose = isArrayTable ? ']]' : ']';
      if (parsed && clean.slice(parsed.next).trim() === expectedClose) {
        tablePrefix = parsed.keys;
        if (tablePrefix[0] === 'mcp_servers' && tablePrefix.length >= 2) {
          ensureInfo(tablePrefix[1]);
        }
      } else {
        tablePrefix = [];
      }
      continue;
    }
    const kp = parseTomlKeyPath(clean, 0, '=');
    if (!kp || clean[kp.next] !== '=') continue;
    const rhs = clean.slice(kp.next + 1).trim();
    const fullPath = [...tablePrefix, ...kp.keys];
    if (fullPath[0] !== 'mcp_servers') continue;
    if (fullPath.length === 1) {
      parseTopLevelMcpInlineTable(rhs, ensureInfo);
      continue;
    }
    const info = ensureInfo(fullPath[1]);
    if (fullPath.length === 2) {
      applyInlineTableFields(info, rhs);
    } else if (fullPath.length === 3) {
      const field = fullPath[2];
      if (field === 'command') info.hasCommand = true;
      else if (field === 'url') info.hasUrl = true;
      else if (field === 'enabled' && /^false(?:\s|$)/.test(rhs)) info.disabled = true;
      else if (field === 'enabled' && /^true(?:\s|$)/.test(rhs)) info.disabled = false;
    }
  }
  return sections;
}

function discoverMcpNames(codexHome) {
  return [...parseMcpServerSections(codexHome).keys()];
}

export function discoverThreadControlMcps(codexHome) {
  return discoverMcpNames(codexHome).filter(isThreadControl);
}

export function discoverLocalStdioMcps(codexHome) {
  return [...parseMcpServerSections(codexHome).values()]
    .filter(info => info.hasCommand && !info.hasUrl && !info.disabled)
    .map(info => info.name);
}

export function buildAppServerArgs(agent, { hubContext, codexHome = defaultCodexHome(process.env) } = {}) {
  const args = ['app-server', '--stdio'];
  const extra = extraConfig(agent);
  const sections = parseMcpServerSections(codexHome);
  const registered = new Set(sections.keys());
  const allowed = new Set(Array.isArray(extra.allowedMcps) ? extra.allowedMcps : []);
  const disabled = new Set([...registered].filter(isThreadControl));
  if (extra.keepDesktopPlugins !== true) {
    args.push('--disable', 'computer_use', '--disable', 'browser_use');
    // The CLI treats quotes in the override path as literal key characters.
    for (const id of desktopPlugins) args.push('-c', 'plugins.' + id + '.enabled=false');
    disabled.add('node_repl');
    // Disable heavy local stdio MCP child processes (e.g. rea) by default unless explicitly allowlisted.
    for (const info of sections.values()) {
      if (info.name === 'agent_hub') continue;
      if (info.hasCommand && !info.hasUrl && !info.disabled && !allowed.has(info.name)) {
        disabled.add(info.name);
      }
    }
  }
  // Isolate OrgDeck Codex turns from desktop global memories, ultrafast defaults, and desktop turn-ended hooks.
  args.push('--disable', 'memories', '--disable', 'ultrafast_mode', '-c', 'notify=[]');
  if (agent.service_tier !== 'fast') args.push('--disable', 'fast_mode');
  // These tools are opt-in in Codex's default collaboration mode.
  args.push('--enable', 'default_mode_request_user_input', '--enable', 'request_permissions_tool');
  if (extra.disableApps === true) args.push('--disable', 'apps');
  if (Array.isArray(extra.disabledMcps)) for (const name of extra.disabledMcps) disabled.add(name);
  if (hubContext) disabled.delete('agent_hub');
  const dottedOverrides = [];
  const tableOverrides = [];
  for (const name of disabled) {
    if (!isMcpName(name)) throw new Error('Invalid Codex MCP name: ' + name);
    // Even a disabled entry needs a valid transport on a fresh CLI profile.
    const fallbackCommand = registered.has(name) ? '' : tomlString(process.execPath);
    if (!bareMcpName.test(name)) {
      const transport = fallbackCommand ? ',command=' + fallbackCommand : '';
      tableOverrides.push(tomlString(name) + '={enabled=false' + transport + '}');
      continue;
    }
    const path = 'mcp_servers.' + name;
    if (fallbackCommand) dottedOverrides.push('-c', path + '.command=' + fallbackCommand);
    dottedOverrides.push('-c', path + '.enabled=false');
  }
  // Apply the table before dotted overrides so the CLI keeps both sets of keys.
  if (tableOverrides.length) args.push('-c', 'mcp_servers={' + tableOverrides.join(',') + '}');
  args.push(...dottedOverrides);
  if (hubContext) {
    const server = { enabled: true, command: process.execPath, args: hubMcpArgsFor(agent, hubContext), env_vars: hubEnvNames, default_tools_approval_mode: 'approve' };
    for (const [key, value] of Object.entries(server)) {
      args.push('-c', 'mcp_servers.agent_hub.' + key + '=' + JSON.stringify(value));
    }
  }
  return args;
}

// Shared by the REST validator and the wire response so an invalid answer stays pending.
export function buildInteractionResponse(method, params, response) {
  const kind = interactionKinds.get(method);
  const cancelled = response == null;
  if (!cancelled && !isObject(response)) throw new TypeError('response');
  switch (kind) {
    case 'command_approval':
    case 'file_approval': {
      const decision = cancelled ? 'cancel' : response.decision;
      if (!approvalDecisions.includes(decision)) throw new TypeError('decision');
      if (legacyApprovals.has(method)) {
        const legacy = { accept: 'approved', acceptForSession: 'approved_for_session',
          decline: { denied: { rejection: 'Declined by user' } }, cancel: 'abort' };
        return { decision: legacy[decision] };
      }
      return { decision };
    }
    case 'permissions_approval': {
      const { accept = false, scope = 'turn' } = cancelled ? {} : response;
      if (!cancelled && typeof response.accept !== 'boolean') throw new TypeError('accept');
      if (!['turn', 'session'].includes(scope)) throw new TypeError('scope');
      const { network, fileSystem } = accept ? params.permissions ?? {} : {};
      const permissions = { ...(network != null && { network }), ...(fileSystem != null && { fileSystem }) };
      return { permissions, scope: accept ? scope : 'turn' };
    }
    case 'mcp_elicitation': {
      const action = cancelled ? 'cancel' : response.action;
      if (!['accept', 'decline', 'cancel'].includes(action)) throw new TypeError('action');
      const requestedPersist = cancelled ? null : (response._meta?.persist ?? response.persist);
      const allowedPersist = Array.isArray(params?._meta?.persist) ? params._meta.persist : [];
      const persist = action === 'accept' && typeof requestedPersist === 'string' && allowedPersist.includes(requestedPersist)
        ? requestedPersist : null;
      return { action, content: action === 'accept' ? response.content ?? null : null, _meta: persist ? { persist } : null };
    }
    case 'user_input': {
      const answers = cancelled ? {} : response.answers;
      if (!isObject(answers)) throw new TypeError('answers');
      const questions = params.questions && new Set(params.questions.map(question => question.id));
      return { answers: Object.fromEntries(Object.entries(answers).map(([id, answer]) => {
        if ((questions && !questions.has(id)) || !Array.isArray(answer?.answers) ||
            answer.answers.some(value => typeof value !== 'string')) throw new TypeError('answers');
        return [id, { answers: answer.answers }];
      })) };
    }
    default: throw new TypeError('method');
  }
}

function turnInput(text, paths) {
  return [{ type: 'text', text, text_elements: [] }, ...paths.map(path => ({ type: 'localImage', path }))];
}

function tokenDelta(total, baseline) {
  const usage = {};
  for (const field of tokenFields) {
    if (Number.isFinite(total[field])) usage[field] = Math.max(0, total[field] - (baseline?.[field] ?? 0));
  }
  return usage;
}

export class CodexAppServerAdapter extends CodexAdapter {
  interactive = true;
  sessions = new Map();
  #turns = new Map();
  #closing = false;

  constructor({ command = 'codex', env = process.env, codexHome, isolatedCodexHome, idleTimeoutMs = 10 * 60 * 1000,
    interruptTimeoutMs = 5000, shutdownTimeoutMs = 1000, rpcTimeoutMs = 30000 } = {}) {
    const sourceCodexHome = codexHome ?? defaultCodexHome(env);
    const effectiveHome = isolatedCodexHome ?? codexHome;
    super({ command, env: effectiveHome ? { ...env, CODEX_HOME: effectiveHome } : env });
    Object.assign(this, {
      codexHome: sourceCodexHome, isolatedCodexHome: isolatedCodexHome ?? null,
      idleTimeoutMs, interruptTimeoutMs, shutdownTimeoutMs, rpcTimeoutMs,
    });
  }

  setIdleTimeoutMs(ms) {
    this.idleTimeoutMs = ms;
    for (const session of this.sessions.values()) {
      if (!session.activeTurn && session.idleTimer && !session.closing) this.#scheduleIdleShutdown(session);
    }
  }

  runTurn(agent, prompt, { attachments = [], hubContext, onEvent, onInteraction, logWrite, sessionKey, compact = false } = {}) {
    if (this.#closing) throw new Error('Codex adapter is closing');
    const key = sessionKey ?? agent.id;
    if (this.#turns.has(key)) throw new Error('Codex agent already has an active turn');
    const turn = {
      agentId: key, ephemeral: Boolean(sessionKey), compact: Boolean(compact),
      onEvent, onInteraction, logWrite, ready: Promise.withResolvers(), completion: Promise.withResolvers(),
      interactions: new Map(), textByItem: new Map(),
    };
    this.#turns.set(key, turn);
    void this.#prepareTurn(agent, prompt, attachments, hubContext, turn).catch(error => {
      if (turn.finished) return;
      const result = { exitCode: 1, failure: error.message, sessionId: turn.threadId };
      this.#finishTurn(turn, result);
      if (error.code === 'CODEX_RPC_TIMEOUT' && turn.session) void this.#shutdown(turn.session).catch(console.error);
    });
    return {
      done: turn.completion.promise,
      get child() { return turn.session?.child; },
      canSteer: () => Boolean(turn.id && !turn.stopping && !turn.finished),
      steer: async (text, paths = []) => {
        await turn.ready.promise;
        if (turn.finished || turn.stopping) throw new Error('Codex turn is no longer running');
        return this.#rpc(turn.session, 'turn/steer', {
          threadId: turn.threadId, expectedTurnId: turn.id, input: turnInput(text, paths),
        });
      },
      interrupt: () => (turn.interrupting ??= this.#interrupt(turn).catch(error => {
        turn.interrupting = undefined;
        throw error;
      })),
    };
  }

  async #prepareTurn(agent, prompt, attachments, hubContext, turn) {
    const context = hubContext ?? undefined;
    const args = buildAppServerArgs(agent, { hubContext: context, codexHome: this.codexHome });
    const { model, service_tier: serviceTier, effort, cwd } = agent;
    const approvalPolicy = agent.permission_mode === 'full' ? 'never' : 'on-request';
    const sandbox = sandboxes[agent.permission_mode ?? 'workspace'];
    const signature = JSON.stringify([args, agent.role, context, cwd, sandbox, approvalPolicy, model, effort, serviceTier]);
    let session = this.sessions.get(turn.agentId);
    if (session && (session.signature !== signature || session.threadId !== agent.session_id || session.closing)) {
      await this.#shutdown(session);
      session = undefined;
    }
    if (turn.finished) return;
    if (this.isolatedCodexHome) prepareIsolatedCodexHome(this.codexHome, this.isolatedCodexHome, agent.session_id);
    session ??= this.#launch(agent, turn.agentId, args, context, signature);
    clearTimeout(session.idleTimer);
    session.idleTimer = undefined;
    turn.session = session;
    session.activeTurn = turn;
    await session.initialized;
    if (turn.finished) return;

    if (!session.threadId) {
      const resume = agent.session_id;
      const params = { cwd, model, serviceTier, sandbox, approvalPolicy, approvalsReviewer: 'user' };
      const result = await this.#rpc(session, resume ? 'thread/resume' : 'thread/start',
        resume ? { ...params, threadId: resume, excludeTurns: true } : params);
      if (turn.finished) return;
      if (!result?.thread?.id) throw new Error('Codex returned no thread ID');
      session.threadId = result.thread.id;
      turn.threadId = session.threadId;
      if (!resume) turn.onEvent?.({ type: 'session', payload: { sessionId: session.threadId } });
    }

    if (turn.finished) return;
    turn.threadId = session.threadId;
    turn.startTotalUsage = session.lastTotalUsage;
    turn.startSent = true;
    if (turn.compact) {
      await this.#rpc(session, 'thread/compact/start', { threadId: turn.threadId });
      return;
    }
    const result = await this.#rpc(session, 'turn/start', {
      threadId: turn.threadId, input: turnInput(prompt, attachments), cwd, model, effort, serviceTier, approvalPolicy,
      ...(extraConfig(agent).keepDesktopPlugins !== true && { disabledPluginIds: desktopPlugins }),
    });
    if (turn.finished) return;
    if (!result?.turn?.id) throw new Error('Codex returned no turn ID');
    this.#setTurnId(turn, result.turn.id);
  }

  #launch(agent, sessionKey, args, hubContext, signature) {
    const child = spawnPiped(this.command, args, { cwd: agent.cwd, env: hubEnvironment(hubContext, this.env) });
    const session = { sessionKey, child, signature, threadId: null, pendingRpc: new Map(), activeTurn: null, nextId: 0, isReady: false };
    this.sessions.set(sessionKey, session);
    child.on('error', error => { session.spawnError = error; });
    const exited = new Promise(resolve => child.once('close', resolve));
    session.closed = Promise.all([exited, this.#readStdout(session), this.#readStderr(session)]).then(([code]) => {
      clearTimeout(session.idleTimer);
      const error = session.spawnError ?? session.readError ??
        new Error('Codex app-server exited (' + code + ')' + (session.lastStderr ? ': ' + session.lastStderr : ''));
      if (this.sessions.get(sessionKey) === session) this.sessions.delete(sessionKey);
      for (const rpc of session.pendingRpc.values()) rpc.reject(error);
      const turn = session.activeTurn;
      if (turn) this.#finishTurn(turn, turn.stopping
        ? { exitCode: 0, interrupted: true } : { exitCode: 1, failure: error.message });
    });
    session.initialized = this.#rpc(session, 'initialize', {
      clientInfo: { name: 'agent_hub', title: 'Agent Hub', version: '0.2.0' },
      capabilities: { experimentalApi: true },
    }).then(() => {
      this.#write(session, { method: 'initialized' });
      session.isReady = true;
    }).catch(error => {
      void this.#shutdown(session).catch(console.error);
      throw error;
    });
    return session;
  }

  async #readStdout(session) {
    try {
      for await (const { line, value } of readNdjson(session.child.stdout)) {
        session.activeTurn?.logWrite?.(line);
        if (!value) continue;
        if (value.method && value.id != null) this.#handleRequest(session, value);
        else if (value.method) this.#handleNotification(session, value.method, value.params ?? {});
        else if (value.id != null) {
          const rpc = session.pendingRpc.get(value.id);
          if (rpc) {
            if (value.error) rpc.reject(new Error(rpc.method + ': ' + value.error.message));
            else rpc.resolve(value.result);
          }
        }
      }
    } catch (error) {
      session.readError = error;
      void this.#shutdown(session, true).catch(console.error);
    }
  }

  async #readStderr(session) {
    try {
      for await (const line of readLines(session.child.stderr)) {
        if (line.trim()) session.lastStderr = line;
        session.activeTurn?.logWrite?.(JSON.stringify({ stream: 'stderr', line }));
      }
    } catch (error) {
      session.readError = error;
      void this.#shutdown(session, true).catch(console.error);
    }
  }

  #write(session, message) {
    const { stdin } = session.child;
    if (!stdin.writable || session.child.inputError) throw session.child.inputError ?? new Error('Codex stdin is closed');
    stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  }

  #rpc(session, method, params, timeoutMs = this.rpcTimeoutMs) {
    const id = ++session.nextId;
    const pending = Promise.withResolvers();
    const timer = setTimeout(() => {
      pending.reject(Object.assign(new Error(method + ': Codex app-server did not respond'), { code: 'CODEX_RPC_TIMEOUT' }));
    }, timeoutMs);
    session.pendingRpc.set(id, { ...pending, method });
    try { this.#write(session, { id, method, params }); } catch (error) { pending.reject(error); }
    return pending.promise.finally(() => {
      clearTimeout(timer);
      session.pendingRpc.delete(id);
    });
  }

  #buildTurnUsage(turn) {
    const baseUsage = turn.endTotalUsage ? tokenDelta(turn.endTotalUsage, turn.startTotalUsage) : turn.usage;
    if (!baseUsage && turn.contextTokens == null && turn.contextWindow == null) return undefined;
    return {
      ...baseUsage,
      ...(turn.contextTokens != null ? { context_tokens: turn.contextTokens } : {}),
      ...(turn.contextWindow != null ? { context_window: turn.contextWindow } : {}),
    };
  }

  #setTurnId(turn, id) {
    if (!id || turn.id != null) return;
    turn.id = id;
    turn.ready.resolve();
    turn.onEvent?.({ type: 'steer_ready', payload: { turnId: turn.id } });
  }

  #handleNotification(session, method, params) {
    const turn = session.activeTurn;
    if (!turn?.startSent) {
      if (method === 'thread/tokenUsage/updated' && session.threadId && params.threadId === session.threadId &&
          isObject(params.tokenUsage?.total)) session.lastTotalUsage = params.tokenUsage.total;
      return;
    }
    if (params.threadId && params.threadId !== turn.threadId) return;
    const turnId = params.turnId ?? params.turn?.id;
    if (turn.id && turnId && turnId !== turn.id) return;
    const emit = (type, payload) => turn.onEvent?.({ type, payload });
    switch (method) {
      case 'turn/started':
        this.#setTurnId(turn, turnId);
        break;
      case 'item/agentMessage/delta': {
        turn.textByItem.set(params.itemId, (turn.textByItem.get(params.itemId) ?? '') + params.delta);
        emit('text', { text: params.delta, itemId: params.itemId, delta: true });
        break;
      }
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta':
        emit('thought', { text: params.delta, itemId: params.itemId, delta: true });
        break;
      case 'item/started':
      case 'item/completed': {
        const item = params.item;
        const completed = method === 'item/completed';
        if (item?.type === 'agentMessage' && completed && typeof item.text === 'string') {
          if (turn.textByItem.get(item.id) !== item.text) emit('text', { text: item.text, itemId: item.id });
          turn.textByItem.set(item.id, item.text);
        } else if (item?.type === 'agentMessage' && !completed && !turn.textByItem.has(item.id)) {
          turn.textByItem.set(item.id, undefined);
        } else if (toolItems.has(item?.type)) {
          emit(completed ? 'tool_result' : 'tool_call', item.tool ? { ...item, tool_name: item.tool } : item);
        }
        break;
      }
      case 'thread/tokenUsage/updated': {
        const usage = params.tokenUsage;
        if (Number.isFinite(usage?.last?.inputTokens)) turn.contextTokens = usage.last.inputTokens;
        if (Number.isFinite(usage?.modelContextWindow) && usage.modelContextWindow > 0) {
          turn.contextWindow = usage.modelContextWindow;
        }
        if (isObject(usage?.total)) {
          // For a resumed thread with no prior snapshot, the first frame includes this request's usage.
          turn.startTotalUsage ??= usage.last ? tokenDelta(usage.total, usage.last) : {};
          turn.endTotalUsage = usage.total;
        } else if (usage) {
          const counts = { ...(usage.last ?? usage) };
          for (const field of tokenFields) {
            if (Number.isFinite(counts[field])) counts[field] += turn.usage?.[field] ?? 0;
            else if (Number.isFinite(turn.usage?.[field])) counts[field] = turn.usage[field];
          }
          turn.usage = counts;
        }
        const liveUsage = this.#buildTurnUsage(turn);
        if (liveUsage) emit('usage', { usage: liveUsage });
        break;
      }
      case 'turn/completed': {
        const status = params.turn.status;
        if (status === 'completed') {
          let text = [...turn.textByItem.values()].filter(value => value?.trim()).join('\n\n');
          if (!text && turn.compact) text = '✅ Codex 原生上下文压缩已完成（保留当前会话）。';
          this.#finishTurn(turn, { exitCode: 0, final: { text, usage: this.#buildTurnUsage(turn) } });
        } else if (status === 'interrupted') {
          this.#finishTurn(turn, { exitCode: 0, interrupted: true });
        } else {
          this.#finishTurn(turn, { exitCode: 1, failure: params.turn.error?.message ?? 'Codex turn failed' });
        }
        break;
      }
      case 'error':
        emit('error', { message: params.error?.message ?? params.message, fatal: !params.willRetry });
        break;
      case 'serverRequest/resolved':
        this.#cancelRequest(turn, params.requestId, false);
        break;
    }
  }

  #handleRequest(session, { id, method, params = {} }) {
    const kind = interactionKinds.get(method);
    if (!kind) {
      this.#write(session, { id, error: { code: -32601, message: 'Unsupported server request: ' + method } });
      return;
    }
    const turn = session.activeTurn;
    const threadId = params.threadId ?? params.conversationId;
    if (!turn?.onInteraction || !turn.startSent || turn.stopping ||
        (threadId && threadId !== turn.threadId) || (turn.id && params.turnId && params.turnId !== turn.id)) {
      this.#write(session, { id, result: buildInteractionResponse(method, params, null) });
      return;
    }
    const controller = new AbortController();
    turn.interactions.set(id, { controller, method, params });
    void this.#requestResponse(turn, id, { kind, method, params }, controller.signal);
  }

  async #requestResponse(turn, id, info, signal) {
    try {
      const validateResponse = response => buildInteractionResponse(info.method, info.params, response);
      const response = await turn.onInteraction(info, { signal, validateResponse });
      if (signal.aborted) return;
      const result = validateResponse(response);
      this.#write(turn.session, { id, result });
      turn.interactions.delete(id);
    } catch {
      this.#cancelRequest(turn, id);
    }
  }

  #cancelRequest(turn, id, reply = true) {
    const request = turn.interactions.get(id);
    if (!request) return;
    turn.interactions.delete(id);
    if (reply) {
      try {
        const result = buildInteractionResponse(request.method, request.params, null);
        this.#write(turn.session, { id, result });
      } catch { /* The pipe can already be closed or request malformed. */ }
    }
    request.controller.abort();
  }

  #finishTurn(turn, result) {
    if (turn.finished) return;
    turn.finished = true;
    for (const id of turn.interactions.keys()) this.#cancelRequest(turn, id);
    this.#turns.delete(turn.agentId);
    const session = turn.session;
    if (session?.activeTurn === turn) {
      if (turn.endTotalUsage) session.lastTotalUsage = turn.endTotalUsage;
      session.activeTurn = null;
      if (!session.closing && this.sessions.get(turn.agentId) === session) {
        if (turn.ephemeral) void this.#shutdown(session).catch(console.error);
        else this.#scheduleIdleShutdown(session);
      }
    }
    turn.ready.resolve();
    turn.completion.resolve({ sessionId: turn.threadId, ...result });
  }

  #scheduleIdleShutdown(session) {
    clearTimeout(session.idleTimer);
    session.idleTimer = setTimeout(() => { void this.#shutdown(session).catch(console.error); }, this.idleTimeoutMs).unref();
  }

  async #interrupt(turn) {
    if (turn.finished) return;
    turn.stopping = true;
    for (const id of turn.interactions.keys()) this.#cancelRequest(turn, id);
    if (!turn.startSent) {
      this.#finishTurn(turn, { exitCode: 0, interrupted: true });
      if (turn.session) await this.#shutdown(turn.session);
      return;
    }
    const send = async () => {
      await turn.ready.promise;
      if (!turn.finished) {
        void this.#rpc(turn.session, 'turn/interrupt', { threadId: turn.threadId, turnId: turn.id }).catch(() => {});
      }
      await turn.completion.promise;
    };
    if (!await settlesWithin(send(), this.interruptTimeoutMs)) await this.#shutdown(turn.session, true);
  }

  #shutdown(session, force = false) {
    return session.closing ??= (async () => {
      try {
        clearTimeout(session.idleTimer);
        for (const id of session.activeTurn?.interactions.keys() ?? []) this.#cancelRequest(session.activeTurn, id);
        try { session.child.stdin?.end(); } catch { /* pipe already closed */ }
        const needKill = force || !await settlesWithin(session.closed, this.shutdownTimeoutMs);
        if (needKill && session.child.pid) {
          try { await killProcessTree(session.child.pid); } catch (error) {
            console.error('[CodexAppServer] killProcessTree failed:', error.message);
          }
        }
        // On Windows, a detached grandchild can keep inherited stdio handles open after the process exits,
        // preventing child 'close' / EOF from firing. Bound shutdown wait so the agent is never permanently wedged.
        if (!await settlesWithin(session.closed, Math.max(this.shutdownTimeoutMs * 2, 2000))) {
          try { session.child.stdout?.destroy(); } catch { /* ignore */ }
          try { session.child.stderr?.destroy(); } catch { /* ignore */ }
          try { session.child.stdin?.destroy(); } catch { /* ignore */ }
          try { session.child.unref?.(); } catch { /* ignore */ }
          const timeoutErr = new Error('Codex app-server shutdown timed out (orphaned stdio handle)');
          for (const rpc of session.pendingRpc.values()) rpc.reject(timeoutErr);
          const turn = session.activeTurn;
          if (turn) {
            this.#finishTurn(turn, turn.stopping
              ? { exitCode: 0, interrupted: true } : { exitCode: 1, failure: timeoutErr.message });
          }
        }
      } finally {
        if (this.sessions.get(session.sessionKey) === session) this.sessions.delete(session.sessionKey);
      }
    })();
  }

  evictSession(agentId) {
    const session = this.sessions.get(agentId);
    if (session && !session.activeTurn) return this.#shutdown(session);
  }

  async readRateLimits({ timeoutMs = 3000 } = {}) {
    if (this.#closing) return null;
    const deadline = Date.now() + Math.max(200, timeoutMs);
    const candidates = [...this.sessions.values()]
      .filter(s => !s.closing && s.initialized)
      .sort((a, b) => Number(b.isReady) - Number(a.isReady));
    for (const session of candidates) {
      const remaining = deadline - Date.now();
      if (remaining <= 100) break;
      try {
        if (!session.isReady) {
          const ok = await settlesWithin(session.initialized, remaining);
          if (!ok || !session.isReady || session.closing) continue;
        }
        const rpcLeft = deadline - Date.now();
        if (rpcLeft <= 100) break;
        return await this.#rpc(session, 'account/rateLimits/read', {}, rpcLeft);
      } catch {
        // Fall through to next live session or caller fallback.
      }
    }
    return null;
  }

  async close() {
    this.#closing = true;
    await Promise.all([
      ...Array.from(this.#turns.values(), turn => this.#interrupt(turn)),
      ...Array.from(this.sessions.values()).filter(session => !session.activeTurn).map(session => this.#shutdown(session)),
    ]);
    // An interrupted turn may have kept its connection open.
    await Promise.all(Array.from(this.sessions.values(), session => this.#shutdown(session)));
  }
}
