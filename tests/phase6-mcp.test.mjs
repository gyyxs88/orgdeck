import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { createEngineOptions } from '../src/engine-options.mjs';
import { testHub, until } from './fixtures/hub.mjs';
import { client, turn } from './fixtures/mcp.mjs';

const engines = ['agy', 'codex', 'claude', 'opencode', 'opencode-ssh'];

function agent(hub, fields) {
  return hub.db.createAgent({ name: 'Fixture agent', engine: 'agy', role: 'worker', cwd: hub.cwd, ...fields });
}

async function connect(t, hub, caller, options) {
  const { context, run } = await turn(hub, caller, options);
  const mcp = client(t, context);
  return {
    run,
    async call(name, args = {}) {
      const { isError, value } = await mcp.tool(name, args);
      assert.equal(isError, false, JSON.stringify(value));
      return value;
    },
    async expectError(name, args, status, code) {
      const { isError, value } = await mcp.tool(name, args);
      assert.deepEqual([isError, value.status, value.error], [true, status, code], name);
      return value;
    },
  };
}

test('Phase 6 tools/list advertises the new tools and their input schemas', async t => {
  const { tools } = await client(t, {}).request('tools/list');
  const schemas = new Map(tools.map(tool => [tool.name, tool.inputSchema]));
  const create = schemas.get('create_agent');
  const update = schemas.get('update_agent');
  assert.deepEqual(update.properties.engine, { enum: engines });
  assert.ok(!update.required.includes('engine'));
  for (const schema of [create, update]) {
    assert.deepEqual(schema.properties.parent_agent_id.type, ['string', 'null']);
    assert.ok(!schema.required.includes('parent_agent_id'));
    assert.equal(schema.properties.require_approval.type, 'boolean');
  }

  const scheduleFields = {
    agentId: 'string', name: 'string', cron_expr: 'string', run_at: 'string',
    delay_seconds: 'integer', one_shot: 'boolean', prompt: 'string', enabled: 'boolean', session_mode: undefined,
    check_command: ['string', 'null'], check_cwd: ['string', 'null'], check_timeout_sec: 'integer', notify_on_output: 'boolean',
  };
  const expected = [
    ['delete_agent', { agentId: 'string' }, ['agentId']],
    ['list_engine_options', { refresh: 'boolean' }, []],
    ['list_ssh_hosts', {}, []],
    ['list_schedules', { agentId: 'string' }, []],
    ['create_schedule', scheduleFields, ['agentId', 'name']],
    ['update_schedule', { scheduleId: 'string', ...scheduleFields }, ['scheduleId']],
    ['delete_schedule', { scheduleId: 'string' }, ['scheduleId']],
    ['run_schedule', { scheduleId: 'string' }, ['scheduleId']],
    ['search_history', {
      query: 'string', agentId: 'string', source: 'string', status: 'string',
      since: 'string', until: 'string', includeEvents: 'boolean', limit: 'integer', offset: 'integer',
    }, []],
    ['read_run', {
      runId: 'string', includeEvents: 'boolean', eventOffset: 'integer', eventLimit: 'integer', eventTypes: 'array',
    }, ['runId']],
    ['retry_run', { runId: 'string', queue: 'boolean' }, ['runId']],
  ];
  for (const [name, properties, required] of expected) {
    const schema = schemas.get(name);
    assert.ok(schema, name);
    assert.equal(schema.type, 'object', name);
    assert.equal(schema.additionalProperties, false, name);
    assert.deepEqual(Object.fromEntries(Object.entries(schema.properties).map(([key, field]) => [key, field.type])),
      properties, name);
    assert.deepEqual(schema.required, required, name);
  }
});

