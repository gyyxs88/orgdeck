import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const wire = process.env.MOCK_CODEX_WIRE;
const context = process.env.AGENT_HUB_CALLER_RUN_ID && {
  url: process.env.AGENT_HUB_URL, token: process.env.AGENT_HUB_TOKEN,
  callerId: process.env.AGENT_HUB_CALLER_ID, runId: process.env.AGENT_HUB_CALLER_RUN_ID,
};
const record = entry => appendFileSync(wire, JSON.stringify({ pid: process.pid, ...entry }) + '\n');
record({ direction: 'launch', args: process.argv.slice(2), context, codexHome: process.env.CODEX_HOME });

const send = message => console.log(JSON.stringify(message));
const result = (id, result = {}) => send({ id, result });
const error = (id, message) => send({ id, error: { code: -32000, message } });

let threadId;
let turnId;
let turnCount = 0;
let prompt;
let deferredStart;
let reverseId = 0;
let approvals;

const notify = (method, params) => send({ method, params: { threadId, turnId, ...params } });
const request = (method, params = {}) => send({ id: 'ask-' + ++reverseId, method, params: { threadId, turnId, ...params } });
const complete = (status = 'completed', error = null) => notify('turn/completed', { turn: { id: turnId, status, error } });

function streamReply() {
  const tool = { type: 'mcpToolCall', id: 'tool', tool: 'example' };
  notify('item/started', { item: tool });
  notify('item/completed', { item: { ...tool, status: 'completed' } });
  notify('item/reasoning/textDelta', { itemId: 'reasoning', delta: 'thinking' });
  notify('item/reasoning/summaryTextDelta', { itemId: 'summary', delta: 'summary' });
  notify('item/agentMessage/delta', { itemId: 'answer', delta: '你好 ' });
  notify('item/agentMessage/delta', { itemId: 'answer', delta: 'world' });
  if (prompt !== 'delta-only') notify('item/completed', { item: { type: 'agentMessage', id: 'answer', text: '你好 world' } });
  notify('thread/tokenUsage/updated', { tokenUsage: {
    total: { inputTokens: 90, outputTokens: 10, totalTokens: 100 },
    last: { inputTokens: 8, outputTokens: 2, totalTokens: 10 }, modelContextWindow: 1000,
  } });
  complete();
}

function nextApproval() {
  const next = approvals.shift();
  if (next) request(...next);
  else {
    approvals = undefined;
    streamReply();
  }
}

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  const message = JSON.parse(line);
  record({ direction: 'received', message });
  const { id, method, params } = message;
  switch (method) {
    case 'initialize':
      result(id, { userAgent: 'mock', codexHome: process.env.CODEX_HOME, platformFamily: 'mock', platformOs: 'mock' });
      break;
    case 'initialized':
      break;
    case 'thread/start':
      threadId = 'thread-' + process.pid;
      result(id, { thread: { id: threadId } });
      break;
    case 'thread/resume':
      threadId = params.threadId;
      if (threadId === 'missing-thread') error(id, 'thread file missing');
      else result(id, { thread: { id: threadId } });
      break;
    case 'turn/start': {
      prompt = params.input[0].text;
      turnId = `${process.pid}-turn-${++turnCount}`;
      const started = { turn: { id: turnId, status: 'inProgress' } };
      notify('turn/started', started);
      if (prompt === 'steering') {
        deferredStart = { id, started };
        break;
      }
      result(id, started);
      if (prompt === 'approvals') {
        approvals = [
          ['item/commandExecution/requestApproval', { command: 'echo hello' }],
          ['item/fileChange/requestApproval', { reason: 'file edit' }],
          ['item/permissions/requestApproval', { permissions: { network: { enabled: true }, fileSystem: null } }],
          ['mcpServer/elicitation/request', { serverName: 'Gmail', mode: 'form', requestedSchema: { type: 'object' } }],
          ['item/tool/requestUserInput', { questions: [{ id: 'choice', question: 'Which?', options: null }] }],
          ['execCommandApproval', { conversationId: threadId }],
          ['applyPatchApproval', { conversationId: threadId }],
        ];
        nextApproval();
      } else if (['hold', 'stubborn', 'finish-with-pending'].includes(prompt)) {
        request('item/commandExecution/requestApproval', { command: 'echo held' });
        if (prompt === 'stubborn') setInterval(() => {}, 1000);
      } else if (prompt === 'hold-elicitation') {
        request('mcpServer/elicitation/request', { serverName: 'Cloudflare', mode: 'url', url: 'https://example.test/reauth' });
      } else if (prompt === 'fail') {
        notify('error', { error: { message: 'provider unavailable' }, willRetry: false });
        complete('failed', { message: 'provider unavailable' });
      } else streamReply();
      break;
    }
    case 'turn/steer':
      if (params.expectedTurnId !== turnId || params.threadId !== threadId) {
        error(id, 'wrong turn');
        break;
      }
      result(id, { turnId });
      if (deferredStart) {
        result(deferredStart.id, deferredStart.started);
        deferredStart = undefined;
      }
      streamReply();
      break;
    case 'turn/interrupt':
      if (params.turnId !== turnId || params.threadId !== threadId) {
        error(id, 'wrong turn');
        break;
      }
      result(id);
      if (prompt !== 'stubborn') complete('interrupted');
      break;
    default:
      if (message.result && approvals) nextApproval();
      break;
  }
}
