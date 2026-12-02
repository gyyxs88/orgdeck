import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { AgyAcpAdapter, agyHooksDir, buildAcpArgs, buildAcpPermissionResponse } from '../src/adapters/agy-acp.mjs';
import { createAdapterFactory } from '../src/adapters/index.mjs';
import { hubMcpArgs } from '../src/adapters/process-utils.mjs';
import { createHubServer } from '../src/server.mjs';
import { until } from './fixtures/hub.mjs';

const mockScript = new URL('./fixtures/agy-acp-mock.mjs', import.meta.url);
const cancelled = { outcome: { outcome: 'cancelled' } };
const selected = optionId => ({ outcome: { outcome: 'selected', optionId } });

async function fixture(t, adapterOptions) {
  const cwd = mkdtempSync(join(tmpdir(), 'hub-phase8-'));
  const wirePath = join(cwd, 'mock-rpc.jsonl');
  writeFileSync(join(cwd, 'acp'), 'void import(' + JSON.stringify(mockScript.href) + ');\n');
  writeFileSync(wirePath, '');
  const adapter = new AgyAcpAdapter({
    command: process.execPath, ...adapterOptions, env: { ...process.env, MOCK_AGY_WIRE: wirePath, ...adapterOptions?.env },
  });
  const hub = createHubServer({
    dataDir: cwd, defaultCwd: cwd, getAdapter: createAdapterFactory({ agy: adapter }), enableCron: false,
  });
  let closing;
  const close = () => closing ??= hub.close();
  t.after(async () => {
    try { await close(); } finally { rmSync(cwd, { recursive: true, force: true }); }
  });
  hub.server.listen(0, '127.0.0.1');
  await once(hub.server, 'listening');
  const url = 'http://127.0.0.1:' + hub.server.address().port;
  const request = (path, method = 'GET', body) => fetch(url + path, {
    method, signal: AbortSignal.timeout(8000), headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const api = async (status, path, method, body) => {
    const response = await request(path, method, body);
    const data = await response.json();
    assert.equal(response.status, status, JSON.stringify(data));
    return data;
  };
  const add = (fields = {}) => api(201, '/api/agents', 'POST', {
    name: 'Agy', role: 'worker', engine: 'agy', cwd, auto_report_to: null, ...fields,
  });
  const send = (agent, prompt, fields) => api(202, '/api/agents/' + agent.id + '/send', 'POST', { prompt, ...fields });
  const finished = run => until(() => {
    const saved = hub.db.getRun(run.id);
    return saved.status !== 'running' && saved;
  });
  const received = () => readFileSync(wirePath, 'utf8').trim().split('\n').filter(Boolean)
    .map(line => JSON.parse(line)).filter(entry => entry.direction === 'received');
  const calls = method => received().filter(entry => entry.message.method === method);
  const replies = () => received().filter(entry => entry.message.result).map(entry => entry.message.result);
  return { ...hub, adapter, cwd, url, request, api, add, send, finished, received, calls, replies, close };
}

async function openEvents(t, hub, agent) {
  const response = await hub.request('/api/events?agentId=' + agent.id);
  assert.equal(response.status, 200);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  t.after(() => reader.cancel().catch(() => {}));
  let buffer = '';
  return async type => {
    while (true) {
      const end = buffer.indexOf('\n');
      if (end < 0) {
        const chunk = await reader.read();
        assert.equal(chunk.done, false, 'SSE ended before ' + type);
        buffer += chunk.value;
      } else {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        if (line.startsWith('data: ')) {
          const event = JSON.parse(line.slice(6));
          if (event.type === type) return event.payload;
        }
      }
    }
  };
}

test('Phase 8 registers Agy ACP by default and builds its launch arguments', () => {
  assert.ok(createAdapterFactory()('agy') instanceof AgyAcpAdapter);
  assert.deepEqual(buildAcpArgs({}), ['acp', '--add-dir', agyHooksDir]);
  for (const permission_mode of ['readonly', 'workspace']) {
    assert.deepEqual(buildAcpArgs({ permission_mode }), ['acp', '--sandbox', '--add-dir', agyHooksDir]);
  }
  assert.deepEqual(buildAcpArgs({ permission_mode: 'auto' }), ['acp', '--add-dir', agyHooksDir]);
  assert.deepEqual(buildAcpArgs({
    permission_mode: 'full', extra_config_json: JSON.stringify({ addDirs: ['space here', 'other'], agent: 'team' }),
  }), ['acp', '--dangerously-skip-permissions', '--add-dir', 'space here', '--add-dir', 'other', '--add-dir', agyHooksDir, '--agent', 'team']);
  assert.deepEqual(buildAcpArgs({
    permission_mode: 'full', extra_config_json: JSON.stringify({ allowNativeSchedule: true }),
  }), ['acp', '--dangerously-skip-permissions']);
});

test('Phase 8 validates ACP permission choices and cancellation', () => {
  const params = { options: [{ optionId: 'yes' }] };
  assert.deepEqual(buildAcpPermissionResponse(params, null), cancelled);
  assert.deepEqual(buildAcpPermissionResponse(params, { cancelled: true }), cancelled);
  assert.deepEqual(buildAcpPermissionResponse(params, { optionId: 'yes' }), selected('yes'));
  assert.deepEqual(buildAcpPermissionResponse({ options: [] }, { optionId: 'yes' }), selected('yes'));
  assert.throws(() => buildAcpPermissionResponse(params, { optionId: 'forged' }), /optionId/);
  assert.throws(() => buildAcpPermissionResponse(params, { optionId: 1 }), /optionId/);
});

test('Phase 8 initializes, injects MCP, streams updates with usage and reuses a hot Agy session', async t => {
  const hub = await fixture(t);
  const agent = await hub.add({ role: 'manager', model: 'gemini-base', effort: 'high', permission_mode: 'workspace' });
  const first = await hub.send(agent, 'first');
  const saved = await hub.finished(first);
  assert.equal(saved.status, 'completed');
  assert.equal(saved.final_text, '你好 ACP');
  assert.deepEqual([saved.input_tokens, saved.output_tokens, saved.total_tokens], [10, 4, 14]);
  assert.deepEqual(hub.received().map(entry => entry.message.method), [
    'initialize', 'session/new', 'session/set_model', 'session/set_config_option', 'session/set_config_option', 'session/prompt',
  ]);
  assert.deepEqual(hub.calls('initialize')[0].message.params, {
    protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    clientInfo: { name: 'agent_hub', version: '0.2.0' },
  });
  const { cwd, mcpServers } = hub.calls('session/new')[0].message.params;
  assert.equal(cwd, hub.cwd);
  assert.equal(mcpServers.length, 1);
  const [{ name, command, args, env }] = mcpServers;
  assert.deepEqual({ name, command, args }, { name: 'agent_hub', command: process.execPath, args: hubMcpArgs });
  const variables = Object.fromEntries(env.map(({ name, value }) => [name, value]));
  assert.deepEqual(variables, {
    AGENT_HUB_URL: hub.url, AGENT_HUB_TOKEN: variables.AGENT_HUB_TOKEN,
    AGENT_HUB_CALLER_ID: agent.id, AGENT_HUB_CALLER_RUN_ID: 'active',
  });
  assert.ok(variables.AGENT_HUB_TOKEN);

  const sessionId = hub.db.getAgent(agent.id).session_id;
  assert.deepEqual(hub.calls('session/set_model')[0].message.params, { sessionId, modelId: 'gemini-base' });
  assert.deepEqual(hub.calls('session/set_config_option').map(({ message }) => message.params), [
    { sessionId, configId: 'thought_level', value: 'high' }, { sessionId, configId: 'mode', value: 'accept-edits' },
  ]);
  const runEvents = await hub.api(200, '/api/runs/' + first.id + '/events');
  assert.deepEqual(runEvents.find(event => event.type === 'session').payload, { sessionId });
  const textParts = runEvents.filter(event => event.type === 'text').map(event => event.payload);
  assert.ok(textParts.every(part => part.delta === true && part.itemId === 'acp-msg-1'));
  assert.equal(textParts.map(part => part.text).join(''), saved.final_text);
  assert.deepEqual(runEvents.filter(event => event.type === 'thought').map(event => event.payload), [
    { text: 'thinking ', itemId: 'acp-thought-1', delta: true }, { text: 'now', itemId: 'acp-thought-1', delta: true },
  ]);
  assert.equal(runEvents.find(event => event.type === 'tool_call').payload.tool_name, 'read_file');
  assert.deepEqual(runEvents.filter(event => event.type === 'tool_result').map(event => event.payload.status), ['completed']);
  assert.match(readFileSync(saved.log_path, 'utf8'), /"sessionUpdate":"agent_message_chunk"/);

  await hub.api(200, '/api/agents/' + agent.id, 'PATCH', { model: 'gemini-variant-xhigh', effort: 'max', permission_mode: 'readonly' });
  const second = await hub.finished(await hub.send(agent, 'usage fallback'));
  assert.equal(second.status, 'completed');
  assert.deepEqual([second.input_tokens, second.output_tokens, second.total_tokens], [5, 3, 8]);
  const prompts = hub.calls('session/prompt');
  assert.equal(prompts.length, 2);
  assert.equal(prompts[0].pid, prompts[1].pid);
  assert.ok(prompts.every(call => call.message.params.sessionId === sessionId));
  assert.equal(hub.calls('initialize').length, 1);
  assert.deepEqual(hub.calls('session/set_model').at(-1).message.params, { sessionId, modelId: 'gemini-variant-xhigh' });
  assert.deepEqual(hub.calls('session/set_config_option').at(-1).message.params, { sessionId, configId: 'mode', value: 'plan' });
  assert.equal(hub.calls('session/set_config_option').filter(call => call.message.params.configId === 'thought_level').length, 1);

  const third = await hub.finished(await hub.send(agent, 'context window'));
  assert.equal(third.status, 'completed');
  assert.deepEqual([third.input_tokens, third.output_tokens, third.total_tokens], [119771, 6918, 391354]);
  const updatedAgent = hub.db.getAgent(agent.id);
  assert.deepEqual([updatedAgent.session_input_tokens, updatedAgent.session_context_window], [141069, 1048576]);
});

test('Phase 8 reports a rejected thinking level before sending a prompt', async t => {
  const hub = await fixture(t);
  const agent = await hub.add({ model: 'gemini-base', effort: 'max' });
  const failed = await hub.finished(await hub.send(agent, 'never sent'));
  assert.equal(failed.status, 'failed');
  assert.match(failed.error_message, /thought_level=max.*not offered/);
  assert.equal(hub.db.getAgent(agent.id).session_id, null);
  assert.deepEqual(hub.calls('session/prompt'), []);
});

test('Phase 8 forwards ordinary permissions to REST and SSE, and only auto-allows the injected MCP', async t => {
  const hub = await fixture(t, { rpcTimeoutMs: 1000 });
  const agent = await hub.add({ role: 'manager', permission_mode: 'auto' });
  const event = await openEvents(t, hub, agent);
  const run = await hub.send(agent, 'approvals');
  const command = await event('interaction_required');
  const edit = await event('interaction_required');
  const external = await event('interaction_required');
  const expected = [command, edit, external];
  assert.deepEqual(expected.map(info => info.params.toolCall.toolCallId), ['command-tool', 'edit-tool', 'external-tool']);
  assert.deepEqual([command.kind, command.method, command.run_id], ['acp_permission', 'session/request_permission', run.id]);
  assert.deepEqual(await hub.api(200, '/api/interactions?agentId=' + agent.id), expected);
  assert.deepEqual(hub.replies(), [selected('allow')]);
  const path = '/api/interactions/' + command.id + '/respond';
  assert.equal((await hub.api(400, path, 'POST', { optionId: 'forged' })).error, 'INVALID_INPUT');
  assert.deepEqual(await hub.api(200, '/api/interactions'), expected);
  assert.equal((await hub.api(200, '/api/agents')).find(row => row.id === agent.id).can_steer, false);
  const steer = await hub.api(400, '/api/agents/' + agent.id + '/steer', 'POST', { prompt: 'unsupported' });
  assert.equal(steer.error, 'STEER_UNSUPPORTED');

  await delay(1100);
  assert.equal(hub.db.getRun(run.id).status, 'running');
  await hub.api(200, path, 'POST', { optionId: 'allow' });
  assert.deepEqual(await event('interaction_resolved'), { id: command.id, kind: 'acp_permission' });
  await hub.api(200, '/api/interactions/' + edit.id + '/respond', 'POST', { optionId: 'allow' });
  assert.deepEqual(await event('interaction_resolved'), { id: edit.id, kind: 'acp_permission' });
  await hub.api(200, '/api/interactions/' + external.id + '/respond', 'POST', { optionId: 'deny' });
  assert.deepEqual(await event('interaction_resolved'), { id: external.id, kind: 'acp_permission' });
  assert.equal((await hub.finished(run)).status, 'completed');
  assert.deepEqual(await hub.api(200, '/api/interactions'), []);
  assert.deepEqual(hub.replies(), [selected('allow'), selected('allow'), selected('allow'), selected('deny')]);

  const worker = await hub.add();
  const outside = await hub.send(worker, 'hub permission');
  assert.equal((await hub.finished(outside)).status, 'completed');
  const workerMcp = hub.calls('session/new').at(-1).message.params.mcpServers;
  assert.equal(workerMcp.length, 1);
  assert.deepEqual(workerMcp[0].args, [...hubMcpArgs, '--worker']);
  assert.notEqual(hub.calls('session/new')[0].pid, hub.calls('session/new').at(-1).pid);
  assert.deepEqual(hub.replies().at(-1), selected('allow'));
});

test('Phase 8 cancels turns and cleans hanging approvals through stop-all', async t => {
  const hub = await fixture(t);
  const agent = await hub.add();
  const event = await openEvents(t, hub, agent);
  const first = await hub.send(agent, 'hold');
  const { id } = await event('interaction_required');
  const session = hub.adapter.sessions.get(agent.id);
  assert.equal((await hub.api(202, '/api/agents/' + agent.id + '/stop', 'POST')).status, 'stopped');
  assert.deepEqual(await event('interaction_resolved'), { id, kind: 'acp_permission', cancelled: true });
  assert.equal((await hub.finished(first)).status, 'stopped');

  const second = await hub.send(agent, 'hold');
  const next = await event('interaction_required');
  assert.deepEqual(await hub.api(200, '/api/stop-all', 'POST', {}), {
    stoppedRunning: 1, cancelledQueued: 0, total: 1, errors: [],
  });
  assert.deepEqual(await event('interaction_resolved'), { id: next.id, kind: 'acp_permission', cancelled: true });
  assert.deepEqual(await hub.api(200, '/api/interactions'), []);
  assert.equal((await hub.finished(second)).status, 'stopped');
  assert.equal(hub.adapter.sessions.get(agent.id), session);
  assert.deepEqual(hub.calls('session/cancel').map(({ message }) => message), Array(2).fill({
    jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: session.id },
  }));
  await until(() => hub.replies().length === 2);
  assert.deepEqual(hub.replies(), [cancelled, cancelled]);
});

test('Phase 8 kills the CLI if it ignores cancellation', async t => {
  const hub = await fixture(t, { interruptTimeoutMs: 50 });
  const agent = await hub.add();
  const run = await hub.send(agent, 'stubborn');
  await until(() => hub.scheduler.listPendingInteractions(agent.id).length);
  const { child } = hub.adapter.sessions.get(agent.id);
  await hub.api(202, '/api/agents/' + agent.id + '/stop', 'POST');
  assert.equal((await hub.finished(run)).status, 'stopped');
  assert.throws(() => process.kill(child.pid, 0), { code: 'ESRCH' });
  assert.equal(hub.adapter.sessions.size, 0);
  assert.deepEqual(await hub.api(200, '/api/interactions'), []);
});

test('Phase 8 sends native ACP image blocks with the matching MIME type in attachment order', async t => {
  const hub = await fixture(t);
  const agent = await hub.add();
  const dataBase64 = 'iVBORw0KGgo=';
  const { id } = await hub.api(201, '/api/uploads', 'POST', { name: 'screenshot.png', mime: 'image/png', dataBase64 });
  assert.equal((await hub.finished(await hub.send(agent, 'see image', { attachments: [{ id }] }))).status, 'completed');
  assert.deepEqual(hub.calls('session/prompt')[0].message.params.prompt, [
    { type: 'text', text: 'see image' }, { type: 'image', data: dataBase64, mimeType: 'image/png' },
  ]);

  const formats = [['.JPG', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.webp', 'image/webp'], ['.gif', 'image/gif']];
  const paths = formats.map(([ext], i) => {
    const path = join(hub.cwd, 'image' + ext);
    writeFileSync(path, String(i));
    return path;
  });
  const control = hub.adapter.runTurn(hub.db.getAgent(agent.id), 'image formats', { attachments: paths });
  assert.equal(control.canSteer(), false);
  assert.equal('steer' in control, false);
  assert.equal((await control.done).exitCode, 0);
  assert.deepEqual(hub.calls('session/prompt').at(-1).message.params.prompt.slice(1),
    formats.map(([, mimeType], i) => ({ type: 'image', data: Buffer.from(String(i)).toString('base64'), mimeType })));
});

test('Phase 8 resumes the same session after idle eviction, launch changes and explicit eviction', async t => {
  const hub = await fixture(t, { idleTimeoutMs: 300 });
  const agent = await hub.add({ permission_mode: 'auto' });
  assert.equal((await hub.finished(await hub.send(agent, 'first'))).status, 'completed');
  const first = hub.calls('session/new')[0];
  const sessionId = hub.db.getAgent(agent.id).session_id;
  await until(() => hub.adapter.sessions.size === 0);
  assert.throws(() => process.kill(first.pid, 0), { code: 'ESRCH' });

  assert.equal((await hub.finished(await hub.send(agent, 'resumed'))).status, 'completed');
  const restored = hub.calls('session/resume')[0];
  assert.notEqual(restored.pid, first.pid);
  assert.equal(restored.message.params.cwd, hub.cwd);
  assert.equal(restored.message.params.sessionId, sessionId);
  assert.equal(restored.message.params.mcpServers.length, 1);
  assert.deepEqual(restored.message.params.mcpServers[0].args, [...hubMcpArgs, '--worker']);

  await hub.api(200, '/api/agents/' + agent.id, 'PATCH', { permission_mode: 'full' });
  assert.equal((await hub.finished(await hub.send(agent, 'new process'))).status, 'completed');
  const full = hub.calls('session/resume')[1];
  assert.notEqual(full.pid, restored.pid);
  assert.equal(full.message.params.sessionId, sessionId);
  assert.deepEqual(hub.calls('session/set_config_option').at(-1).message.params, { sessionId, configId: 'mode', value: 'auto' });

  await hub.adapter.evictSession(agent.id);
  assert.throws(() => process.kill(full.pid, 0), { code: 'ESRCH' });
  assert.equal((await hub.finished(await hub.send(agent, 'evicted'))).status, 'completed');
  const final = hub.calls('session/resume')[2];
  assert.equal(final.message.params.sessionId, sessionId);
  await hub.close();
  assert.equal(hub.adapter.sessions.size, 0);
  assert.throws(() => process.kill(final.pid, 0), { code: 'ESRCH' });
});

test('Phase 8 falls back from mode=auto to accept-edits when Agy ACP omits auto from availableModes', async t => {
  const hub = await fixture(t, { env: { AGY_MOCK_NO_AUTO_MODE: '1' } });
  const agent = await hub.add({ permission_mode: 'auto' });
  const run = await hub.finished(await hub.send(agent, 'check fallback'));
  assert.equal(run.status, 'completed');
  const modeCalls = hub.calls('session/set_config_option').filter(c => c.message.params.configId === 'mode');
  assert.equal(modeCalls.length, 1);
  assert.equal(modeCalls[0].message.params.value, 'accept-edits');
});
