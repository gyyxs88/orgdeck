import { hubEnvironment, hubMcpArgs, spawnWithPrompt } from './process-utils.mjs';

export function openCodeArguments(agent, attachments = []) {
  const args = ['run', '--format', 'json', '--dir', agent.cwd, '--thinking'];
  if (agent.session_id) args.push('-s', agent.session_id);
  if (agent.model) args.push('-m', agent.model);
  if (agent.effort) args.push('--variant', agent.effort);
  if (agent.permission_mode === 'readonly') args.push('--agent', 'plan');
  if (['auto', 'full'].includes(agent.permission_mode)) args.push('--auto');
  for (const path of attachments) args.push('-f', path);
  return args;
}

export class OpenCodeAdapter {
  constructor({ command = 'opencode', env = process.env } = {}) {
    this.command = command;
    this.env = env;
  }

  buildArgs(agent, { attachments = [] } = {}) {
    return openCodeArguments(agent, attachments);
  }

  start(agent, prompt, { hubContext, attachments = [] } = {}) {
    let env = { ...this.env, OPENCODE_DISABLE_AUTOUPDATE: 'true' };
    if (hubContext && (agent.role === 'gm' || agent.role === 'manager')) {
      let config = {};
      try { config = JSON.parse(env.OPENCODE_CONFIG_CONTENT || '{}') ?? {}; }
      catch { /* Use a fresh inline config when the inherited one cannot be parsed. */ }
      env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
        ...config,
        mcp: { ...config.mcp, agent_hub: { type: 'local', command: [process.execPath, ...hubMcpArgs], enabled: true } },
      });
      env = hubEnvironment(hubContext, env);
    }
    return spawnWithPrompt(this.command, this.buildArgs(agent, { attachments }), { cwd: agent.cwd, input: prompt, env });
  }

  createParser() {
    let sessionId;
    const finalText = [];
    const tokenTotals = {};
    return event => {
      if (!event) return [];
      const { type, part } = event;
      const output = [];
      const id = event.sessionID ?? event.session_id ?? part?.sessionID ?? part?.session_id;
      if (id && !sessionId) {
        sessionId = id;
        output.push({ type: 'session', payload: { sessionId } });
      }
      if (type === 'text' || type === 'reasoning') {
        if (typeof part?.text !== 'string') return output;
        if (type === 'text') finalText.push(part.text);
        output.push({ type: type === 'reasoning' ? 'thought' : 'text', payload: { text: part.text, itemId: part.id } });
      } else if (type === 'tool_use' && part) {
        // The CLI reports tool_use once, after completing the tool.
        output.push({ type: 'tool_call', payload: { tool: part.tool, callID: part.callID, input: part.state?.input } });
        output.push({ type: 'tool_result', payload: part });
      } else if (type === 'background_wait') {
        const jobs = Array.isArray(event.jobs) ? event.jobs : [];
        const summary = jobs.map(job => job?.title || job?.id).filter(Boolean).join('；');
        output.push({ type: 'background_wait', payload: { jobs, summary } });
      } else if (type === 'error' || (type === 'step_finish' && part?.reason === 'error')) {
        const error = event.error ?? part?.error;
        const message = error?.data?.message ?? error?.message ?? event.message ??
          (typeof error === 'string' ? error : error?.name) ?? 'OpenCode 执行失败';
        output.push({ type: 'error', payload: { message, fatal: true } });
      } else if (type === 'step_finish' && part) {
        for (const key of ['input', 'output', 'total']) {
          const count = part.tokens?.[key];
          if (Number.isFinite(count)) tokenTotals[key] = (tokenTotals[key] ?? 0) + count;
        }
        const cacheRead = Number.isFinite(part.tokens?.cache?.read) ? part.tokens.cache.read : 0;
        const cacheWrite = Number.isFinite(part.tokens?.cache?.write) ? part.tokens.cache.write : 0;
        const hasCache = part.tokens?.cache && (cacheRead > 0 || cacheWrite > 0);
        const stepContext = hasCache && Number.isFinite(part.tokens?.input)
          ? part.tokens.input + cacheRead + cacheWrite : null;
        const usage = part.tokens || Object.keys(tokenTotals).length
          ? { ...part.tokens, ...tokenTotals, ...(stepContext != null ? { context_tokens: stepContext } : {}) }
          : undefined;
        if (part.reason !== 'tool-calls') {
          output.push({ type: 'final', payload: { text: finalText.join('\n'), usage } });
        } else if (usage) {
          output.push({ type: 'usage', payload: { usage } });
        }
      }
      return output;
    };
  }
}
