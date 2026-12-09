import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildClaudeUserMessage, claudePermissions, createClaudeEventParser } from './claude.mjs';
import { hubEnvironment, hubMcpArgsFor, killProcessTree, readLines, readNdjson, settlesWithin, spawnPiped } from './process-utils.mjs';

const claudeDecisions = ['accept', 'acceptForSession', 'decline', 'cancel'];

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function buildClaudeInteractiveArgs(agent, { mcpConfig } = {}) {
  const args = [
    '--print',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    '--permission-prompt-tool', 'stdio',
    ...claudePermissions[agent.permission_mode ?? 'workspace'],
  ];
  if (agent.session_id) args.push('--resume', agent.session_id);
  if (agent.model) args.push('--model', agent.model);
  if (agent.effort) args.push('--effort', agent.effort);
  if (mcpConfig) args.push('--mcp-config', mcpConfig, '--allowedTools', 'mcp__agent_hub__*');
  return args;
}

export function buildClaudePermissionResponse(request, response) {
  const cancelled = response == null || response?.cancelled === true;
  if (!cancelled && !isObject(response)) throw new TypeError('response');
  const decision = cancelled ? 'cancel' : response.decision;
  if (!claudeDecisions.includes(decision)) throw new TypeError('decision');
  if (decision === 'accept' || decision === 'acceptForSession') {
    const baseInput = isObject(request?.input) ? request.input : {};
    const updatedInput = isObject(response?.answers) ? { ...baseInput, answers: response.answers } : baseInput;
    const suggestions = Array.isArray(request?.permission_suggestions) ? request.permission_suggestions : [];
    const allowPersist = decision === 'acceptForSession' && suggestions.length > 0 && !request?.suppress_always_allow_rule;
    return {
      behavior: 'allow',
      updatedInput,
      ...(allowPersist ? { updatedPermissions: suggestions } : {}),
    };
  }
  const message = typeof response?.message === 'string' && response.message.trim()
    ? response.message.trim()
    : (decision === 'cancel' ? '用户取消操作' : '用户拒绝了该操作');
  return {
    behavior: 'deny',
    message,
    ...(decision === 'cancel' ? { interrupt: true } : {}),
  };
}

function isHubTool(request) {
  return typeof request?.tool_name === 'string' && request.tool_name.startsWith('mcp__agent_hub__');
}

function sessionConfigKey(agent, hasHub) {
  return JSON.stringify([
    agent.cwd, agent.model ?? null, agent.effort ?? null,
    agent.permission_mode ?? 'workspace', hasHub ? agent.role ?? 'worker' : null,
  ]);
}

export class ClaudeInteractiveAdapter {
  interactive = true;
  sessions = new Map();
  #turns = new Map();
  #closing = false;

  constructor({
    command = 'claude', env = process.env, idleTimeoutMs = 10 * 60 * 1000,
    initTimeoutMs = 30_000, interruptTimeoutMs = 5000, shutdownTimeoutMs = 1000,
  } = {}) {
    Object.assign(this, { command, env, idleTimeoutMs, initTimeoutMs, interruptTimeoutMs, shutdownTimeoutMs });
  }

  setIdleTimeoutMs(ms) {
    this.idleTimeoutMs = ms;
    for (const session of this.sessions.values()) {
      if (!session.turn && session.idleTimer && !session.closing) this.#scheduleIdleShutdown(session);
    }
  }