test('GM can switch an idle agent engine, reset its session and toggle approval', async t => {
  const hub = await testHub(t);
  const [gm] = hub.db.listAgents();
  const worker = agent(hub, { session_id: 'old-session' });
  const mcp = await connect(t, hub, gm);
  const agentId = worker.id;
  const active = await turn(hub, worker);
  await mcp.expectError('update_agent', { agentId, engine: 'claude' }, 409, 'BUSY');
  assert.equal(hub.db.getAgent(agentId).engine, 'agy');
  hub.finish(agentId);
  await until(() => hub.db.getRun(active.run.id).status === 'completed');
  assert.equal(hub.db.getAgent(agentId).session_id, 'old-session');

  const local = await mcp.call('update_agent', { agentId, engine: 'claude', require_approval: true });
  assert.deepEqual([local.engine, local.session_id, local.require_approval], ['claude', null, 1]);
  assert.equal((await mcp.call('update_agent', { agentId, require_approval: false })).require_approval, 0);

  hub.db.updateAgent(agentId, { session_id: 'claude-session' });
  const remote = { agentId, engine: 'opencode-ssh', cwd: '/workspace/phase6-fixture' };
  await mcp.expectError('update_agent', remote, 400, 'INVALID_INPUT');
  await mcp.expectError('update_agent', { ...remote, extra_config_json: { sshHost: 'invalid alias' } }, 400, 'INVALID_INPUT');
  await mcp.expectError('update_agent', { ...remote, cwd: 'relative', extra_config_json: { sshHost: 'fixture' } },
    400, 'INVALID_INPUT');
  assert.equal(hub.db.getAgent(agentId).session_id, 'claude-session');
  const ssh = await mcp.call('update_agent', { ...remote, extra_config_json: { sshHost: 'fixture' } });
  assert.deepEqual([ssh.engine, ssh.cwd, ssh.session_id, JSON.parse(ssh.extra_config_json)],
    ['opencode-ssh', remote.cwd, null, { sshHost: 'fixture' }]);
  const switchedBack = await mcp.call('update_agent', { agentId, engine: 'codex', cwd: hub.cwd });
  assert.deepEqual([switchedBack.engine, switchedBack.cwd], ['codex', hub.cwd]);
});

test('GM can assign reporting on creation and only GM can reparent across managers', async t => {
  const hub = await testHub(t);
  const [gm] = hub.db.listAgents();
  const gmMcp = await connect(t, hub, gm);
  const fields = { name: 'New agent', engine: 'agy', cwd: hub.cwd };
  const manager = await gmMcp.call('create_agent', { ...fields, role: 'manager' });
  assert.deepEqual([manager.parent_agent_id, manager.auto_report_to], [gm.id, gm.id]);
  const peer = agent(hub, { role: 'manager', parent_agent_id: gm.id });
  const workerFields = { ...fields, role: 'worker' };
  const worker = await gmMcp.call('create_agent', { ...workerFields, parent_agent_id: manager.id });
  assert.deepEqual([worker.parent_agent_id, worker.auto_report_to], [manager.id, manager.id]);
  const detached = await gmMcp.call('create_agent', { ...workerFields, parent_agent_id: null });
  assert.deepEqual([detached.parent_agent_id, detached.auto_report_to], [null, gm.id]);
  const silent = await gmMcp.call('create_agent', { ...workerFields, parent_agent_id: manager.id, auto_report_to: null });
  assert.deepEqual([silent.parent_agent_id, silent.auto_report_to], [manager.id, null]);
  await gmMcp.expectError('create_agent', { ...workerFields, parent_agent_id: worker.id }, 400, 'INVALID_PARENT');
  const subManager = await gmMcp.call('create_agent', { ...fields, role: 'manager', parent_agent_id: peer.id });
  assert.deepEqual([subManager.parent_agent_id, subManager.auto_report_to], [peer.id, peer.id]);
  await gmMcp.expectError('create_agent', { ...fields, role: 'manager', parent_agent_id: worker.id }, 400, 'INVALID_PARENT');
  await gmMcp.expectError('create_agent', { ...workerFields, parent_agent_id: 'missing' }, 400, 'INVALID_PARENT');
  await gmMcp.expectError('create_agent', { ...fields, role: 'gm' }, 403, 'FORBIDDEN');

  const managerMcp = await connect(t, hub, manager);
  const own = await managerMcp.call('create_agent', { ...workerFields, parent_agent_id: manager.id });
  assert.deepEqual([own.parent_agent_id, own.auto_report_to], [manager.id, manager.id]);
  for (const parent_agent_id of [peer.id, gm.id, null]) {
    await managerMcp.expectError('create_agent', { ...workerFields, parent_agent_id }, 403, 'FORBIDDEN');
    await managerMcp.expectError('update_agent', { agentId: worker.id, parent_agent_id }, 403, 'FORBIDDEN');
  }
  const kept = await managerMcp.call('update_agent', { agentId: worker.id, parent_agent_id: manager.id });
  assert.equal(kept.parent_agent_id, manager.id);
  const moved = await gmMcp.call('update_agent', { agentId: worker.id, parent_agent_id: peer.id });
  assert.equal(moved.parent_agent_id, peer.id);
  await managerMcp.expectError('update_agent', { agentId: worker.id, name: 'Former subordinate' }, 403, 'FORBIDDEN');
});

