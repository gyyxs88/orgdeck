import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildAppServerArgs, CodexAppServerAdapter, discoverThreadControlMcps, prepareIsolatedCodexHome } from '../src/adapters/codex-app-server.mjs';
import { createAdapterFactory } from '../src/adapters/index.mjs';
import { normalizeUsage } from '../src/scheduler.mjs';
import { createHubServer } from '../src/server.mjs';
import { until } from './fixtures/hub.mjs';

const plugins = ['codex-app-tools', 'computer-use', 'unified-computer-use', 'browser', 'chrome']
  .map(name => name + '@openai-bundled');
const mockScript = new URL('./fixtures/codex-app-server-mock.mjs', import.meta.url);

function scratch(t) {
  const folder = mkdtempSync(join(tmpdir(), 'hub-phase7-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
}

async function fixture(t, { adapterOptions, ...options } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'hub-phase7-'));
  const wirePath = join(cwd, 'mock-rpc.jsonl');
  writeFileSync(join(cwd, 'app-server'), 'void import(' + JSON.stringify(mockScript.href) + ');\n');
  writeFileSync(join(cwd, 'config.toml'), '[mcp_servers.codex-thread-control]\ncommand = "test"\n');
  writeFileSync(wirePath, '');
  const adapter = new CodexAppServerAdapter({
    command: process.execPath, codexHome: cwd, env: { ...process.env, MOCK_CODEX_WIRE: wirePath }, ...adapterOptions,
  });
  const hub = createHubServer({
    dataDir: cwd, defaultCwd: cwd, getAdapter: createAdapterFactory({ codex: adapter }), enableCron: false, ...options,
  });
  let closing;
  const close = () => closing ??= hub.close();
  t.after(async () => {
    try { await close(); } finally { rmSync(cwd, { recursive: true, force: true }); }
  });
  hub.server.listen(0, '127.0.0.1');
  await once(hub.server, 'listening');
  const url = 'http://127.0.0.1:' + hub.server.address().port;
  const request = (path, method = 'GET', body, headers) => fetch(url + path, {
    method, signal: AbortSignal.timeout(5000), headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const api = async (status, path, method, body, headers) => {
    const response = await request(path, method, body, headers);
    const data = response.status === 204 ? null : await response.json();
    assert.equal(response.status, status, JSON.stringify(data));
    return data;
  };
  const add = (fields = {}) => api(201, '/api/agents', 'POST', {
    name: 'Codex', role: 'worker', engine: 'codex', cwd, auto_report_to: null, ...fields,
  });
  const send = (agent, prompt, fields) => api(202, `/api/agents/${agent.id}/send`, 'POST', { prompt, ...fields });
  const finished = run => until(() => {
    const saved = hub.db.getRun(run.id);
    return !['queued', 'running'].includes(saved.status) && saved;
  });
  const wire = () => readFileSync(wirePath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  const calls = method => wire().filter(entry => entry.direction === 'received' && entry.message.method === method);
  return { ...hub, adapter, cwd, request, api, add, send, finished, wire, calls, close };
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
          if (event.type === type) return event;
        }
      }
    }
  };
}

