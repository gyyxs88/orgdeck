import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hubEnvironment, hubMcpArgsFor, killProcessTree, readLines, readNdjson, settlesWithin, spawnPiped } from './process-utils.mjs';

export const agyHooksDir = fileURLToPath(new URL('./agy-hooks', import.meta.url));

export function loadAddDirMcpServers(agent) {
  const extra = JSON.parse(agent.extra_config_json ?? '{}') ?? {};
  const servers = [];
  const seen = new Set(['agent_hub']);
  for (const dir of extra.addDirs ?? []) {
    let raw;
    try { raw = readFileSync(join(dir, '.agents', 'mcp_config.json'), 'utf8'); } catch { continue; }
    let parsed;
    try { parsed = JSON.parse(raw); } catch { continue; }
    for (const [name, cfg] of Object.entries(parsed?.mcpServers ?? {})) {
      if (!name || seen.has(name) || !cfg || typeof cfg !== 'object' || cfg.disabled === true) continue;
      if (typeof cfg.command === 'string' && cfg.command.trim()) {
        seen.add(name);
        servers.push({
          name,
          command: cfg.command,
          args: Array.isArray(cfg.args) ? cfg.args.map(String) : [],
          env: Object.entries(cfg.env ?? {}).map(([k, v]) => ({ name: k, value: String(v) })),
        });
      } else if (typeof (cfg.url ?? cfg.serverUrl) === 'string' && (cfg.url ?? cfg.serverUrl).trim()) {
        seen.add(name);
        servers.push({
          type: 'http',
          name,
          url: cfg.url ?? cfg.serverUrl,
          headers: Object.entries(cfg.headers ?? {}).map(([k, v]) => ({ name: k, value: String(v) })),
        });
      }
    }
  }
  return servers;
}

const modes = { readonly: 'plan', workspace: 'accept-edits', auto: 'auto', full: 'auto' };
const bundledEffort = /-(low|medium|high|xhigh|max)$/i;
const imageTypes = new Map([
  ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'], ['.gif', 'image/gif'],
]);
const permissionMethod = 'session/request_permission';
const initializeParams = {
  protocolVersion: 1,
  clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
  clientInfo: { name: 'agent_hub', version: '0.2.0' },
};

export function buildAcpArgs(agent) {
  const args = ['acp'];
  const mode = agent.permission_mode;
  if (mode === 'readonly' || mode === 'workspace') args.push('--sandbox');
  if (mode === 'full') args.push('--dangerously-skip-permissions');
  const extra = JSON.parse(agent.extra_config_json ?? '{}') ?? {};
  const addDirs = [...(extra.addDirs ?? [])];
  if (extra.allowNativeSchedule !== true && !addDirs.includes(agyHooksDir)) addDirs.push(agyHooksDir);
  for (const dir of addDirs) args.push('--add-dir', dir);
  if (extra.agent) args.push('--agent', extra.agent);
  return args;
}

export function buildAcpPermissionResponse(params, response) {
  if (response == null || response.cancelled === true) return { outcome: { outcome: 'cancelled' } };
  const { optionId } = response;
  if (typeof optionId !== 'string' || (params.options?.length && !params.options.some(option => option.optionId === optionId))) {
    throw new TypeError('optionId');
  }
  return { outcome: { outcome: 'selected', optionId } };
}

async function promptContent(text, paths) {
  const images = await Promise.all(paths.map(async path => {
    const mimeType = imageTypes.get(extname(path).toLowerCase());
    if (!mimeType) throw new Error('Unsupported ACP image extension: ' + extname(path));
    return { type: 'image', data: await readFile(path, 'base64'), mimeType };
  }));
  return [{ type: 'text', text }, ...images];
}

function hubApproval(params) {
  const { name, rawInput } = params.toolCall ?? {};
  // Agy's ask_permission step exposes the permission action and server/tool target.
  if (name !== 'ask_permission' && name !== 'default_api:ask_permission') return;
  if (rawInput?.action !== 'mcp' || typeof rawInput.target !== 'string' ||
      !/^agent_hub\/[a-zA-Z0-9_]+$/.test(rawInput.target)) return;
  // Once is sufficient for each hub call and does not persist an approval in CLI settings.
  return params.options?.find(option => option.kind === 'allow_once');
}

