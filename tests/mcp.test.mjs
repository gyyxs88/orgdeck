import assert from 'node:assert/strict';
import test from 'node:test';
import { testHub, until } from './fixtures/hub.mjs';
import { client, turn } from './fixtures/mcp.mjs';

function expectDenied(result) {
  assert.deepEqual([result.isError, result.value.status, result.value.error], [true, 403, 'FORBIDDEN']);
}

test('stdio MCP handshake and original tools work through the HTTP service', { timeout: 10000 }, async t => {
  const hub = await testHub(t);
  const [gm] = hub.db.listAgents();
  const { context, run } = await turn(hub, gm);
  assert.match(context.token, /^[0-9a-f]{64}$/);
  assert.equal(context.url, hub.url);
  assert.equal(context.runId, run.id);
  const mcp = client(t, context);
  const init = await mcp.request('initialize', {
    protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test-client', version: '0.1' },
  });
  assert.equal(init.protocolVersion, '2025-03-26');
  assert.equal(init.serverInfo.name, 'agent_hub');
  assert.deepEqual(init.capabilities, { tools: {} });
  assert.match(init.instructions, /禁止轮询等待.*自动回调/);
  mcp.notify('notifications/initialized');
  assert.deepEqual(await mcp.request('ping'), {});
  const { tools } = await mcp.request('tools/list');
  for (const name of [
    'list_agents', 'create_agent', 'send_task', 'read_agent', 'stop_agent', 'update_agent',
  ]) assert.ok(tools.some(tool => tool.name === name), name);
  assert.ok(tools.every(tool => tool.inputSchema.type === 'object'));
  assert.deepEqual(tools.find(tool => tool.name === 'create_agent').inputSchema.properties.engine.enum,
    ['agy', 'codex', 'claude', 'opencode', 'opencode-ssh']);

  const created = await mcp.tool('create_agent', {
    name: '测试经理', role: 'manager', cwd: hub.cwd, engine: 'agy', model: 'example', pinned: true,
  });
  const manager = created.value;
  assert.equal(created.isError, false);
  assert.deepEqual([manager.parent_agent_id, manager.auto_report_to], [gm.id, gm.id]);
  const listed = (await mcp.tool('list_agents')).value;
  assert.deepEqual(new Set(listed.map(agent => agent.id)), new Set([gm.id, manager.id]));
  assert.deepEqual(Object.keys(listed[0]), [
    'id', 'name', 'role', 'engine', 'cwd', 'model', 'effort', 'permission_mode', 'status',
    'auto_report_to', 'parent_agent_id', 'last_error',
    'session_turns', 'session_input_tokens', 'session_context_window', 'handoff_updated_at',
  ]);

  const args = { agentId: manager.id, prompt: '长'.repeat(1200), idempotencyKey: 'dispatch-1' };
  const sent = await mcp.tool('send_task', args);
  assert.equal(sent.isError, false);
  assert.deepEqual(sent.value, { runId: sent.value.runId, status: 'running', duplicate: false });
  assert.deepEqual((await mcp.tool('send_task', args)).value, { ...sent.value, duplicate: true });
  const queued = (await mcp.tool('send_task', { agentId: manager.id, prompt: 'next', queue: true })).value;
  assert.equal(queued.status, 'queued');
  const dispatched = hub.db.getRun(sent.value.runId);
  assert.deepEqual([dispatched.source, dispatched.parent_run_id, dispatched.chain_depth], ['gm', run.id, 1]);

  const read = (await mcp.tool('read_agent', { agentId: manager.id })).value;
  assert.equal(read.agent.id, manager.id);
  assert.deepEqual(read.recentRuns.map(r => r.runId), [queued.runId, dispatched.id]);
  assert.equal(read.recentRuns[1].prompt, '长'.repeat(1000) + '…');
  assert.ok(read.recentRuns[1].log_path.endsWith('.jsonl'));
  assert.deepEqual(Object.keys(read.recentRuns[1]), [
    'runId', 'source', 'status', 'prompt', 'final_text', 'error_message', 'log_path',
  ]);

  assert.equal((await mcp.tool('update_agent', { agentId: manager.id, auto_report_to: null, model: 'updated' })).value.model, 'updated');
  assert.equal((await mcp.tool('stop_agent', { agentId: manager.id })).value.runId, dispatched.id);
  assert.ok(hub.scheduler.activeRuns.get(manager.id).stopping);
  hub.finish(manager.id);
  await until(() => hub.turns.get(manager.id));
  assert.equal(hub.db.getRun(dispatched.id).status, 'stopped');
  hub.finish(manager.id);
  await until(() => hub.db.getRun(queued.runId).status === 'completed');
  for (let i = 0; i < 20; i++) hub.db.createRun({ agent_id: manager.id, prompt: 'old', status: 'completed' });
  assert.equal((await mcp.tool('read_agent', { agentId: manager.id })).value.recentRuns.length, 5);
  assert.equal((await mcp.tool('read_agent', { agentId: manager.id, recentRuns: 35 })).value.recentRuns.length, 20);
  const archived = (await mcp.tool('update_agent', { agentId: manager.id, resetSession: true, archived: true })).value;
  assert.deepEqual([archived.archived, archived.session_id, archived.auto_report_to], [1, null, null]);
  assert.equal((await mcp.tool('list_agents')).value.length, 1);
  assert.equal((await mcp.tool('list_agents', { includeArchived: true })).value.length, 2);
});