test('Phase 7 launch overrides slim desktop context and preserve cloud apps by default', t => {
  const codexHome = scratch(t);
  assert.deepEqual(discoverThreadControlMcps(codexHome), []);
  const config = [
    '[mcp_servers.codex-thread-control]', '[mcp_servers."codex-thread-control-208"] # named remote',
    "[mcp_servers.'codex-thread-control-m5']", '[mcp_servers.codex-thread-control.env]',
    '[mcp_servers."codex-thread-control.remote"]',
    '[mcp_servers.node_repl]', '[mcp_servers.another-server]', '# [mcp_servers.codex-thread-control-comment]',
  ].join('\r\n');
  const configPath = join(codexHome, 'config.toml');
  writeFileSync(configPath, config);
  const discovered = discoverThreadControlMcps(codexHome);
  const namedKeys = ['codex-thread-control', 'codex-thread-control-208', 'codex-thread-control-m5'];
  assert.deepEqual(discovered, [...namedKeys, 'codex-thread-control.remote']);
  const args = buildAppServerArgs({ role: 'worker' }, { codexHome });
  assert.deepEqual(args.slice(0, 2), ['app-server', '--stdio']);
  for (const id of plugins) assert.ok(args.includes('plugins.' + id + '.enabled=false'));
  for (const id of [...namedKeys, 'node_repl']) assert.ok(args.includes('mcp_servers.' + id + '.enabled=false'));
  const quotedOverride = 'mcp_servers={"codex-thread-control.remote"={enabled=false}}';
  assert.ok(args.indexOf(quotedOverride) >= 0 && args.indexOf(quotedOverride) < args.indexOf('mcp_servers.node_repl.enabled=false'));
  for (const feature of ['computer_use', 'browser_use', 'memories', 'ultrafast_mode', 'fast_mode']) {
    assert.equal(args[args.indexOf(feature) - 1], '--disable');
  }
  assert.ok(args.includes('notify=[]'));
  const fastArgs = buildAppServerArgs({ role: 'worker', service_tier: 'fast' }, { codexHome });
  assert.ok(!fastArgs.includes('fast_mode'));
  assert.equal(fastArgs[fastArgs.indexOf('ultrafast_mode') - 1], '--disable');
  for (const feature of ['default_mode_request_user_input', 'request_permissions_tool']) {
    assert.equal(args[args.indexOf(feature) - 1], '--enable');
  }
  assert.ok(!args.includes('apps'));
  assert.ok(!args.some(arg => arg.includes('another-server')));

  const extra_config_json = JSON.stringify({ keepDesktopPlugins: true, disableApps: true, disabledMcps: ['another-server'] });
  const optIn = buildAppServerArgs({ role: 'worker', extra_config_json }, { codexHome });
  assert.equal(optIn[optIn.indexOf('apps') - 1], '--disable');
  assert.ok(!optIn.some(arg => /plugins|node_repl|computer_use|browser_use/.test(arg)));
  for (const id of [...namedKeys, 'another-server']) assert.ok(optIn.includes('mcp_servers.' + id + '.enabled=false'));
  assert.ok(optIn.includes(quotedOverride));

  const hubContext = { token: 'TOK-SECRET', runId: 'active' };
  for (const role of ['gm', 'manager']) {
    const args = buildAppServerArgs({ role }, { codexHome, hubContext });
    assert.ok(args.includes('mcp_servers.agent_hub.default_tools_approval_mode="approve"'));
    assert.ok(args.includes('mcp_servers.agent_hub.command=' + JSON.stringify(process.execPath)));
    assert.ok(args.some(arg => arg.startsWith('mcp_servers.agent_hub.args=') && arg.includes('mcp-server.mjs')));
    assert.ok(args.some(arg => arg.startsWith('mcp_servers.agent_hub.env_vars=') && arg.includes('AGENT_HUB_CALLER_RUN_ID')));
    assert.ok(!args.join(' ').includes(hubContext.token));
  }
  const workerArgs = buildAppServerArgs({ role: 'worker' }, { codexHome, hubContext });
  assert.ok(workerArgs.some(arg => arg.startsWith('mcp_servers.agent_hub.args=') && arg.includes('"--worker"')));
  assert.ok(!buildAppServerArgs({ role: 'worker' }, { codexHome }).some(arg => arg.includes('agent_hub')));
  assert.equal(readFileSync(configPath, 'utf8'), config);
});