test('delete_agent honors the hierarchy and blocks deletion while a turn is running', async t => {
  const hub = await testHub(t);
  const [gm] = hub.db.listAgents();
  const otherGm = agent(hub, { role: 'gm' });
  const manager = agent(hub, { role: 'manager', parent_agent_id: gm.id });
  const peer = agent(hub, { role: 'manager', parent_agent_id: gm.id });
  const own = agent(hub, { parent_agent_id: manager.id });
  const outsider = agent(hub, { parent_agent_id: peer.id });
  const gmMcp = await connect(t, hub, gm);
  const managerMcp = await connect(t, hub, manager);

  for (const id of [gm.id, otherGm.id]) {
    await gmMcp.expectError('delete_agent', { agentId: id }, 403, 'FORBIDDEN');
  }
  for (const id of [manager.id, gm.id, peer.id, outsider.id]) {
    await managerMcp.expectError('delete_agent', { agentId: id }, 403, 'FORBIDDEN');
  }
  const { run } = await turn(hub, own);
  for (const mcp of [gmMcp, managerMcp]) {
    await mcp.expectError('delete_agent', { agentId: own.id }, 409, 'BUSY');
  }
  hub.finish(own.id);
  await until(() => hub.db.getRun(run.id).status === 'completed');
  assert.deepEqual(await managerMcp.call('delete_agent', { agentId: own.id }), { deleted: true, agentId: own.id });
  await managerMcp.expectError('delete_agent', { agentId: own.id }, 404, 'NOT_FOUND');
  for (const id of [outsider.id, peer.id]) {
    assert.deepEqual(await gmMcp.call('delete_agent', { agentId: id }), { deleted: true, agentId: id });
    assert.equal(hub.db.getAgent(id), undefined);
  }
});