test('stdio MCP can create and reconfigure an SSH worker through the same validation as REST', async t => {
  const hub = await testHub(t);
  const [gm] = hub.db.listAgents();
  const mcp = client(t, (await turn(hub, gm)).context);
  const args = { name: 'SSH worker', role: 'worker', engine: 'opencode-ssh', cwd: '/srv/project' };
  const missing = await mcp.tool('create_agent', args);
  assert.equal(missing.value.status, 400);
  const created = await mcp.tool('create_agent', { ...args, extra_config_json: { sshHost: 'server-one' } });
  assert.equal(created.isError, false);
  const { id: agentId, extra_config_json, auto_report_to } = created.value;
  assert.equal(auto_report_to, gm.id);
  assert.deepEqual(JSON.parse(extra_config_json), { sshHost: 'server-one' });
  const invalid = await mcp.tool('update_agent', { agentId, extra_config_json: { sshHost: 'one; bad' } });
  assert.equal(invalid.value.status, 400);
  const updated = await mcp.tool('update_agent', { agentId, cwd: '/opt/project',
    extra_config_json: { sshHost: 'server-two', remoteBin: '/usr/local/bin/opencode' } });
  assert.equal(updated.isError, false);
  assert.equal(updated.value.cwd, '/opt/project');
  assert.deepEqual(JSON.parse(updated.value.extra_config_json), {
    sshHost: 'server-two', remoteBin: '/usr/local/bin/opencode',
  });
});