test('Phase 7 streams Codex events and reuses the same process and thread on the second turn', async t => {
  const hub = await fixture(t);
  const agent = await hub.add({ model: 'model-test', service_tier: 'fast', effort: 'xhigh', permission_mode: 'readonly' });
  const first = await hub.send(agent, 'first');
  const saved = await hub.finished(first);
  const second = await hub.send(agent, 'delta-only');
  assert.equal((await hub.finished(second)).final_text, '你好 world');
  assert.deepEqual([saved.status, saved.final_text, saved.input_tokens, saved.output_tokens, saved.total_tokens],
    ['completed', '你好 world', 8, 2, 10]);
  const codexAgent = hub.db.getAgent(agent.id);
  assert.deepEqual([codexAgent.session_input_tokens, codexAgent.session_context_window], [8, 1000]);
  assert.deepEqual(normalizeUsage({ inputTokens: 12, outputTokens: 5, totalTokens: 17 }),
    { input_tokens: 12, output_tokens: 5, total_tokens: 17 });
  assert.deepEqual(normalizeUsage({ last: { input_tokens: 0, output_tokens: 4 } }),
    { input_tokens: 0, output_tokens: 4, total_tokens: 4 });

  const records = hub.wire().filter(entry => entry.direction === 'received');
  assert.deepEqual(records.map(entry => entry.message.method),
    ['initialize', 'initialized', 'thread/start', 'turn/start', 'turn/start']);
  assert.equal(new Set(records.map(entry => entry.pid)).size, 1);
  assert.deepEqual(records[0].message.params, {
    clientInfo: { name: 'agent_hub', title: 'Agent Hub', version: '0.2.0' }, capabilities: { experimentalApi: true },
  });
  const threadOptions = records[2].message.params;
  assert.deepEqual(threadOptions, {
    cwd: hub.cwd, model: 'model-test', serviceTier: 'fast', sandbox: 'read-only', approvalPolicy: 'on-request', approvalsReviewer: 'user',
  });
  const sessionId = hub.db.getAgent(agent.id).session_id;
  for (const [index, { message }] of records.slice(3).entries()) assert.deepEqual(message.params, {
    threadId: sessionId, cwd: hub.cwd, model: 'model-test', effort: 'xhigh', serviceTier: 'fast',
    approvalPolicy: 'on-request', disabledPluginIds: plugins,
    input: [{ type: 'text', text: ['first', 'delta-only'][index], text_elements: [] }],
  });
  const events = await hub.api(200, `/api/runs/${first.id}/events`);
  assert.deepEqual(events.map(event => event.type),
    ['status', 'session', 'tool_call', 'tool_result', 'thought', 'thought', 'text', 'text', 'final', 'status']);
  const textParts = events.filter(event => event.type === 'text').map(event => event.payload);
  assert.ok(textParts.every(part => part.delta === true));
  assert.equal(textParts.map(part => part.text).join(''), saved.final_text);
  assert.equal(events.find(event => event.type === 'thought').payload.delta, true);
  assert.match(readFileSync(saved.log_path, 'utf8'), /"method":"item\/agentMessage\/delta"/);
});

test('Phase 7 steers a live turn before the turn/start reply and forwards uploaded images', async t => {
  const hub = await fixture(t);
  const agent = await hub.add({ permission_mode: 'full' });
  const path = `/api/agents/${agent.id}/steer`;
  assert.equal((await hub.api(409, path, 'POST', { prompt: 'early' })).error, 'NOT_RUNNING');
  const { id: imageId } = await hub.api(201, '/api/uploads', 'POST', {
    name: 'screenshot.png', mime: 'image/png', dataBase64: 'iVBORw0KGgo=',
  });
  const run = await hub.send(agent, 'steering', { attachments: [{ id: imageId }] });
  await until(() => hub.scheduler.canSteer(agent.id));
  const start = hub.calls('turn/start')[0];
  assert.ok(hub.adapter.sessions.get(agent.id).pendingRpc.has(start.message.id));
  assert.equal(hub.calls('thread/start')[0].message.params.sandbox, 'danger-full-access');
  assert.equal(start.message.params.approvalPolicy, 'never');
  assert.equal(start.message.params.input[1].path, join(hub.cwd, 'uploads', imageId));
  assert.equal((await hub.api(200, '/api/agents')).find(row => row.id === agent.id).can_steer, true);
  assert.equal((await hub.api(400, path, 'POST', { prompt: 'fix', attachments: ['missing.png'] })).error, 'MISSING_ATTACHMENT');
  const event = await openEvents(t, hub, agent);
  assert.deepEqual(await hub.api(200, path, 'POST', { prompt: '改用这个', attachments: [imageId] }), { ok: true, runId: run.id });
  assert.deepEqual((await event('steer')).payload, { text: '改用这个', attachments: [imageId] });
  const { params } = hub.calls('turn/steer')[0].message;
  assert.deepEqual(params, {
    threadId: start.message.params.threadId, expectedTurnId: `${start.pid}-turn-1`,
    input: [{ type: 'text', text: '改用这个', text_elements: [] }, { type: 'localImage', path: join(hub.cwd, 'uploads', imageId) }],
  });
  assert.equal((await hub.finished(run)).status, 'completed');
  const saved = await hub.api(200, `/api/runs/${run.id}/events`);
  assert.ok(saved.some(record => record.type === 'steer'));
});

