import { hubEnvironment, hubEnvNames, hubMcpArgs, spawnWithPrompt } from './process-utils.mjs';

const sandboxes = {
  readonly: 'read-only',
  workspace: 'workspace-write',
  auto: 'danger-full-access',
  full: 'danger-full-access',
};

export class CodexAdapter {
  constructor({ command = 'codex', env } = {}) {
    this.command = command;
    this.env = env;
  }

  buildArgs(agent, { hubContext, attachments = [] } = {}) {
    const args = ['exec'];
    if (agent.session_id) args.push('resume', agent.session_id);
    args.push('--json', '--skip-git-repo-check');
    if (!agent.session_id) args.push('-C', agent.cwd);
    if (agent.model) args.push('--model', agent.model);
    if (agent.effort) args.push('-c', 'model_reasoning_effort=' + agent.effort);
    if (agent.service_tier) args.push('-c', 'service_tier=' + agent.service_tier);
    args.push('-c', 'sandbox_mode=' + sandboxes[agent.permission_mode ?? 'workspace'], '-c', 'approval_policy=never');
    if (hubContext && (agent.role === 'gm' || agent.role === 'manager')) {
      const server = { command: process.execPath, args: hubMcpArgs, env_vars: hubEnvNames, default_tools_approval_mode: 'approve' };
      for (const [key, value] of Object.entries(server)) {
        args.push('-c', 'mcp_servers.agent_hub.' + key + '=' + JSON.stringify(value));
      }
    }
    for (const path of attachments) args.push('-i', path);
    return args.concat('-');
  }

  start(agent, prompt, { hubContext, attachments = [] } = {}) {
    const context = agent.role === 'gm' || agent.role === 'manager' ? hubContext : undefined;
    return spawnWithPrompt(this.command, this.buildArgs(agent, { hubContext: context, attachments }), {
      cwd: agent.cwd, input: prompt, env: hubEnvironment(context, this.env),
    });
  }

  createParser() {
    let finalText = '';
    let hasThought = false;
    return event => {
      if (event?.type === 'thread.started' && event.thread_id) {
        return [{ type: 'session', payload: { sessionId: event.thread_id } }];
      }
      if (event?.type === 'turn.failed' || event?.type === 'error') {
        return [{ type: 'error', payload: {
          message: event.error?.message ?? event.message, fatal: event.type === 'turn.failed',
        } }];
      }
      if (event?.type === 'turn.completed') {
        const output = [];
        if (!hasThought && event.usage?.reasoning_output_tokens > 0) {
          output.push({ type: 'thought', payload: { tokens: event.usage.reasoning_output_tokens } });
        }
        output.push({ type: 'final', payload: { text: finalText, usage: event.usage } });
        return output;
      }
      const item = event?.item;
      if (!item) return [];
      const completed = event.type === 'item.completed';
      if (item.type === 'agent_message' || item.type === 'reasoning') {
        if (item.type === 'agent_message' && completed) finalText = item.text ?? '';
        if (item.type === 'reasoning' && item.text) hasThought = true;
        return item.text ? [{
          type: item.type === 'reasoning' ? 'thought' : 'text',
          payload: { text: item.text, itemId: item.id },
        }] : [];
      }
      if (item.type === 'error') return [{ type: 'error', payload: { message: item.message } }];
      if (['command_execution', 'mcp_tool_call', 'web_search', 'file_change'].includes(item.type)) {
        return [{ type: event.type === 'item.started' ? 'tool_call' : 'tool_result', payload: item }];
      }
      return [];
    };
  }
}