  runTurn(agent, prompt, { attachments = [], hubContext, onEvent, onInteraction, logWrite, sessionKey } = {}) {
    if (this.#closing) throw new Error('Claude interactive adapter is closing');
    const key = sessionKey ?? agent.id;
    if (this.#turns.has(key)) throw new Error('Claude agent already has an active turn');
    const turn = {
      agent, prompt, attachments, hubContext, onEvent, onInteraction, logWrite,
      ephemeral: key !== agent.id,
      stopping: false, promptSent: false,
      permissions: new Set(),
      permissionController: new AbortController(),
      parse: createClaudeEventParser(),
      resultPromise: Promise.withResolvers(),
      final: undefined, failure: undefined, sessionId: agent.session_id ?? undefined,
    };
    this.#turns.set(key, turn);
    turn.done = this.#execute(key, turn).finally(() => this.#finish(key, turn));
    return {
      done: turn.done,
      canSteer: () => Boolean(!turn.stopping && turn.promptSent && turn.session && !turn.session.closing && turn.session.turn === turn),
      steer: (text, steerAttachments = []) => this.#steer(turn, text, steerAttachments),
      interrupt: () => turn.interrupting ??= this.#interrupt(turn),
    };
  }

  async #steer(turn, text, attachments = []) {
    if (turn.stopping || !turn.promptSent || !turn.session || turn.session.closing || turn.session.turn !== turn) {
      throw new Error('Claude 当前轮次不可插话');
    }
    const payload = buildClaudeUserMessage(text, attachments, turn.session.id ?? turn.sessionId ?? '');
    this.#write(turn.session, payload);
  }

  async #execute(sessionKey, turn) {
    try {
      const session = await this.#ensureSession(sessionKey, turn);
      if (turn.stopping) return this.#interrupted(turn);
      session.turn = turn;
      turn.session = session;
      const message = buildClaudeUserMessage(turn.prompt, turn.attachments, session.id ?? turn.sessionId ?? '');
      this.#write(session, message);
      turn.promptSent = true;
      turn.onEvent?.({ type: 'steer_ready', payload: {} });

      await Promise.race([turn.resultPromise.promise, session.closed]);
      if (turn.stopping) return this.#interrupted(turn);
      if (turn.failure) return { exitCode: 1, failure: turn.failure, sessionId: turn.sessionId ?? session.id };
      if (turn.final) return { exitCode: 0, final: turn.final, sessionId: turn.sessionId ?? session.id };
      const reason = session.error?.message || session.lastStderr || 'Claude interactive session exited before result';
      return { exitCode: session.exitCode ?? 1, failure: reason, sessionId: turn.sessionId ?? session.id };
    } catch (error) {
      if (turn.stopping) return this.#interrupted(turn);
      if (turn.session) void this.#shutdown(turn.session, true).catch(console.error);
      return { exitCode: 1, failure: error.message, sessionId: turn.sessionId ?? turn.session?.id };
    }
  }

  async #ensureSession(sessionKey, turn) {
    const existing = this.sessions.get(sessionKey);
    const desiredKey = sessionConfigKey(turn.agent, Boolean(turn.hubContext));
    const desiredSessionId = turn.agent.session_id ?? null;
    if (existing && !existing.closing) {
      const sameConfig = existing.configKey === desiredKey;
      const sameSession = desiredSessionId === null ? existing.id === null : existing.id === desiredSessionId;
      if (sameConfig && sameSession) {
        clearTimeout(existing.idleTimer);
        existing.idleTimer = undefined;
        return existing;
      }
      await this.#shutdown(existing);
    }
    if (turn.stopping) throw new Error('Claude startup cancelled');