test('Phase 7 approvals and questions stay running until REST responses reach Codex over JSON-RPC', async t => {
  const hub = await fixture(t);
  const agent = await hub.add();
  const event = await openEvents(t, hub, agent);
  const run = await hub.send(agent, 'approvals');
  const choices = [
    ['command_approval', { decision: 'accept' }, { decision: 'accept' }],
    ['file_approval', { decision: 'acceptForSession' }, { decision: 'acceptForSession' }],
    ['permissions_approval', { scope: 'session', accept: true }, { scope: 'session', permissions: { network: { enabled: true } } }],
    ['mcp_elicitation', { action: 'accept', content: { choice: 'yes' } }, { action: 'accept', content: { choice: 'yes' }, _meta: null }],
    ['user_input', { answers: { choice: { answers: ['猫'] } } }, { answers: { choice: { answers: ['猫'] } } }],
    ['command_approval', { decision: 'decline' }, { decision: { denied: { rejection: 'Declined by user' } } }],
    ['file_approval', { decision: 'cancel' }, { decision: 'abort' }],
  ];
  for (const [index, [kind, response, expected]] of choices.entries()) {
    const required = (await event('interaction_required')).payload;
    assert.deepEqual([required.agent_id, required.agent_name, required.agent_role, required.agent_engine, required.run_id, required.kind],
      [agent.id, agent.name, agent.role, agent.engine, run.id, kind]);
    assert.ok(Number.isFinite(Date.parse(required.created_at)));
    assert.deepEqual(await hub.api(200, '/api/interactions'), [required]);
    assert.deepEqual(await hub.api(200, '/api/interactions?agentId=' + agent.id), [required]);
    assert.deepEqual(await hub.api(200, '/api/interactions?agentId=other'), []);
    assert.equal(hub.db.getRun(run.id).status, 'running');
    assert.equal((await hub.api(200, '/api/agents')).find(row => row.id === agent.id).pending_interactions, 1);
    const path = `/api/interactions/${required.id}/respond`;
    assert.equal((await hub.api(400, path, 'POST', {})).error, 'INVALID_INPUT');
    assert.deepEqual(await hub.api(200, path, 'POST', response), { id: required.id, status: 'resolved' });
    assert.deepEqual((await event('interaction_resolved')).payload, { id: required.id, kind });
    assert.equal((await hub.api(404, path, 'POST', response)).error, 'NOT_FOUND');
    const wire = await until(() => hub.wire().find(entry => entry.message?.id === 'ask-' + (index + 1)));
    assert.deepEqual(wire.message, { jsonrpc: '2.0', id: 'ask-' + (index + 1), result: expected });
  }
  assert.equal((await hub.finished(run)).status, 'completed');
  assert.deepEqual(await hub.api(200, '/api/interactions'), []);
  const persisted = await hub.api(200, `/api/runs/${run.id}/events`);
  assert.equal(persisted.filter(entry => entry.type === 'interaction_required').length, choices.length);
  assert.equal(persisted.filter(entry => entry.type === 'interaction_resolved').length, choices.length);
});