test('internal credentials are local and active, and hierarchy is enforced by the service', { timeout: 10000 }, async t => {
  const hub = await testHub(t);
  const [gm] = hub.db.listAgents();
  const make = (role, fields = {}) => hub.db.createAgent({ cwd: hub.cwd, engine: 'agy', role, name: role, ...fields });
  const otherGm = make('gm');
  const manager = make('manager', { parent_agent_id: gm.id });
  const peer = make('manager');
  const worker = make('worker', { parent_agent_id: manager.id });
  const otherWorker = make('worker', { parent_agent_id: peer.id });
  const gmTurn = await turn(hub, gm);
  const managerTurn = await turn(hub, manager);
  const workerTurn = await turn(hub, worker);
  assert.equal(workerTurn.context.role, 'worker');
  assert.notEqual(managerTurn.context.token, gmTurn.context.token);
  const gmMcp = client(t, gmTurn.context);
  const managerMcp = client(t, managerTurn.context);
  const badMcp = client(t, { ...gmTurn.context, token: 'f'.repeat(64) });
  const mismatchedMcp = client(t, { ...gmTurn.context, callerId: manager.id });
  const impersonatingMcp = client(t, { ...managerTurn.context, callerId: gm.id, runId: gmTurn.run.id });
  const workerMcp = client(t, hub.scheduler.getHubContext(worker, workerTurn.run));
  expectDenied(await badMcp.tool('list_agents'));
  expectDenied(await mismatchedMcp.tool('list_agents'));
  expectDenied(await impersonatingMcp.tool('list_agents'));
  expectDenied(await workerMcp.tool('list_agents'));
  assert.equal((await fetch(hub.url + '/api/internal/mcp', { method: 'POST' })).status, 403);
  assert.equal((await fetch(hub.url + '/api/agents', { headers: { 'x-hub-token': gmTurn.context.token } })).status, 403);
  expectDenied(await gmMcp.tool('send_task', { agentId: gm.id, prompt: 'no' }));
  expectDenied(await gmMcp.tool('update_agent', { agentId: otherGm.id, name: 'no' }));
  expectDenied(await gmMcp.tool('create_agent', { cwd: hub.cwd, engine: 'agy', name: 'no', role: 'gm' }));

  assert.deepEqual((await managerMcp.tool('list_agents')).value.map(agent => agent.id), [manager.id, worker.id]);
  assert.equal((await managerMcp.tool('read_agent', { agentId: manager.id })).value.agent.id, manager.id);
  for (const agent of [gm, peer, otherWorker]) {
    for (const action of ['read_agent', 'send_task', 'stop_agent', 'update_agent']) {
      expectDenied(await managerMcp.tool(action, { agentId: agent.id }));
    }
  }
  const create = { name: '新员工', engine: 'codex', cwd: hub.cwd };
  expectDenied(await managerMcp.tool('create_agent', { ...create, role: 'gm' }));
  expectDenied(await managerMcp.tool('create_agent', { ...create, role: 'worker', parent_agent_id: peer.id }));
  expectDenied(await managerMcp.tool('update_agent', { agentId: worker.id, auto_report_to: gm.id }));
  const subManager = (await managerMcp.tool('create_agent', { ...create, name: '子主管', role: 'manager' })).value;
  assert.deepEqual([subManager.role, subManager.parent_agent_id, subManager.auto_report_to], ['manager', manager.id, manager.id]);
  const created = (await managerMcp.tool('create_agent', { ...create, role: 'worker' })).value;
  assert.deepEqual([created.role, created.parent_agent_id, created.auto_report_to], ['worker', manager.id, manager.id]);
  const dispatched = (await managerMcp.tool('send_task', { agentId: created.id, prompt: 'do' })).value;
  const stored = hub.db.getRun(dispatched.runId);
  assert.deepEqual([stored.source, stored.chain_depth, stored.parent_run_id], ['manager', 1, managerTurn.run.id]);
  assert.equal((await managerMcp.tool('update_agent', { agentId: worker.id, effort: 'low' })).value.effort, 'low');
  hub.finish(gm.id);
  await until(() => hub.db.getRun(gmTurn.run.id).status === 'completed');
  expectDenied(await gmMcp.tool('list_agents'));
});

test('MCP dispatch stops when the configured automatic chain gets too deep', { timeout: 10000 }, async t => {
  const previous = process.env.AGENT_HUB_MAX_CHAIN_DEPTH;
  process.env.AGENT_HUB_MAX_CHAIN_DEPTH = '0';
  let hub;
  try {
    hub = await testHub(t);
  } finally {
    if (previous === undefined) delete process.env.AGENT_HUB_MAX_CHAIN_DEPTH;
    else process.env.AGENT_HUB_MAX_CHAIN_DEPTH = previous;
  }
  const [gm] = hub.db.listAgents();
  const manager = hub.db.createAgent({ cwd: hub.cwd, engine: 'agy', role: 'manager', name: 'manager' });
  const { context, run } = await turn(hub, gm);
  assert.equal(run.chain_depth, 0);
  assert.equal(run.parent_run_id, null);
  const result = await client(t, context).tool('send_task', { agentId: manager.id, prompt: 'blocked' });
  assert.deepEqual([result.isError, result.value.status, result.value.error], [true, 409, 'CHAIN_DEPTH_EXCEEDED']);
  assert.match(result.value.message, /1 超过上限 0/);
  assert.deepEqual(hub.db.listRuns(manager.id), []);
});