export class AgyAcpAdapter {
  interactive = true;
  sessions = new Map();
  #turns = new Map();
  #turnSeq = 0;
  #closing = false;

  constructor({ command = 'agy', env = process.env, idleTimeoutMs = 10 * 60 * 1000,
    rpcTimeoutMs = 30000, sessionTimeoutMs = Math.max(rpcTimeoutMs * 3, rpcTimeoutMs),
    interruptTimeoutMs = 5000, shutdownTimeoutMs = 1000 } = {}) {
    Object.assign(this, { command, env, idleTimeoutMs, rpcTimeoutMs, sessionTimeoutMs, interruptTimeoutMs, shutdownTimeoutMs });
  }

  setIdleTimeoutMs(ms) {
    this.idleTimeoutMs = ms;
    for (const session of this.sessions.values()) {
      if (!session.turn && session.idleTimer && !session.closing) this.#scheduleIdleShutdown(session);
    }
  }

  runTurn(agent, prompt, { attachments = [], hubContext, onEvent, onInteraction, logWrite, sessionKey, compact = false } = {}) {
    if (this.#closing) throw new Error('Agy ACP adapter is closing');
    const key = sessionKey ?? agent.id;
    if (this.#turns.has(key)) throw new Error('Agy agent already has an active turn');
    const turn = {
      key, ephemeral: Boolean(sessionKey), compact: Boolean(compact),
      seq: ++this.#turnSeq, onEvent, onInteraction, logWrite, text: '',
      permissions: new Set(), permissionController: new AbortController(),
    };
    this.#turns.set(key, turn);
    turn.done = this.#run(agent, prompt, attachments, hubContext, turn)
      .finally(() => this.#finish(key, turn));
    return {
      done: turn.done,
      get child() { return turn.session?.child; },
      canSteer: () => false,
      interrupt: () => turn.interrupting ??= this.#interrupt(turn),
    };
  }

  async #run(agent, text, attachments, hubContext, turn) {
    try {
      const context = hubContext ?? undefined;
      const args = buildAcpArgs(agent);
      const { cwd } = agent;
      const hubEnv = hubEnvironment(context, {});
      const extraMcpServers = loadAddDirMcpServers(agent);
      const signature = JSON.stringify([args, agent.role, cwd, hubEnv, extraMcpServers]);
      let session = this.sessions.get(turn.key);
      if (session && (session.closing || session.signature !== signature || session.id !== (agent.session_id ?? null) ||
          (session.model != null && agent.model === null) || (session.effort != null && agent.effort === null))) {
        await this.#shutdown(session);
        session = undefined;
      }
      if (turn.stopping) return this.#interrupted(turn);

      session ??= this.#launch(agent, turn.key, args, signature, Boolean(context));
      clearTimeout(session.idleTimer);
      session.idleTimer = undefined;
      turn.session = session;
      session.turn = turn;
      if (!session.id) {
        const { protocolVersion, agentCapabilities } = await this.#rpc(session, 'initialize', initializeParams);
        if (protocolVersion !== 1) throw new Error('Unsupported Agy ACP protocol version: ' + protocolVersion);
        if (turn.stopping) return this.#interrupted(turn);
        const mcpServers = [
          ...(context ? [{
            name: 'agent_hub', command: process.execPath, args: hubMcpArgsFor(agent, context),
            env: Object.entries(hubEnv).map(([name, value]) => ({ name, value })),
          }] : []),
          ...extraMcpServers,
        ];
        const sessionId = agent.session_id;
        const params = { cwd, mcpServers, ...(sessionId && { sessionId }) };
        const capabilities = agentCapabilities?.sessionCapabilities;
        const restoreMethod = capabilities?.resume == null && agentCapabilities?.loadSession ? 'session/load' : 'session/resume';
        const method = sessionId ? restoreMethod : 'session/new';
        const result = await this.#rpc(session, method, params, this.sessionTimeoutMs);
        const id = result?.sessionId ?? sessionId;
        if (typeof id !== 'string' || !id) throw new Error(method + ': Agy returned no session ID');
        if (sessionId && id !== sessionId) throw new Error(method + ': Agy returned a different session ID');
        session.id = id;
        const offeredModes = result?.modes?.availableModes?.map(item => item?.id).filter(Boolean)
          ?? result?.configOptions?.find(opt => opt?.id === 'mode')?.options?.map(opt => opt?.value).filter(Boolean)
          ?? null;
        session.availableModes = offeredModes?.length ? offeredModes : null;
        if (!sessionId) turn.onEvent?.({ type: 'session', payload: { sessionId: id } });
      }

      if (turn.stopping) return this.#interrupted(turn);
      await this.#configure(turn, agent);
      if (turn.stopping) return this.#interrupted(turn);
      const prompt = await promptContent(text, attachments);
      if (turn.stopping) return this.#interrupted(turn);
      turn.promptSent = true;
      const result = await this.#rpc(session, 'session/prompt', { sessionId: session.id, prompt }, 0);
      if (turn.stopping || result.stopReason === 'cancelled') return this.#interrupted(turn);
      const baseUsage = result.usage ?? turn.usage;
      const usage = baseUsage || turn.contextUsage ? { ...baseUsage, ...turn.contextUsage } : undefined;
      const finalText = turn.text.trim() ? turn.text : (turn.compact ? '✅ Agy 原生上下文压缩已完成（保留当前会话）。' : turn.text);
      return { exitCode: 0, final: { text: finalText, usage }, sessionId: session.id };
    } catch (error) {
      const session = turn.session;
      if (session && (!session.id || error.code === 'AGY_ACP_TIMEOUT')) {
        void this.#shutdown(session).catch(console.error);
      }
      if (turn.stopping) return this.#interrupted(turn);
      return { exitCode: 1, failure: error.message, sessionId: session?.id ?? undefined };
    }
  }

  async #configure(turn, { model, effort, permission_mode: permissionMode }) {
    const session = turn.session;
    const sessionId = session.id;
    if (model && model !== session.model) {
      await this.#rpc(session, 'session/set_model', { sessionId, modelId: model });
      session.model = model;
      session.effort = undefined;
    }
    if (turn.stopping) return;
    if (effort && !bundledEffort.test(model?.trim() ?? '') && effort !== session.effort) {
      await this.#rpc(session, 'session/set_config_option', { sessionId, configId: 'thought_level', value: effort });
      session.effort = effort;
    }
    if (turn.stopping) return;
    let mode = modes[permissionMode];
    if (mode === 'auto' && session.availableModes && !session.availableModes.includes('auto')) {
      mode = session.availableModes.includes('accept-edits') ? 'accept-edits' : null;
    }
    if (mode && mode !== session.mode) {
      try {
        await this.#rpc(session, 'session/set_config_option', { sessionId, configId: 'mode', value: mode });
        session.mode = mode;
      } catch (error) {
        if (mode === 'auto' && /auto mode is not available/i.test(error.message ?? '')) {
          const fallback = !session.availableModes || session.availableModes.includes('accept-edits') ? 'accept-edits' : null;
          if (fallback && fallback !== session.mode) {
            await this.#rpc(session, 'session/set_config_option', { sessionId, configId: 'mode', value: fallback });
            session.mode = fallback;
          }
        } else {
          throw error;
        }
      }
    }
  }

  #launch(agent, sessionKey, args, signature, hasHub) {
    const child = spawnPiped(this.command, args, { cwd: agent.cwd, env: this.env });
    const session = { sessionKey, child, signature, hasHub, id: null, nextId: 0, pending: new Map() };
    this.sessions.set(sessionKey, session);
    const exited = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
    child.on('error', error => { session.error = error; });
    const read = promise => promise.catch(error => {
      session.error = error;
      void this.#shutdown(session, true).catch(console.error);
    });
    session.closed = Promise.all([exited, read(this.#readStdout(session)), read(this.#readStderr(session))]).then(([{ code, signal }]) => {
      clearTimeout(session.idleTimer);
      if (this.sessions.get(sessionKey) === session) this.sessions.delete(sessionKey);
      const error = session.error ?? new Error('Agy ACP exited (' + (signal ?? code) + ')' +
        (session.lastStderr ? ': ' + session.lastStderr : ''));
      for (const request of session.pending.values()) request.reject(error);
    });
    return session;
  }

  async #readStdout(session) {
    for await (const { line, value } of readNdjson(session.child.stdout)) {
      session.turn?.logWrite?.(line);
      if (!value) continue;
      const { method, id, result, error, params } = value;
      if (method && id != null) this.#handleRequest(session, id, method, params ?? {});
      else if (method === 'session/update') this.#handleUpdate(session, params);
      else if (!method && id != null) {
        const request = session.pending.get(id);
        if (!request) continue;
        if (error) request.reject(new Error(request.label + ': ' + error.message));
        else request.resolve(result);
      }
    }
  }