test('mcp_elicitation response forwards allowed session persist metadata only when permitted by request', async () => {
  const { buildInteractionResponse } = await import('../src/adapters/codex-app-server.mjs');
  assert.deepEqual(
    buildInteractionResponse(
      'mcpServer/elicitation/request',
      { _meta: { persist: ['session', 'always'] } },
      { action: 'accept', content: { ok: true }, _meta: { persist: 'session' } }
    ),
    { action: 'accept', content: { ok: true }, _meta: { persist: 'session' } }
  );
  assert.deepEqual(
    buildInteractionResponse(
      'mcpServer/elicitation/request',
      { _meta: { persist: ['session'] } },
      { action: 'accept', persist: 'always' }
    ),
    { action: 'accept', content: null, _meta: null }
  );
  assert.deepEqual(
    buildInteractionResponse(
      'mcpServer/elicitation/request',
      { _meta: { persist: ['session'] } },
      { action: 'decline', _meta: { persist: 'session' } }
    ),
    { action: 'decline', content: null, _meta: null }
  );
  // Cancelling a pending mcp_elicitation (response === null, e.g. during stop_agent) must return cancel without throwing.
  assert.deepEqual(
    buildInteractionResponse(
      'mcpServer/elicitation/request',
      { serverName: 'Cloudflare', mode: 'url', url: 'https://example.test/reauth' },
      null
    ),
    { action: 'cancel', content: null, _meta: null }
  );
});

test('stopping a Codex turn blocked on mcp_elicitation cancels cleanly instead of throwing 500', async t => {
  const hub = await fixture(t);
  const agent = await hub.add();
  const event = await openEvents(t, hub, agent);
  const run = await hub.send(agent, 'hold-elicitation');
  const required = (await event('interaction_required')).payload;
  assert.equal(required.kind, 'mcp_elicitation');

  const stopped = await hub.api(202, `/api/agents/${agent.id}/stop`, 'POST', {});
  assert.equal(stopped.status, 'stopped');
  assert.equal((await hub.api(200, '/api/agents')).find(a => a.id === agent.id).status, 'idle');
  assert.deepEqual(await hub.api(200, '/api/interactions'), []);
});

test('Phase 7 interrupt and stop-all dismiss pending requests and keep healthy Codex connections', async t => {
  const hub = await fixture(t);
  const agent = await hub.add();
  const event = await openEvents(t, hub, agent);
  const first = await hub.send(agent, 'hold');
  const { id } = (await event('interaction_required')).payload;
  assert.equal((await hub.api(202, `/api/agents/${agent.id}/stop`, 'POST')).status, 'stopped');
  assert.deepEqual((await event('interaction_resolved')).payload, { id, kind: 'command_approval', cancelled: true });
  const previousPid = hub.adapter.sessions.get(agent.id).child.pid;
  assert.equal((await hub.finished(first)).status, 'stopped');

  const second = await hub.send(agent, 'hold');
  const request = (await event('interaction_required')).payload;
  const queued = await hub.send(agent, 'queued', { queue: true });
  const peer = await hub.add();
  const peerRun = await hub.send(peer, 'hold');
  await until(() => hub.scheduler.listPendingInteractions(peer.id).length);
  const peerPid = hub.adapter.sessions.get(peer.id).child.pid;
  assert.notEqual(peerPid, previousPid);
  assert.deepEqual(await hub.api(200, '/api/stop-all', 'POST', {}), {
    stoppedRunning: 2, cancelledQueued: 1, total: 3, errors: [],
  });
  assert.deepEqual((await event('interaction_resolved')).payload, { id: request.id, kind: 'command_approval', cancelled: true });
  assert.deepEqual(await hub.api(200, '/api/interactions'), []);
  assert.equal((await hub.finished(second)).status, 'stopped');
  assert.equal((await hub.finished(queued)).status, 'stopped');
  assert.equal((await hub.finished(peerRun)).status, 'stopped');
  assert.deepEqual(new Set(hub.calls('turn/interrupt').map(({ message }) => message.params.turnId)),
    new Set([`${previousPid}-turn-1`, `${previousPid}-turn-2`, `${peerPid}-turn-1`]));
  assert.equal(hub.adapter.sessions.get(agent.id).child.pid, previousPid);
  assert.deepEqual(hub.wire().filter(entry => entry.message?.id?.toString().startsWith('ask-')).map(entry => entry.message.result),
    [{ decision: 'cancel' }, { decision: 'cancel' }, { decision: 'cancel' }]);
});