    let mcpDir = null;
    let mcpConfig = null;
    const cleanupMcp = () => {
      if (!mcpDir) return;
      const dir = mcpDir;
      mcpDir = null;
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch (error) { console.error(error.message); }
    };
    try {
      if (turn.hubContext) {
        mcpDir = mkdtempSync(join(tmpdir(), 'agent-hub-claude-mcp-'));
        mcpConfig = join(mcpDir, 'mcp.json');
        writeFileSync(mcpConfig, JSON.stringify({
          mcpServers: { agent_hub: { command: process.execPath, args: hubMcpArgsFor(turn.agent, turn.hubContext) } },
        }));
      }
      const env = hubEnvironment(turn.hubContext, { ...this.env, DISABLE_AUTOUPDATER: '1' });
      const args = buildClaudeInteractiveArgs(turn.agent, { mcpConfig });
      const child = spawnPiped(this.command, args, { cwd: turn.agent.cwd, env });
      const session = {
        sessionKey, child, id: desiredSessionId, configKey: desiredKey,
        hasHub: Boolean(turn.hubContext), pendingControls: new Map(),
        turn, cleanupMcp, exitCode: null, lastStderr: null, error: null,
      };
      this.sessions.set(sessionKey, session);

      const exited = new Promise(resolve => child.once('close', (code, signal) => {
        session.exitCode = code;
        resolve({ code, signal });
      }));
      child.on('error', error => {
        session.error = error;
        void this.#shutdown(session, true).catch(console.error);
      });
      const read = promise => promise.catch(error => {
        session.error = error;
        void this.#shutdown(session, true).catch(console.error);
      });
      session.closed = Promise.all([exited, read(this.#readStdout(session)), read(this.#readStderr(session))]).then(([{ code, signal }]) => {
        clearTimeout(session.idleTimer);
        cleanupMcp();
        if (this.sessions.get(sessionKey) === session) this.sessions.delete(sessionKey);
        const error = session.error ?? new Error('Claude interactive exited (' + (signal ?? code) + ')' +
          (session.lastStderr ? ': ' + session.lastStderr : ''));
        for (const pending of session.pendingControls.values()) pending.reject(error);
        session.pendingControls.clear();
        session.turn?.resultPromise.resolve();
      });

      await this.#controlRequest(session, { subtype: 'initialize' }, this.initTimeoutMs);
      return session;
    } catch (error) {
      cleanupMcp();
      throw error;
    }
  }

  async #readStdout(session) {
    for await (const { line, value } of readNdjson(session.child.stdout)) {
      session.turn?.logWrite?.(line);
      if (!value || typeof value !== 'object') continue;
      if (value.type === 'control_response') {
        const res = value.response ?? {};
        const pending = session.pendingControls.get(res.request_id);
        if (!pending) continue;
        if (res.subtype === 'error') pending.reject(new Error(res.error || 'Claude control request failed'));
        else pending.resolve(res.response);
        continue;
      }
      if (value.type === 'control_request') {
        this.#handleControlRequest(session, value);
        continue;
      }
      const turn = session.turn;
      if (!turn) continue;
      if (value.session_id && !session.id) session.id = value.session_id;
      for (const item of turn.parse(value)) {
        if (item.type === 'session') {
          session.id = item.payload.sessionId;
          turn.sessionId = item.payload.sessionId;
        }
        if (item.type === 'error' && item.payload?.fatal) {
          turn.failure = item.payload.message || 'Claude turn failed';
          turn.resultPromise.resolve();
          continue;
        }
        if (item.type === 'final') {
          turn.final = item.payload;
          turn.resultPromise.resolve();
          continue;
        }
        turn.onEvent?.(item);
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
    if (!stdin.writable || inputError) throw inputError ?? new Error('Claude stdin is closed');
    stdin.write(JSON.stringify(message) + '\n');
  }

  #controlRequest(session, request, timeoutMs = this.initTimeoutMs) {
    const request_id = randomUUID();
    const deferred = Promise.withResolvers();
    const timer = timeoutMs > 0 ? setTimeout(() => {
      deferred.reject(new Error(`Claude control_request (${request.subtype}) timed out`));
    }, timeoutMs) : undefined;
    session.pendingControls.set(request_id, deferred);
    try {
      this.#write(session, { type: 'control_request', request_id, request });
    } catch (error) {
      deferred.reject(error);
    }
    return deferred.promise.finally(() => {
      clearTimeout(timer);
      session.pendingControls.delete(request_id);
    });
  }

