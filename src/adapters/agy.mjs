import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { hubEnvironment, hubMcpArgs, spawnWithPrompt } from './process-utils.mjs';

const permissions = {
  readonly: ['--mode', 'plan', '--sandbox'],
  workspace: ['--mode', 'accept-edits', '--sandbox'],
  auto: ['--mode', 'auto'],
  full: ['--dangerously-skip-permissions'],
};

function mcpSettings(env) {
  const home = env[process.platform === 'win32' ? 'USERPROFILE' : 'HOME'] || homedir();
  let allow = [];
  try {
    const settings = JSON.parse(readFileSync(join(home, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8'));
    allow = settings?.permissions?.allow ?? [];
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  // The session override replaces the allow list. Ask and deny stay in the CLI's own settings.
  return { permissions: { allow: [...new Set([...allow, 'mcp(agent_hub/*)'])] } };
}

const bundledEffort = /-(low|medium|high|xhigh|max)$/i;

export class AgyAdapter {
  constructor({ command = 'agy', env } = {}) {
    this.command = command;
    this.env = env;
  }

  buildArgs(agent, { attachments = [] } = {}) {
    const args = ['--print=', '--input-format', 'stream-json', '--output-format', 'stream-json'];
    if (agent.session_id) args.push('--resume', agent.session_id);
    if (agent.model) args.push('--model', agent.model);
    if (agent.effort && !(typeof agent.model === 'string' && bundledEffort.test(agent.model.trim()))) {
      args.push('--effort', agent.effort);
    }
    const extra = JSON.parse(agent.extra_config_json ?? '{}');
    const addDirs = new Set([...(extra.addDirs ?? []), ...attachments.map(path => dirname(path))]);
    for (const dir of addDirs) args.push('--add-dir', dir);
    if (extra.project) args.push('--project', extra.project);
    return args.concat(permissions[agent.permission_mode ?? 'workspace']);
  }

  start(agent, prompt, { hubContext, attachments = [] } = {}) {
    if (attachments.length) {
      prompt += '\n\nAttached images (in order):\n' + attachments.join('\n') +
        '\nUse the view_file tool on these exact absolute paths to see the images before answering.';
    }
    const input = JSON.stringify({ event: 'user', message: { role: 'user', content: prompt } }) + '\n';
    const args = this.buildArgs(agent, { attachments });
    const options = { cwd: agent.cwd, input, env: this.env };
    if (!hubContext || (agent.role !== 'gm' && agent.role !== 'manager')) {
      return spawnWithPrompt(this.command, args, options);
    }

    const dir = mkdtempSync(join(tmpdir(), 'agent-hub-mcp-'));
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
        cleaned = true;
      } catch (error) { console.error(error.message); }
    };
    try {
      const configDir = join(dir, '.agents');
      mkdirSync(configDir);
      writeFileSync(join(configDir, 'mcp_config.json'), JSON.stringify({
        mcpServers: { agent_hub: { command: process.execPath, args: hubMcpArgs } },
      }));
      const settings = join(dir, 'settings.json');
      const env = hubEnvironment(hubContext, this.env);
      writeFileSync(settings, JSON.stringify(mcpSettings(env)));
      // Agy discovers MCP servers from each workspace directory, including --add-dir.
      args.push('--add-dir', dir, '--settings', settings);
      const child = spawnWithPrompt(this.command, args, { ...options, env });
      child.once('error', cleanup);
      child.once('close', cleanup);
      return child;
    } catch (error) {
      cleanup();
      throw error;
    }
  }

  createParser() {
    return event => {
      if (event?.event === 'init' && event.conversation_id) {
        return [{ type: 'session', payload: { sessionId: event.conversation_id } }];
      }
      if (event?.event === 'step_update') {
        const step = event.step_update;
        if (step?.step_type === 'tool') {
          return [{ type: step.state === 'ACTIVE' ? 'tool_call' : 'tool_result', payload: step }];
        }
        const events = [];
        if (step?.text_delta && step.step_type === 'agent_response') {
          events.push({ type: 'text', payload: { text: step.text_delta } });
        }
        if (step?.usage?.thinking_tokens > 0) {
          events.push({ type: 'thought', payload: { tokens: step.usage.thinking_tokens } });
        }
        return events;
      }
      if (event?.event === 'result' && event.result) {
        const result = event.result;
        if (result.status !== 'SUCCESS' || (!result.response && result.denied_actions?.length)) {
          const denied = result.denied_actions?.map(action => action.display_name ?? action.action).join(', ');
          const message = result.error || (denied ? 'agy 工具权限被拒绝：' + denied : 'agy: ' + result.status);
          return [{ type: 'error', payload: { message, fatal: true } }];
        }
        return [{ type: 'final', payload: { text: result.response ?? '', usage: result.usage } }];
      }
      return [];
    };
  }
}