test('Phase 7 persistent MCP credentials resolve only to the currently active management run', async t => {
  const hub = await fixture(t);
  const manager = await hub.add({ role: 'manager' });
  const run = await hub.send(manager, 'hold');
  await until(() => hub.scheduler.listPendingInteractions(manager.id).length);
  const { context } = hub.wire().find(entry => entry.direction === 'launch');
  assert.equal(context.runId, 'active');
  assert.equal(context.callerId, manager.id);
  const headers = {
    'x-hub-caller-run-id': context.runId, 'x-hub-caller-id': context.callerId, 'x-hub-token': context.token,
  };
  const call = (status, name, args = {}, extraHeaders) =>
    hub.api(status, '/api/internal/mcp', 'POST', { name, arguments: args }, { ...headers, ...extraHeaders });
  assert.equal((await call(200, 'read_run', { runId: run.id })).run.status, 'running');
  assert.equal((await call(403, 'list_agents', {}, { 'x-hub-caller-run-id': run.id })).error, 'FORBIDDEN');
  assert.ok((await call(200, 'list_agents')).some(row => row.id === manager.id));
  await hub.api(202, `/api/agents/${manager.id}/stop`, 'POST');
  await hub.finished(run);
  assert.equal((await call(403, 'list_agents')).error, 'FORBIDDEN');
  const next = await hub.send(manager, 'hold');
  await until(() => hub.scheduler.listPendingInteractions(manager.id).length);
  assert.equal((await call(200, 'read_run', { runId: next.id })).run.status, 'running');
  assert.equal(hub.wire().filter(entry => entry.direction === 'launch').length, 1);
});

test('Phase 7 idle eviction resumes the saved thread, resets explicitly, and cleans every process on close', async t => {
  const hub = await fixture(t, { adapterOptions: { idleTimeoutMs: 250 } });
  const agent = await hub.add();
  const run = await hub.send(agent, 'first');
  await hub.finished(run);
  const old = hub.adapter.sessions.get(agent.id).child;
  await until(() => !hub.adapter.sessions.has(agent.id));
  assert.equal(old.exitCode, 0);
  const sessionId = hub.db.getAgent(agent.id).session_id;
  const next = await hub.send(agent, 'second');
  assert.equal((await hub.finished(next)).status, 'completed');
  const resumed = hub.calls('thread/resume')[0];
  assert.notEqual(resumed.pid, old.pid);
  assert.equal(resumed.message.params.threadId, sessionId);
  assert.equal(resumed.message.params.excludeTurns, true);
  assert.equal(resumed.message.params.sandbox, 'danger-full-access');

  const current = hub.adapter.sessions.get(agent.id).child;
  const row = await hub.api(200, `/api/agents/${agent.id}`, 'PATCH', { resetSession: true });
  assert.equal(row.session_id, null);
  assert.equal(current.exitCode, 0);
  const active = await hub.send(agent, 'hold');
  await until(() => hub.scheduler.listPendingInteractions(agent.id).length);
  assert.notEqual(hub.db.getAgent(agent.id).session_id, sessionId);
  const live = hub.adapter.sessions.get(agent.id).child;
  const event = hub.db.listEvents(active.id).find(entry => entry.type === 'interaction_required');
  assert.ok(event);
  await hub.close();
  assert.equal(hub.adapter.sessions.size, 0);
  assert.equal(live.exitCode, 0);
  assert.equal(hub.scheduler.activeRuns.size, 0);
  assert.deepEqual(hub.scheduler.listPendingInteractions(), []);
});