test('MCP engine options return five catalogs with refresh and SSH hosts return aliases', async t => {
  const home = mkdtempSync(join(tmpdir(), 'agent-hub-phase6-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, '.ssh'));
  writeFileSync(join(home, '.ssh', 'config'), 'Host fixture\n  HostName server.example\n  User developer\nHost *\n');
  let loads = 0;
  const engineOptions = createEngineOptions({
    codexDir: home, claudeDir: home, loadAgy: () => `fixture-${++loads}\tFixture\n`,
    loadOpenCode: () => 'fixture/model\n',
  });
  const hub = await testHub(t, { sshHome: home, engineOptions });
  const [gm] = hub.db.listAgents();
  const mcp = await connect(t, hub, gm);
  const first = await mcp.call('list_engine_options');
  assert.deepEqual(Object.keys(first), engines);
  for (const options of Object.values(first)) {
    assert.ok(options.models.length > 0);
    assert.ok(options.models.every(model => typeof model.id === 'string' && typeof model.label === 'string'));
    assert.ok(options.efforts.includes('high'));
    assert.ok(Array.isArray(options.serviceTiers));
    assert.equal(typeof options.supportsServiceTier, 'boolean');
  }
  assert.deepEqual(first.codex.serviceTiers.map(tier => tier.id), ['fast', 'ultrafast']);
  assert.deepEqual(first['opencode-ssh'].models, [{ id: 'fixture/model', label: 'fixture/model' }]);
  assert.deepEqual(await mcp.call('list_engine_options', { refresh: false }), first);
  await mcp.expectError('list_engine_options', { refresh: 'true' }, 400, 'INVALID_INPUT');
  assert.equal(loads, 1);
  assert.equal((await mcp.call('list_engine_options', { refresh: true })).agy.models[0].id, 'fixture-2');
  assert.deepEqual(await mcp.call('list_ssh_hosts'), { hosts: [{ alias: 'fixture', hostName: 'server.example', user: 'developer' }] });
});

test('MCP schedules support CRUD and manual runs with current owner and new owner checks', async t => {
  const hub = await testHub(t, { enableCron: false });
  const [gm] = hub.db.listAgents();
  const otherGm = agent(hub, { role: 'gm' });
  const manager = agent(hub, { role: 'manager', parent_agent_id: gm.id });
  const peer = agent(hub, { role: 'manager', parent_agent_id: gm.id });
  const worker = agent(hub, { parent_agent_id: manager.id });
  const gmMcp = await connect(t, hub, gm);
  const managerMcp = await connect(t, hub, manager);
  const fields = { name: 'Daily check', cron_expr: '@daily', prompt: 'Check status' };
  const other = hub.db.createSchedule({ ...fields, agent_id: otherGm.id });
  const gmOwn = await gmMcp.call('create_schedule', { ...fields, agentId: gm.id });
  const managerOwn = await managerMcp.call('create_schedule', { ...fields, agentId: manager.id });
  const outside = await gmMcp.call('create_schedule', { ...fields, agentId: peer.id });
  const own = await managerMcp.call('create_schedule', { ...fields, agentId: worker.id });
  const scheduleId = own.id;
  assert.deepEqual([own.agent_id, own.enabled, own.cron_expr], [worker.id, 1, '@daily']);
  assert.ok(Date.parse(own.next_run_at) > Date.now());
  const ids = async (mcp, args) => (await mcp.call('list_schedules', args)).map(schedule => schedule.id);
  assert.deepEqual(await ids(gmMcp), [gmOwn.id, managerOwn.id, outside.id, own.id]);
  assert.deepEqual(await ids(managerMcp), [managerOwn.id, own.id]);
  assert.deepEqual(await ids(managerMcp, { agentId: worker.id }), [own.id]);
  assert.deepEqual(await ids(gmMcp, { agentId: gm.id }), [gmOwn.id]);

  for (const [mcp, id] of [[gmMcp, otherGm.id], [managerMcp, gm.id], [managerMcp, peer.id]]) {
    await mcp.expectError('list_schedules', { agentId: id }, 403, 'FORBIDDEN');
    await mcp.expectError('create_schedule', { ...fields, agentId: id }, 403, 'FORBIDDEN');
    await mcp.expectError('update_schedule', { scheduleId, agentId: id }, 403, 'FORBIDDEN');
  }
  for (const name of ['update_schedule', 'delete_schedule', 'run_schedule']) {
    await gmMcp.expectError(name, { scheduleId: other.id }, 403, 'FORBIDDEN');
    await managerMcp.expectError(name, { scheduleId: outside.id }, 403, 'FORBIDDEN');
    await gmMcp.expectError(name, { scheduleId: 'missing' }, 404, 'NOT_FOUND');
  }
  await managerMcp.expectError('update_schedule', { scheduleId: outside.id, agentId: worker.id }, 403, 'FORBIDDEN');
  await managerMcp.expectError('list_schedules', { agentId: 'missing' }, 404, 'NOT_FOUND');
  await managerMcp.expectError('create_schedule', { ...fields, agentId: 'missing' }, 404, 'NOT_FOUND');
  await managerMcp.expectError('create_schedule', { ...fields, agentId: worker.id, cron_expr: 'invalid' }, 400, 'INVALID_CRON');
  await managerMcp.expectError('update_schedule', { scheduleId, cron_expr: '60 * * * *' }, 400, 'INVALID_CRON');
  await managerMcp.expectError('update_schedule', { scheduleId, enabled: 'false' }, 400, 'INVALID_INPUT');
  assert.deepEqual({ ...hub.db.getSchedule(scheduleId) }, own);

  const updated = await managerMcp.call('update_schedule', {
    scheduleId, name: 'Hourly check', cron_expr: '@hourly', prompt: 'Updated prompt', enabled: false,
  });
  assert.deepEqual([updated.name, updated.cron_expr, updated.enabled, updated.next_run_at], ['Hourly check', '@hourly', 0, null]);
  const { schedule, run } = await managerMcp.call('run_schedule', { scheduleId });
  assert.deepEqual([run.agent_id, run.source, run.prompt, run.status], [worker.id, 'cron', 'Updated prompt', 'running']);
  assert.equal(schedule.last_run_id, run.id);
  assert.equal(schedule.next_run_at, null);
  assert.ok(schedule.last_run_at);
  assert.equal((await until(() => hub.turns.get(worker.id))).prompt, 'Updated prompt');
  hub.finish(worker.id);
  assert.equal((await gmMcp.call('update_schedule', { scheduleId, agentId: peer.id })).agent_id, peer.id);
  await managerMcp.expectError('run_schedule', { scheduleId }, 403, 'FORBIDDEN');
  assert.deepEqual(await gmMcp.call('delete_schedule', { scheduleId }), { deleted: true, scheduleId });
  assert.deepEqual(await ids(gmMcp, { agentId: peer.id }), [outside.id]);
  assert.deepEqual(await managerMcp.call('delete_schedule', { scheduleId: managerOwn.id }),
    { deleted: true, scheduleId: managerOwn.id });
  assert.deepEqual(await ids(managerMcp), []);
});

test('read_run returns complete prompt and output with optional parsed events and read permissions', async t => {
  const hub = await testHub(t);
  const [gm] = hub.db.listAgents();
  const manager = agent(hub, { role: 'manager' });
  const worker = agent(hub, { parent_agent_id: manager.id });
  const outsider = agent(hub, { parent_agent_id: gm.id });
  const gmMcp = await connect(t, hub, gm);
  const managerMcp = await connect(t, hub, manager);
  const prompt = '完整提示词。'.repeat(700);
  const text = '完整输出。'.repeat(900);
  const runId = hub.scheduler.sendTask(worker.id, prompt).run.id;
  await until(() => hub.turns.get(worker.id));
  hub.finish(worker.id, { text });
  await until(() => hub.db.getRun(runId).status === 'completed');

  const withoutEvents = await managerMcp.call('read_run', { runId });
  assert.deepEqual(withoutEvents, { run: { ...hub.db.getRun(runId) } });
  assert.equal(withoutEvents.run.prompt, prompt);
  assert.equal(withoutEvents.run.final_text, text);
  const detailed = await gmMcp.call('read_run', { runId, includeEvents: true });
  assert.deepEqual(detailed.run, withoutEvents.run);
  assert.deepEqual(detailed.events, hub.db.listEvents(runId).map(event => ({ ...event, payload: JSON.parse(event.payload_json) })));
  assert.equal(detailed.events.find(event => event.type === 'final').payload.text, text);
  assert.deepEqual(await managerMcp.call('read_run', { runId, includeEvents: false }), withoutEvents);

  for (const mcp of [gmMcp, managerMcp]) {
    assert.equal((await mcp.call('read_run', { runId: mcp.run.id })).run.id, mcp.run.id);
  }
  const foreign = hub.db.createRun({ agent_id: outsider.id, prompt: 'Foreign prompt', status: 'failed' });
  await managerMcp.expectError('read_run', { runId: foreign.id }, 403, 'FORBIDDEN');
  await gmMcp.expectError('read_run', { runId: 'missing' }, 404, 'NOT_FOUND');
  await gmMcp.expectError('read_run', { runId, includeEvents: 1 }, 400, 'INVALID_INPUT');
});

test('retry_run follows dispatch permissions, queueing, approval and caller chain metadata', async t => {
  const hub = await testHub(t, { maxChainDepth: 2 });
  const [gm] = hub.db.listAgents();
  const manager = agent(hub, { role: 'manager' });
  const worker = agent(hub, { parent_agent_id: manager.id });
  const outsider = agent(hub, { parent_agent_id: gm.id });
  const gmMcp = await connect(t, hub, gm, { chainDepth: 1 });
  const managerMcp = await connect(t, hub, manager);
  const old = (agentId, status) => hub.db.createRun({ agent_id: agentId, status, prompt: 'Original ' + status });
  const failed = old(worker.id, 'failed');
  const busy = await turn(hub, worker);
  await gmMcp.expectError('retry_run', { runId: 'missing' }, 404, 'NOT_FOUND');
  await gmMcp.expectError('retry_run', { runId: busy.run.id }, 409, 'INVALID_STATE');
  await gmMcp.expectError('retry_run', { runId: failed.id, queue: 'true' }, 400, 'INVALID_INPUT');
  await gmMcp.expectError('retry_run', { runId: failed.id }, 409, 'BUSY');
  await managerMcp.expectError('retry_run', { runId: old(outsider.id, 'failed').id }, 403, 'FORBIDDEN');
  await managerMcp.expectError('retry_run', { runId: old(manager.id, 'failed').id }, 403, 'FORBIDDEN');

  const queued = await gmMcp.call('retry_run', { runId: failed.id, queue: true });
  assert.equal(queued.status, 'queued');
  assert.notEqual(queued.runId, failed.id);
  const retry = hub.db.getRun(queued.runId);
  assert.deepEqual([retry.agent_id, retry.prompt, retry.source, retry.parent_run_id, retry.chain_depth],
    [worker.id, failed.prompt, 'gm', gmMcp.run.id, 2]);
  assert.deepEqual(hub.db.getRun(failed.id), failed);
  hub.finish(worker.id);
  await until(() => hub.turns.get(worker.id)?.prompt === failed.prompt);
  hub.finish(worker.id);
  await until(() => hub.db.getRun(queued.runId).status === 'completed');

  const stopped = old(worker.id, 'stopped');
  const restarted = await managerMcp.call('retry_run', { runId: stopped.id });
  assert.equal(restarted.status, 'running');
  assert.equal((await until(() => hub.turns.get(worker.id))).prompt, stopped.prompt);
  assert.equal(hub.db.getRun(restarted.runId).source, 'manager');
  hub.finish(worker.id);
  hub.db.updateAgent(worker.id, { require_approval: 1 });
  const rejected = old(worker.id, 'rejected');
  const pending = await managerMcp.call('retry_run', { runId: rejected.id });
  assert.equal(pending.status, 'pending_approval');
  const approval = hub.db.getRun(pending.runId);
  assert.deepEqual([approval.prompt, approval.source, approval.parent_run_id, approval.chain_depth],
    [rejected.prompt, 'manager', managerMcp.run.id, 1]);
  assert.deepEqual(hub.db.getRun(rejected.id), rejected);
});

test('retry_run stops at the same chain depth limit as send_task', async t => {
  const hub = await testHub(t, { maxChainDepth: 1 });
  const [gm] = hub.db.listAgents();
  const worker = agent(hub);
  const failed = hub.db.createRun({ agent_id: worker.id, status: 'failed', prompt: 'Retry limit' });
  const mcp = await connect(t, hub, gm, { chainDepth: 1 });
  const error = await mcp.expectError('retry_run', { runId: failed.id, queue: true }, 409, 'CHAIN_DEPTH_EXCEEDED');
  assert.equal(error.message, hub.coordinator.depthMessage(2));
  assert.deepEqual(hub.db.listRuns(worker.id).map(run => run.id), [failed.id]);
  assert.equal(hub.scheduler.activeRuns.has(worker.id), false);
});

test('GM can update only its own system_prompt while other self fields and managers stay forbidden', async t => {
  const hub = await testHub(t);
  const [gm] = hub.db.listAgents();
  const otherGm = agent(hub, { name: '另一总经理', role: 'gm' });
  const manager = agent(hub, { name: '主管', role: 'manager', parent_agent_id: gm.id });
  const gmMcp = await connect(t, hub, gm);
  const managerMcp = await connect(t, hub, manager);

  const updated = await gmMcp.call('update_agent', { agentId: gm.id, system_prompt: '新版总经理章程' });
  assert.equal(updated.system_prompt, '新版总经理章程');
  assert.equal(hub.db.getAgent(gm.id).system_prompt, '新版总经理章程');
  const cleared = await gmMcp.call('update_agent', { agentId: gm.id, system_prompt: null });
  assert.equal(cleared.system_prompt, null);

  await gmMcp.expectError('update_agent', { agentId: gm.id }, 403, 'FORBIDDEN');
  await gmMcp.expectError('update_agent', { agentId: gm.id, permission_mode: 'full' }, 403, 'FORBIDDEN');
  await gmMcp.expectError('update_agent', { agentId: gm.id, system_prompt: 'ok', name: '改名' }, 403, 'FORBIDDEN');
  await gmMcp.expectError('update_agent', { agentId: otherGm.id, system_prompt: '越权' }, 403, 'FORBIDDEN');
  await managerMcp.expectError('update_agent', { agentId: manager.id, system_prompt: '主管自改' }, 403, 'FORBIDDEN');
});

test('MCP steer_agent lets superiors steer running interactive subordinates and enforces permissions', async t => {
  const steeredCalls = [];
  const activeHandles = new Map();
  const interactiveCodex = {
    interactive: true,
    runTurn(targetAgent, prompt, { onEvent }) {
      const done = Promise.withResolvers();
      onEvent?.({ type: 'session', payload: { sessionId: 'codex-live-' + targetAgent.id } });
      onEvent?.({ type: 'steer_ready', payload: { turnId: 'turn-1' } });
      activeHandles.set(targetAgent.id, { done, onEvent });
      return {
        done: done.promise,
        canSteer: () => true,
        steer: async text => { steeredCalls.push({ agentId: targetAgent.id, text }); },
        interrupt: () => { done.resolve({ exitCode: 0, interrupted: true }); },
      };
    },
    close: async () => {},
  };
  let fallbackAdapter;
  const hub = await testHub(t, {
    getAdapter: engine => (engine === 'codex' ? interactiveCodex : fallbackAdapter),
  });
  fallbackAdapter = {
    start(targetAgent, prompt, { hubContext: context, attachments }) {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      hub.turns.set(targetAgent.id, { child, prompt, context, attachments, sessionId: targetAgent.session_id ?? 'session-' + targetAgent.id });
      return child;
    },
    createParser: () => value => value ? [value] : [],
  };
  const [gm] = hub.db.listAgents();
  const manager = agent(hub, { name: '主管', role: 'manager', parent_agent_id: gm.id });
  const worker = agent(hub, { name: 'Codex员工', role: 'worker', engine: 'codex', parent_agent_id: manager.id });
  const nonSteerWorker = agent(hub, { name: 'OpenCode员工', role: 'worker', engine: 'opencode', parent_agent_id: manager.id });
  const outsider = agent(hub, { name: '外部员工', role: 'worker', engine: 'codex', parent_agent_id: gm.id });
  const gmMcp = await connect(t, hub, gm);
  const managerMcp = await connect(t, hub, manager);

  await managerMcp.expectError('steer_agent', { agentId: worker.id, prompt: '未运行时插话' }, 409, 'NOT_RUNNING');
  await managerMcp.expectError('steer_agent', { agentId: outsider.id, prompt: '越权插话' }, 403, 'FORBIDDEN');
  await managerMcp.expectError('steer_agent', { agentId: gm.id, prompt: '插话上级' }, 403, 'FORBIDDEN');
  await managerMcp.expectError('steer_agent', { agentId: worker.id, prompt: '   ' }, 400, 'INVALID_INPUT');

  const workerRun = hub.scheduler.sendTask(worker.id, '长任务').run;
  await until(() => activeHandles.has(worker.id));
  const ok = await managerMcp.call('steer_agent', { agentId: worker.id, prompt: '先只读核对再写文件' });
  assert.deepEqual(ok, { ok: true, runId: workerRun.id, agentId: worker.id });
  assert.deepEqual(steeredCalls, [{ agentId: worker.id, text: '先只读核对再写文件' }]);
  assert.ok(hub.db.listEvents(workerRun.id).some(e => e.type === 'steer' && JSON.parse(e.payload_json).text === '先只读核对再写文件'));

  const gmOk = await gmMcp.call('steer_agent', { agentId: worker.id, prompt: '总经理补充要求' });
  assert.deepEqual(gmOk, { ok: true, runId: workerRun.id, agentId: worker.id });
  activeHandles.get(worker.id).done.resolve({ exitCode: 0, final: { text: '完成' } });
  await until(() => hub.db.getRun(workerRun.id).status === 'completed');

  await turn(hub, nonSteerWorker);
  await managerMcp.expectError('steer_agent', { agentId: nonSteerWorker.id, prompt: '不支持插话' }, 400, 'STEER_UNSUPPORTED');
  hub.finish(nonSteerWorker.id);
});

test('MCP report_to_superior sends urgent or stage reports even while other subordinates run, avoids duplicate callbacks, and preserves later work reports', async t => {
  const hub = await testHub(t);
  const [gm] = hub.db.listAgents();
  const manager = hub.db.createAgent({
    name: 'A经理', role: 'manager', engine: 'codex', cwd: hub.cwd,
    parent_agent_id: gm.id, auto_report_to: gm.id,
  });
  const worker2 = hub.db.createAgent({
    name: '执行员2', role: 'worker', engine: 'codex', cwd: hub.cwd,
    parent_agent_id: manager.id, auto_report_to: manager.id,
  });
  const gmMcp = await connect(t, hub, gm);
  await gmMcp.expectError('report_to_superior', { summary: '总经理没有上级' }, 400, 'NO_SUPERIOR');

  // Manager is running while worker2 is still busy; another ordinary callback is already queued for GM.
  const managerMcp1 = await connect(t, hub, manager);
  const managerTurn1 = hub.turns.get(manager.id);
  const w2Run = hub.scheduler.sendTask(worker2.id, '任务2进行中', { source: 'manager', parentRunId: managerTurn1.context.runId, chainDepth: 1 }).run;
  await until(() => hub.turns.get(worker2.id));
  hub.scheduler.sendTask(gm.id, '普通排队汇报', { source: 'callback', queue: true, priority: 0, idempotencyKey: 'callback:other' });

  // Urgent proactive report reaches GM immediately with priority 3 and does NOT get merged into ordinary callback.
  const urgentRes = await managerMcp1.call('report_to_superior', { summary: '第1项紧急工作已完成，请验收', urgent: true });
  assert.equal(urgentRes.ok, true);
  assert.equal(urgentRes.targetAgentId, gm.id);
  assert.equal(urgentRes.urgent, true);
  assert.equal(urgentRes.merged, false);
  assert.equal(hub.db.getRun(urgentRes.runId).priority, 3);

  // Finishing GM wakes urgent report BEFORE ordinary queued callback.
  hub.finish(gm.id);
  const nextGmTurn = await until(() => hub.turns.get(gm.id));
  assert.match(nextGmTurn.prompt, /主动紧急汇报/);
  assert.match(nextGmTurn.prompt, /第1项紧急工作已完成/);
  hub.finish(gm.id);
  await until(() => hub.turns.get(gm.id)?.prompt === '普通排队汇报');
  hub.finish(gm.id);
  await until(() => hub.db.getAgent(gm.id).status === 'idle');

  // Finish managerTurn1 while worker2 still runs, then finish worker2 and settle.
  hub.finish(manager.id, { text: '已上报紧急任务，继续等任务2' });
  await until(() => hub.db.getAgent(manager.id).status === 'idle');
  hub.finish(worker2.id, { text: '任务2完成' });
  await until(() => hub.turns.get(manager.id));
  hub.finish(manager.id, { text: '任务2也已完成' });
  await until(() => hub.turns.get(gm.id));
  hub.finish(gm.id);
  await until(() => hub.db.getAgent(gm.id).status === 'idle');

  // Case A: manager proactively reports and ends turn with NO further tool_call -> NO duplicate end-of-turn callback.
  const runsBeforeA = hub.db.listRuns(gm.id).length;
  const managerMcpA = await connect(t, hub, manager);
  const stageA = await managerMcpA.call('report_to_superior', { summary: '阶段汇报A' });
  assert.equal(stageA.ok, true);
  await until(() => hub.turns.get(gm.id));
  hub.finish(gm.id);
  await until(() => hub.db.getAgent(gm.id).status === 'idle');
  hub.finish(manager.id, { text: '已汇报' });
  await until(() => hub.db.getAgent(manager.id).status === 'idle');
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(hub.db.listRuns(gm.id).length, runsBeforeA + 1);

  // Case B: manager proactively reports mid-turn, then does MORE tool work before ending -> end-of-turn callback STILL fires!
  const runsBeforeB = hub.db.listRuns(gm.id).length;
  const managerMcpB = await connect(t, hub, manager);
  const managerTurnB = hub.turns.get(manager.id);
  await managerMcpB.call('report_to_superior', { summary: '串行任务1完成', urgent: true });
  await until(() => hub.turns.get(gm.id));
  hub.finish(gm.id);
  await until(() => hub.db.getAgent(gm.id).status === 'idle');
  const runB = hub.db.getRun(managerTurnB.context.runId);
  hub.scheduler.recordRunEvent(runB, 'tool_call', { name: 'exec_command', input: { cmd: 'work-task-2' } });
  hub.finish(manager.id, { text: '串行任务2和3全部完成' });
  const finalGmTurn = await until(() => hub.turns.get(gm.id));
  assert.match(finalGmTurn.prompt, /串行任务2和3全部完成/);
  assert.equal(hub.db.listRuns(gm.id).length, runsBeforeB + 2);
  hub.finish(gm.id);
  await until(() => hub.db.getAgent(gm.id).status === 'idle');
});