  async #readStderr(session) {
    for await (const line of readLines(session.child.stderr)) {
      if (line.trim()) session.lastStderr = line;
      session.turn?.logWrite?.(JSON.stringify({ stream: 'stderr', line }));
    }
  }

  #write(session, message) {
    const { stdin, inputError } = session.child;
    if (!stdin.writable || inputError) throw inputError ?? new Error('Agy ACP stdin is closed');
    stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  }

  #rpc(session, method, params, timeoutMs = this.rpcTimeoutMs) {
    const id = ++session.nextId;
    const request = Promise.withResolvers();
    request.label = method + (params.configId ? ' (' + params.configId + '=' + params.value + ')' : '');
    const timer = timeoutMs > 0 ? setTimeout(() => {
      request.reject(Object.assign(new Error(request.label + ': Agy ACP did not respond'), { code: 'AGY_ACP_TIMEOUT' }));
    }, timeoutMs) : undefined;
    session.pending.set(id, request);
    try { this.#write(session, { id, method, params }); } catch (error) { request.reject(error); }
    return request.promise.finally(() => {
      clearTimeout(timer);
      session.pending.delete(id);
    });
  }

  #handleUpdate(session, params) {
    const turn = session.turn;
    const update = params?.update;
    if (!turn?.promptSent || params.sessionId !== session.id || !update) return;
    const { sessionUpdate, content, title, kind, toolCallId, status } = update;
    switch (sessionUpdate) {
      case 'agent_message_chunk':
      case 'agent_thought_chunk': {
        if (content?.type !== 'text') break;
        const isText = sessionUpdate === 'agent_message_chunk';
        if (isText) turn.text += content.text;
        const itemId = (isText ? 'acp-msg-' : 'acp-thought-') + turn.seq;
        turn.onEvent?.({ type: isText ? 'text' : 'thought', payload: { text: content.text, itemId, delta: true } });
        break;
      }
      case 'tool_call':
        turn.onEvent?.({ type: 'tool_call', payload: { ...update, tool_name: title || kind || toolCallId } });
        break;
      case 'tool_call_update':
        if (status === 'completed' || status === 'failed') turn.onEvent?.({ type: 'tool_result', payload: update });
        break;
      case 'usage_update':
        if (typeof update.used === 'number' || typeof update.size === 'number') {
          turn.contextUsage = {
            ...turn.contextUsage,
            ...(typeof update.used === 'number' ? { context_tokens: update.used } : {}),
            ...(typeof update.size === 'number' && update.size > 0 ? { context_window: update.size } : {}),
          };
        }
        if (update.usage) turn.usage = update.usage;
        else if (update.inputTokens != null || update.input_tokens != null) turn.usage = update;
        if (turn.usage || turn.contextUsage) {
          turn.onEvent?.({ type: 'usage', payload: { usage: { ...turn.usage, ...turn.contextUsage } } });
        }
        break;
    }
  }

  #handleRequest(session, id, method, params) {
    if (method !== permissionMethod) {
      this.#write(session, { id, error: { code: -32601, message: 'Unsupported ACP request: ' + method } });
      return;
    }
    const validateResponse = response => buildAcpPermissionResponse(params, response);
    const turn = session.turn;
    if (!turn?.promptSent || turn.stopping || params.sessionId !== session.id) {
      this.#write(session, { id, result: validateResponse(null) });
      return;
    }
    const internal = session.hasHub && hubApproval(params);
    if (internal || !turn.onInteraction) {
      this.#write(session, { id, result: validateResponse(internal || null) });
      return;
    }
    turn.permissions.add(id);
    void this.#answerPermission(turn, id, { kind: 'acp_permission', method, params }, validateResponse);
  }

  async #answerPermission(turn, id, info, validateResponse) {
    const signal = turn.permissionController.signal;
    let result;
    try {
      result = validateResponse(await turn.onInteraction(info, { signal, validateResponse }));
    } catch {
      result = validateResponse(null);
    }
    if (!turn.permissions.delete(id)) return;
    try {
      this.#write(turn.session, { id, result });
    } catch (error) {
      turn.session.error = error;
      void this.#shutdown(turn.session, true).catch(console.error);
    }
  }

  #cancelPermissions(turn) {
    turn.permissionController.abort();
    for (const id of turn.permissions) {
      try {
        this.#write(turn.session, { id, result: buildAcpPermissionResponse({}, null) });
      } catch { /* The pipe can close while permissions are being cancelled. */ }
    }
    turn.permissions.clear();
  }

  #interrupted(turn) {
    return { exitCode: 0, interrupted: true, sessionId: turn.session?.id ?? undefined };
  }

  async #interrupt(turn) {
    turn.stopping = true;
    const session = turn.session;
    if (session?.turn === turn && turn.promptSent) {
      try {
        this.#write(session, { method: 'session/cancel', params: { sessionId: session.id } });
        this.#cancelPermissions(turn);
      } catch {
        await this.#shutdown(session, true);
      }
      if (!await settlesWithin(turn.done, this.interruptTimeoutMs)) await this.#shutdown(session, true);
    } else if (session?.turn === turn) {
      await this.#shutdown(session);
    }
    await turn.done;
  }

  #finish(sessionKey, turn) {
    try {
      this.#cancelPermissions(turn);
    } finally {
      this.#turns.delete(sessionKey);
      const session = turn.session;
      if (session) {
        session.turn = undefined;
        if (!session.closing && this.sessions.get(sessionKey) === session) {
          if (turn.ephemeral) void this.#shutdown(session).catch(console.error);
          else this.#scheduleIdleShutdown(session);
        }
      }
    }
  }

  #scheduleIdleShutdown(session) {
    clearTimeout(session.idleTimer);
    session.idleTimer = setTimeout(() => {
      void this.#shutdown(session).catch(console.error);
    }, this.idleTimeoutMs).unref();
  }

  #shutdown(session, force = false) {
    return session.closing ??= (async () => {
      try {
        clearTimeout(session.idleTimer);
        if (!force) {
          try { session.child.stdin?.end(); } catch { /* pipe already closed */ }
        }
        if ((force || !await settlesWithin(session.closed, this.shutdownTimeoutMs)) && session.child.pid) {
          try { await killProcessTree(session.child.pid); } catch (error) {
            console.error('[AgyAcp] killProcessTree failed:', error.message);
          }
        }
        if (!await settlesWithin(session.closed, Math.max(this.shutdownTimeoutMs * 2, 2000))) {
          try { session.child.stdout?.destroy(); } catch { /* ignore */ }
          try { session.child.stderr?.destroy(); } catch { /* ignore */ }
          try { session.child.stdin?.destroy(); } catch { /* ignore */ }
          try { session.child.unref?.(); } catch { /* ignore */ }
          const timeoutErr = new Error('Agy ACP shutdown timed out (orphaned stdio handle)');
          for (const request of session.pending.values()) request.reject(timeoutErr);
        }
      } finally {
        if (this.sessions.get(session.sessionKey) === session) this.sessions.delete(session.sessionKey);
      }
    })();
  }

  evictSession(agentId) {
    const session = this.sessions.get(agentId);
    if (session && !session.turn) return this.#shutdown(session);
  }

  async close() {
    this.#closing = true;
    await Promise.all([...this.#turns.values()].map(turn => turn.interrupting ??= this.#interrupt(turn)));
    await Promise.all([...this.sessions.values()].map(session => this.#shutdown(session)));
  }
}