test('Phase 7 configuration changes rebuild the session at the next turn and deletion evicts it', async t => {
  const hub = await fixture(t);
  const agent = await hub.add();
  const run = await hub.send(agent, 'hold');
  await until(() => hub.scheduler.listPendingInteractions(agent.id).length);
  const old = hub.adapter.sessions.get(agent.id).child;
  const path = `/api/agents/${agent.id}`;
  for (const extra_config_json of [{ disableApps: 'true' }, { keepDesktopPlugins: 1 }, { disabledMcps: [1] }]) {
    assert.equal((await hub.api(400, path, 'PATCH', { extra_config_json })).error, 'INVALID_INPUT');
  }
  const extra_config_json = { disableApps: true, keepDesktopPlugins: true, disabledMcps: ['example-1'] };
  await hub.api(200, path, 'PATCH', { extra_config_json, permission_mode: 'auto' });
  assert.equal(old.exitCode, null);
  await hub.api(202, path + '/stop', 'POST');
  await hub.finished(run);
  await hub.finished(await hub.send(agent, 'second'));
  const session = hub.adapter.sessions.get(agent.id);
  assert.notEqual(session.child.pid, old.pid);
  assert.equal(old.exitCode, 0);
  const args = hub.wire().find(entry => entry.pid === session.child.pid && entry.direction === 'launch').args;
  assert.ok(args.includes('mcp_servers.example-1.enabled=false'));
  assert.equal(args[args.indexOf('apps') - 1], '--disable');
  const { params } = hub.calls('thread/resume')[0].message;
  assert.deepEqual([params.sandbox, params.approvalPolicy], ['danger-full-access', 'on-request']);
  assert.equal(hub.calls('turn/start').at(-1).message.params.disabledPluginIds, undefined);
  await hub.api(204, path, 'DELETE');
  assert.equal(session.child.exitCode, 0);
  assert.equal(hub.adapter.sessions.has(agent.id), false);
});

test('Phase 7 releases requests on completion and surfaces resume and turn failures', async t => {
  const hub = await fixture(t);
  const agent = await hub.add();
  const run = await hub.send(agent, 'finish-with-pending');
  const [pending] = await until(() => {
    const pending = hub.scheduler.listPendingInteractions(agent.id);
    return pending.length && pending;
  });
  await hub.api(200, `/api/agents/${agent.id}/steer`, 'POST', { prompt: 'finish now' });
  assert.equal((await hub.finished(run)).status, 'completed');
  assert.deepEqual(hub.scheduler.listPendingInteractions(), []);
  const resolved = hub.db.listEvents(run.id).find(entry => entry.type === 'interaction_resolved');
  assert.deepEqual(JSON.parse(resolved.payload_json), { id: pending.id, kind: pending.kind, cancelled: true });

  const failed = await hub.finished(await hub.send(agent, 'fail'));
  assert.deepEqual([failed.status, failed.error_message], ['failed', 'provider unavailable']);
  hub.db.updateAgent(agent.id, { session_id: 'missing-thread' });
  const missing = await hub.finished(await hub.send(agent, 'resume'));
  assert.deepEqual([missing.status, missing.error_message], ['failed', 'thread/resume: thread file missing']);
  assert.equal(hub.calls('thread/start').length, 1);
  assert.equal(hub.calls('turn/start').length, 2);
});

test('Phase 7 stop kills a stuck app-server when turn/completed never arrives', async t => {
  const hub = await fixture(t, { adapterOptions: { interruptTimeoutMs: 80 } });
  const agent = await hub.add();
  const run = await hub.send(agent, 'stubborn');
  await until(() => hub.scheduler.listPendingInteractions(agent.id).length);
  const { child } = hub.adapter.sessions.get(agent.id);
  const closed = once(child, 'close');
  await hub.api(202, `/api/agents/${agent.id}/stop`, 'POST');
  assert.equal((await hub.finished(run)).status, 'stopped');
  const [code, signal] = await closed;
  assert.ok(code || signal);
  assert.equal(hub.adapter.sessions.has(agent.id), false);
  assert.equal(hub.calls('turn/interrupt').length, 1);
});

