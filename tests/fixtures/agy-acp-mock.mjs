import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const options = [
  { optionId: 'allow', kind: 'allow_once', name: 'Allow' },
  { optionId: 'deny', kind: 'reject_once', name: 'Deny' },
];
let sessionId;
let prompt;
let nextPermissionId = 0;
const waiting = new Set();

function record(direction, message) {
  appendFileSync(process.env.MOCK_AGY_WIRE, JSON.stringify({ pid: process.pid, direction, message }) + '\n');
}

function send(payload) {
  const message = { jsonrpc: '2.0', ...payload };
  record('sent', message);
  process.stdout.write(JSON.stringify(message) + '\n');
}

function update(sessionUpdate, fields) {
  send({ method: 'session/update', params: { sessionId, update: { sessionUpdate, ...fields } } });
}

function requestPermission(toolCall) {
  const id = 'permission-' + ++nextPermissionId;
  waiting.add(id);
  send({ id, method: 'session/request_permission', params: { sessionId, toolCall, options } });
}

function complete(stopReason, usage) {
  send({ id: prompt.id, result: { stopReason, usage } });
  prompt = undefined;
}

function streamReply() {
  for (const text of ['thinking ', 'now']) {
    update('agent_thought_chunk', { content: { type: 'text', text } });
  }
  for (const text of ['你好 ', 'ACP']) {
    update('agent_message_chunk', { content: { type: 'text', text } });
  }
  update('tool_call', { toolCallId: 'tool-1', title: 'read_file', status: 'pending' });
  update('tool_call_update', { toolCallId: 'tool-1', status: 'in_progress' });
  update('tool_call_update', { toolCallId: 'tool-1', status: 'completed', rawOutput: 'ok' });
  if (prompt.text === 'context window') {
    update('usage_update', { used: 53884, size: 1048576 });
    update('usage_update', { used: 141069, size: 1048576 });
    complete('end_turn', { inputTokens: 119771, outputTokens: 6918, cachedReadTokens: 264665, totalTokens: 391354 });
    return;
  }
  update('usage_update', { usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 } });
  update('usage_update', { usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 } });
  const usage = prompt.text === 'usage fallback' ? undefined : { inputTokens: 10, outputTokens: 4, totalTokens: 14 };
  complete('end_turn', usage);
}

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  const message = JSON.parse(line);
  record('received', message);
  const { id, method, params, result } = message;
  switch (method) {
    case 'initialize':
      send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } } } });
      break;
    case 'session/new':
      sessionId = 'agy-' + process.pid;
      send({
        id,
        result: {
          sessionId,
          ...(process.env.AGY_MOCK_NO_AUTO_MODE === '1'
            ? { modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'accept-edits' }, { id: 'plan' }] } }
            : {}),
        },
      });
      break;
    case 'session/resume':
      sessionId = params.sessionId;
      send({
        id,
        result: {
          sessionId,
          ...(process.env.AGY_MOCK_NO_AUTO_MODE === '1'
            ? { modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'accept-edits' }, { id: 'plan' }] } }
            : {}),
        },
      });
      break;
    case 'session/set_model':
    case 'session/set_config_option':
      if (params.configId === 'thought_level' && params.value === 'max') {
        send({ id, error: { code: -32602, message: 'Thinking level max is not offered by this model' } });
      } else if (process.env.AGY_MOCK_NO_AUTO_MODE === '1' && params.configId === 'mode' && params.value === 'auto') {
        send({ id, error: { code: -32602, message: 'Auto mode is not available: it needs the OS terminal sandbox' } });
      } else send({ id, result: {} });
      break;
    case 'session/prompt': {
      const text = params.prompt[0].text;
      prompt = { id, text };
      if (text === 'approvals' || text === 'hub permission') {
        requestPermission({
          toolCallId: 'hub-tool', name: 'ask_permission', kind: 'execute', title: 'agent_hub/list_agents',
          rawInput: { action: 'mcp', target: 'agent_hub/list_agents' },
        });
      }
      if (['approvals', 'hold', 'stubborn'].includes(text)) {
        requestPermission({
          toolCallId: 'command-tool', name: 'run_command', title: 'Run command', kind: 'execute',
          rawInput: { command: 'echo agent_hub/list_agents', action: 'mcp', target: 'agent_hub/list_agents' },
        });
      }
      if (text === 'approvals') {
        requestPermission({ toolCallId: 'edit-tool', name: 'replace_file_content', title: 'Edit file', kind: 'edit' });
        requestPermission({
          toolCallId: 'external-tool', name: 'ask_permission', title: 'agent_hub_external/list_agents', kind: 'execute',
          rawInput: { action: 'mcp', target: 'agent_hub_external/list_agents' },
        });
      }
      if (text === 'stubborn') setInterval(() => {}, 1000);
      if (!waiting.size) streamReply();
      break;
    }
    case 'session/cancel':
      if (prompt?.text !== 'stubborn' && prompt) complete('cancelled');
      break;
    default:
      if (result && waiting.delete(id) && !waiting.size && prompt &&
          !['hold', 'stubborn'].includes(prompt.text)) streamReply();
      break;
  }
}
