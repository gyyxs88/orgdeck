import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { hubEnvironment, hubMcpArgsFor, spawnWithPrompt } from './process-utils.mjs';

export const claudePermissions = {
  readonly: ['--permission-mode', 'plan'],
  workspace: ['--permission-mode', 'acceptEdits'],
  auto: ['--permission-mode', 'auto'],
  full: ['--dangerously-skip-permissions'],
};
export const claudeImageTypes = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp',
};

export function buildClaudeUserMessage(prompt, attachments = [], sessionId = '') {
  if (!attachments.length) {
    return {
      type: 'user',
      message: { role: 'user', content: prompt },
      parent_tool_use_id: null,
      session_id: sessionId ?? '',
    };
  }
  const content = attachments.map(path => {
    const media_type = claudeImageTypes[extname(path).toLowerCase()];
    if (!media_type) throw new Error('Claude 不支持此图片格式');
    return { type: 'image', source: { type: 'base64', media_type, data: readFileSync(path, 'base64') } };
  });
  content.push({ type: 'text', text: prompt });
  return {
    type: 'user',
    message: { role: 'user', content },
    parent_tool_use_id: null,
    session_id: sessionId ?? '',
  };
}

export function createClaudeEventParser() {
  let sessionId;
  let lastError;
  const seenUsageIds = new Set();
  let totalInput = 0;
  let totalOutput = 0;
  return event => {
    if (!event) return [];
    const output = [];
    if (event.session_id && !sessionId) {
      sessionId = event.session_id;
      output.push({ type: 'session', payload: { sessionId } });
    }
    if (event.type === 'rate_limit_event' && event.rate_limit_info) {
      output.push({ type: 'rate_limit', payload: event.rate_limit_info });
      return output;
    }
    const content = Array.isArray(event.message?.content) ? event.message.content : [];
    if (event.type === 'assistant' && (event.is_api_error_message || event.error)) {
      lastError = content.find(block => block.type === 'text')?.text ?? event.error ?? event.api_error;
    } else if ((event.type === 'assistant' || event.type === 'user') && !event.parent_tool_use_id) {
      const msgUsage = event.type === 'assistant' ? event.message?.usage : null;
      if (msgUsage && typeof msgUsage === 'object' && (!event.message?.id || !seenUsageIds.has(event.message.id))) {
        if (event.message?.id) seenUsageIds.add(event.message.id);
        const inp = Number.isFinite(msgUsage.input_tokens) ? msgUsage.input_tokens : 0;
        const out = Number.isFinite(msgUsage.output_tokens) ? msgUsage.output_tokens : 0;
        const cacheRead = Number.isFinite(msgUsage.cache_read_input_tokens) ? msgUsage.cache_read_input_tokens : 0;
        const cacheCreate = Number.isFinite(msgUsage.cache_creation_input_tokens) ? msgUsage.cache_creation_input_tokens : 0;
        const stepInput = inp + cacheRead + cacheCreate;
        if (stepInput > 0 || out > 0) {
          totalInput += stepInput;
          totalOutput += out;
          output.push({
            type: 'usage',
            payload: {
              usage: {
                input_tokens: totalInput,
                output_tokens: totalOutput,
                total_tokens: totalInput + totalOutput,
                context_tokens: stepInput,
              },
            },
          });
        }
      }
      const textCount = event.type === 'assistant' ? content.filter(block => block.type === 'text').length : 0;
      for (const [index, block] of content.entries()) {
        if (event.type === 'assistant' && block.type === 'text') {
          const id = event.message.id;
          const itemId = textCount > 1 && id != null ? `${id}:${index}` : id;
          output.push({ type: 'text', payload: { text: block.text, itemId } });
        } else if (event.type === 'assistant' && block.type === 'thinking') {
          output.push({ type: 'thought', payload: { text: block.thinking, itemId: event.message.id } });
        } else if (block.type === 'tool_use' || block.type === 'tool_result') {
          output.push({ type: block.type === 'tool_use' ? 'tool_call' : 'tool_result', payload: block });
        }
      }
    } else if (event.type === 'result') {
      if (event.is_error || event.subtype !== 'success') {
        const errors = Array.isArray(event.errors) ? event.errors.join('\n') : event.errors;
        const message = errors || event.result || lastError || event.api_error || event.subtype;
        output.push({ type: 'error', payload: { message, fatal: true } });
      } else {
        output.push({ type: 'final', payload: { text: event.result ?? '', usage: event.usage } });
      }
    }
    return output;
  };
}

export class ClaudeAdapter {
  constructor({ command = 'claude', env = process.env } = {}) {
    this.command = command;
    this.env = env;
  }

  buildArgs(agent, { attachments = [], mcpConfig } = {}) {
    const args = ['--print', '--output-format', 'stream-json', '--verbose',
      ...claudePermissions[agent.permission_mode ?? 'workspace']];
    if (agent.session_id) args.push('--resume', agent.session_id);
    if (agent.model) args.push('--model', agent.model);
    if (agent.effort) args.push('--effort', agent.effort);
    if (attachments.length) args.push('--input-format', 'stream-json');
    if (mcpConfig) args.push('--mcp-config', mcpConfig, '--allowedTools', 'mcp__agent_hub__*');
    return args;
  }

  start(agent, prompt, { hubContext, attachments = [] } = {}) {
    const input = attachments.length
      ? JSON.stringify(buildClaudeUserMessage(prompt, attachments, agent.session_id ?? '')) + '\n'
      : prompt;
    const env = { ...this.env, DISABLE_AUTOUPDATER: '1' };
    const start = (mcpConfig, context) => spawnWithPrompt(this.command, this.buildArgs(agent, { attachments, mcpConfig }), {
      cwd: agent.cwd, input, env: hubEnvironment(context, env),
    });
    if (!hubContext) return start();

    const dir = mkdtempSync(join(tmpdir(), 'agent-hub-claude-mcp-'));
    const config = join(dir, 'mcp.json');
    const cleanup = () => rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    try {
      writeFileSync(config, JSON.stringify({
        mcpServers: { agent_hub: { command: process.execPath, args: hubMcpArgsFor(agent) } },
      }));
      const child = start(config, hubContext);
      const removeConfig = () => {
        try { cleanup(); } catch (error) { console.error(error.message); }
      };
      child.once('error', removeConfig);
      child.once('close', removeConfig);
      return child;
    } catch (error) {
      cleanup();
      throw error;
    }
  }

  createParser() {
    return createClaudeEventParser();
  }
}