test('Phase 7 isolates CODEX_HOME from desktop AGENTS.md/memories and copies only the resumed rollout', async t => {
  const sourceHome = scratch(t);
  const isolatedHome = join(scratch(t), 'codex-home');
  writeFileSync(join(sourceHome, 'auth.json'), '{"token":"old"}');
  writeFileSync(join(sourceHome, 'config.toml'), 'service_tier = "ultrafast"\n[mcp_servers.codex-thread-control]\ncommand = "x"\n');
  writeFileSync(join(sourceHome, 'models_cache.json'), '{"models":[]}');
  writeFileSync(join(sourceHome, 'AGENTS.md'), '# Desktop global rules that must not leak');
  writeFileSync(join(sourceHome, 'AGENTS.override.md'), '# Desktop override');
  mkdirSync(join(sourceHome, 'memories'), { recursive: true });
  writeFileSync(join(sourceHome, 'memories', 'MEMORY.md'), 'desktop memory');
  mkdirSync(join(sourceHome, 'sessions', '2026', '11', '29'), { recursive: true });
  const targetSession = '01a22517-78fa-72a3-9766-9693b9783e10';
  const otherSession = '01a22517-0000-0000-0000-000000000000';
  writeFileSync(join(sourceHome, 'sessions', '2026', '11', '29', `rollout-2026-11-29-${targetSession}.jsonl`), '{"id":"target"}\n');
  writeFileSync(join(sourceHome, 'sessions', '2026', '11', '29', `rollout-2026-11-29-${otherSession}.jsonl`), '{"id":"other"}\n');

  prepareIsolatedCodexHome(sourceHome, isolatedHome, targetSession);
  assert.equal(readFileSync(join(isolatedHome, 'auth.json'), 'utf8'), '{"token":"old"}');
  assert.ok(existsSync(join(isolatedHome, 'config.toml')));
  assert.ok(existsSync(join(isolatedHome, 'models_cache.json')));
  assert.equal(existsSync(join(isolatedHome, 'AGENTS.md')), false);
  assert.equal(existsSync(join(isolatedHome, 'AGENTS.override.md')), false);
  assert.equal(existsSync(join(isolatedHome, 'memories')), false);
  assert.equal(existsSync(join(isolatedHome, 'sessions', '2026', '11', '29', `rollout-2026-11-29-${targetSession}.jsonl`)), true);
  assert.equal(existsSync(join(isolatedHome, 'sessions', '2026', '11', '29', `rollout-2026-11-29-${otherSession}.jsonl`)), false);

  // Newer refreshed token inside isolatedHome must not be overwritten by older desktop auth.json.
  const future = new Date(Date.now() + 60_000);
  writeFileSync(join(isolatedHome, 'auth.json'), '{"token":"refreshed-in-isolated"}');
  utimesSync(join(isolatedHome, 'auth.json'), future, future);
  prepareIsolatedCodexHome(sourceHome, isolatedHome);
  assert.equal(readFileSync(join(isolatedHome, 'auth.json'), 'utf8'), '{"token":"refreshed-in-isolated"}');

  // End-to-end launch passes CODEX_HOME=isolatedHome while reading thread-control MCPs from sourceHome.
  const hub = await fixture(t, { adapterOptions: { codexHome: sourceHome, isolatedCodexHome: isolatedHome } });
  const agent = await hub.add();
  const run = await hub.send(agent, 'hello');
  assert.equal((await hub.finished(run)).status, 'completed');
  const launch = hub.wire().find(entry => entry.direction === 'launch');
  assert.equal(launch.codexHome, isolatedHome);
  assert.ok(launch.args.includes('mcp_servers.codex-thread-control.enabled=false'));
});

test('Phase 7 session shutdown bounds orphaned stdio handles and never wedges subsequent turns', async t => {
  const hub = await fixture(t, { adapterOptions: { shutdownTimeoutMs: 60 } });
  const agent = await hub.add();
  const first = await hub.send(agent, 'first');
  assert.equal((await hub.finished(first)).status, 'completed');

  // Simulate Windows orphaned grandchild keeping stdio handles open so session.closed never resolves.
  const wedged = hub.adapter.sessions.get(agent.id);
  assert.ok(wedged);
  wedged.closed = new Promise(() => {});

  // Resetting session (like handoff completion) forces #shutdown(wedged) on the next turn.
  hub.db.updateAgent(agent.id, { session_id: null });
  const second = await hub.send(agent, 'second-after-wedged-shutdown');
  const done = await hub.finished(second);
  assert.equal(done.status, 'completed');
  assert.notEqual(hub.adapter.sessions.get(agent.id), wedged);
});