  #sendControlResponse(session, requestId, response) {
    this.#write(session, {
      type: 'control_response',
      response: { subtype: 'success', request_id: requestId, response },
    });
  }

  #handleControlRequest(session, msg) {
    const requestId = msg.request_id;
    const request = msg.request ?? {};
    if (request.subtype !== 'can_use_tool') {
      try {
        this.#write(session, {
          type: 'control_response',
          response: { subtype: 'error', request_id: requestId, error: 'Unsupported control_request: ' + request.subtype },
        });
      } catch { /* ignore */ }
      return;
    }
    const turn = session.turn;
    const validateResponse = response => buildClaudePermissionResponse(request, response);
    if (!turn || turn.stopping) {
      try { this.#sendControlResponse(session, requestId, validateResponse(null)); } catch { /* ignore */ }
      return;
    }
    if ((session.hasHub && isHubTool(request)) || !turn.onInteraction) {
      const auto = session.hasHub && isHubTool(request) ? { decision: 'accept' } : null;
      try { this.#sendControlResponse(session, requestId, validateResponse(auto)); } catch { /* ignore */ }
      return;
    }
    const params = {
      tool_name: request.tool_name,
      display_name: request.display_name ?? request.tool_name,
      description: request.description ?? null,
      input: request.input ?? {},
      decision_reason: request.decision_reason ?? null,
      blocked_path: request.blocked_path ?? null,
      permission_suggestions: Array.isArray(request.permission_suggestions) ? request.permission_suggestions : [],
      suppress_always_allow_rule: Boolean(request.suppress_always_allow_rule),
      tool_use_id: request.tool_use_id ?? null,
    };
    turn.permissions.add(requestId);
    void this.#answerPermission(turn, requestId, { kind: 'claude_permission', method: 'control_request/can_use_tool', params }, validateResponse);
  }

  async #answerPermission(turn, requestId, info, validateResponse) {
    const signal = turn.permissionController.signal;
    let wireResponse;
    try {
      wireResponse = validateResponse(await turn.onInteraction(info, { signal, validateResponse }));
    } catch {
      wireResponse = validateResponse(null);
    }
    if (!turn.permissions.delete(requestId)) return;
    try {
      this.#sendControlResponse(turn.session, requestId, wireResponse);
    } catch (error) {
      turn.session.error = error;
      void this.#shutdown(turn.session, true).catch(console.error);
    }
  }

  #cancelPermissions(turn) {
    turn.permissionController.abort();
    for (const requestId of turn.permissions) {
      try {
        this.#sendControlResponse(turn.session, requestId, buildClaudePermissionResponse({}, null));
      } catch { /* pipe may already be closed */ }
    }
    turn.permissions.clear();
  }

  #interrupted(turn) {
    return { exitCode: 0, interrupted: true, sessionId: turn.sessionId ?? turn.session?.id ?? undefined };
  }

  async #interrupt(turn) {
    turn.stopping = true;
    const session = turn.session;
    if (session?.turn === turn && turn.promptSent) {
      try {
        this.#cancelPermissions(turn);
        void this.#controlRequest(session, { subtype: 'interrupt' }, Math.min(this.interruptTimeoutMs, 3000)).catch(() => {});
      } catch {
        await this.#shutdown(session, true);
      }
      if (!await settlesWithin(turn.done, this.interruptTimeoutMs)) await this.#shutdown(session, true);
    } else if (session?.turn === turn) {
      await this.#shutdown(session, true);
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
            console.error('[ClaudeInteractive] killProcessTree failed:', error.message);
          }
        }
        if (!await settlesWithin(session.closed, Math.max(this.shutdownTimeoutMs * 2, 2000))) {
          try { session.child.stdout?.destroy(); } catch { /* ignore */ }
          try { session.child.stderr?.destroy(); } catch { /* ignore */ }
          try { session.child.stdin?.destroy(); } catch { /* ignore */ }
          try { session.child.unref?.(); } catch { /* ignore */ }
          const timeoutErr = new Error('Claude interactive shutdown timed out (orphaned stdio handle)');
          for (const pending of session.pendingControls.values()) pending.reject(timeoutErr);
          session.turn?.resultPromise.resolve();
        }
      } finally {
        session.cleanupMcp?.();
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
