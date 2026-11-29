import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { spawnWithPrompt } from '../src/adapters/process-utils.mjs';
import { parseCron } from '../src/cron.mjs';
import { HubError } from '../src/hub-error.mjs';
import { testHub, until } from './fixtures/hub.mjs';

const local = (year, month, day, hour = 0, minute = 0, second = 0, ms = 0) =>
  new Date(year, month - 1, day, hour, minute, second, ms);
const hubFixture = (t, options) => testHub(t, { enableCron: false, ...options });
const dbAgent = (hub, fields = {}) => hub.db.createAgent({
  name: '测试员工', role: 'worker', engine: 'codex', cwd: hub.cwd, ...fields,
});

async function request(hub, path, { method = 'GET', body, headers, status = 200 } = {}) {
  const response = await fetch(hub.url + '/api' + path, {
    method, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  const result = response.status === 204 ? await response.text() : await response.json();
  assert.equal(response.status, status, JSON.stringify(result));
  return result;
}
const post = (hub, path, body, status = 202) => request(hub, path, { method: 'POST', body, status });
const patch = (hub, path, body, status = 200) => request(hub, path, { method: 'PATCH', body, status });
const deleteAt = (hub, path, status = 204) => request(hub, path, { method: 'DELETE', status });

test('Cron expands steps, ranges, lists and all four aliases', () => {
  const cron = parseCron('  45,0-30/15 8-10  *  1,3 1-5  ');
  assert.equal(cron.expr, '45,0-30/15 8-10  *  1,3 1-5');
  assert.equal(cron.matches(local(2026, 1, 5, 8, 15)), true);
  assert.equal(cron.matches(local(2026, 3, 2, 10, 45)), true);
  assert.equal(cron.matches(local(2026, 1, 5, 10, 40)), false);
  assert.equal(cron.matches(local(2026, 1, 5, 11, 0)), false);
  assert.equal(cron.matches(local(2026, 2, 2, 10, 45)), false);
  assert.deepEqual(cron.nextRun(local(2026, 1, 5, 8, 1)), local(2026, 1, 5, 8, 15));
  assert.deepEqual(parseCron('*/10 * * * *').nextRun(local(2026, 1, 5, 8, 11)), local(2026, 1, 5, 8, 20));

  const from = local(2026, 1, 5, 12, 30);
  const aliases = {
    '@hourly': local(2026, 1, 5, 13), '@daily': local(2026, 1, 6),
    '@weekly': local(2026, 1, 11), '@monthly': local(2026, 2, 1),
  };
  for (const [alias, expected] of Object.entries(aliases)) {
    assert.deepEqual(parseCron(alias).nextRun(from), expected, alias);
  }
});

test('Cron treats 0 and 7 as Sunday and uses a union only when both day fields are restricted', () => {
  const sunday = local(2026, 1, 4, 9);
  assert.deepEqual(parseCron('0 9 * * 0').nextRun(local(2026, 1, 1)), sunday);
  assert.deepEqual(parseCron('0 9 * * 7').nextRun(local(2026, 1, 1)), sunday);
  const union = parseCron('0 9 3 * 7');
  assert.equal(union.matches(local(2026, 1, 3, 9)), true);
  assert.equal(union.matches(sunday), true);
  assert.equal(union.matches(local(2026, 1, 5, 9)), false);
  assert.equal(parseCron('0 9 3 * *').matches(sunday), false);
  assert.equal(parseCron('0 9 * * 7').matches(local(2026, 1, 3, 9)), false);
});

test('Cron nextRun is strictly later, rolls across months and years, and includes leap days', () => {
  const minute = parseCron('* * * * *');
  assert.deepEqual(minute.nextRun(local(2026, 12, 31, 23, 59, 59, 999)), local(2027, 1, 1));
  assert.deepEqual(minute.nextRun(local(2027, 1, 1)), local(2027, 1, 1, 0, 1));
  assert.deepEqual(parseCron('0 9 31 * *').nextRun(local(2026, 4, 1)), local(2026, 5, 31, 9));
  assert.deepEqual(parseCron('0 0 29 2 *').nextRun(local(2024, 2, 29)), local(2028, 2, 29));
  assert.equal(parseCron('0 0 31 2 *').nextRun(local(2026, 1, 1)), null);
});

test('Cron rejects wrong field counts, invalid bounds, malformed lists and nonpositive steps', () => {
  for (const expression of [null, '', '@yearly', '* * * *', '* * * * * *', '60 * * * *', '* 24 * * *',
    '* * 0 * *', '* * * 13 *', '* * * * 8', '6-1 * * * *', '1,,2 * * * *', '*/0 * * * *',
    '*/-1 * * * *', '*/1.5 * * * *', '1/2 * * * *', '* * * * Mon']) {
    assert.throws(() => parseCron(expression), { status: 400, code: 'INVALID_CRON' }, String(expression));
  }
});

test('schedules API validates input, lists agent metadata, updates recurrence and runs on demand', async t => {
  const hub = await hubFixture(t);
  const agent = dbAgent(hub);
  const other = dbAgent(hub, { name: '另一名员工' });
  const fields = { agent_id: agent.id, name: '日报', cron_expr: ' @daily ', prompt: '生成日报' };
  const schedule = await post(hub, '/schedules', fields, 201);
  const path = '/schedules/' + schedule.id;
  assert.equal(schedule.enabled, 1);
  assert.equal(schedule.cron_expr, '@daily');
  assert.ok(Date.parse(schedule.next_run_at) > Date.now());
  const disabled = await post(hub, '/schedules', { ...fields, agent_id: other.id, enabled: 0 }, 201);
  assert.deepEqual([disabled.enabled, disabled.next_run_at], [0, null]);
  assert.equal((await request(hub, '/schedules')).length, 2);
  const [listed] = await request(hub, '/schedules?agentId=' + agent.id);
  assert.equal(listed.id, schedule.id);
  assert.deepEqual([listed.agent_name, listed.agent_role, listed.agent_engine, listed.agent_archived],
    [agent.name, 'worker', 'codex', 0]);
  const activeSchedules = async () => (await request(hub, '/agents')).find(item => item.id === agent.id).active_schedules;
  assert.equal(await activeSchedules(), 1);

  const renamed = await patch(hub, path, { name: '新日报', prompt: '生成新日报' });
  assert.equal(renamed.name, '新日报');
  assert.equal(renamed.next_run_at, schedule.next_run_at);
  hub.db.updateSchedule(schedule.id, { next_run_at: local(2020, 1, 1).toISOString() });
  const hourly = await patch(hub, path, { cron_expr: '@hourly' });
  assert.ok(Date.parse(hourly.next_run_at) > Date.now());
  assert.equal(new Date(hourly.next_run_at).getMinutes(), 0);
  assert.equal((await patch(hub, path, { enabled: false })).next_run_at, null);
  assert.equal(await activeSchedules(), 0);

  hub.db.updateSchedule(schedule.id, { last_error: 'previous failure' });
  const first = await post(hub, path + '/run');
  const second = await post(hub, path + '/run');
  assert.equal(first.run.source, 'cron');
  assert.equal(first.run.prompt, '生成新日报');
  assert.equal(second.run.status, 'queued');
  assert.notEqual(first.run.id, second.run.id);
  assert.deepEqual([second.schedule.last_run_id, second.schedule.last_error, second.schedule.next_run_at],
    [second.run.id, null, null]);
  assert.ok(Number.isFinite(Date.parse(second.schedule.last_run_at)));
  const reenabled = await patch(hub, path, { enabled: 1 });
  assert.ok(Date.parse(reenabled.next_run_at) > Date.now());
  assert.equal(await activeSchedules(), 1);
  assert.equal((await post(hub, path + '/run')).schedule.next_run_at, reenabled.next_run_at);

  for (const [field, value, code, status] of [
    ['agent_id', 'missing', 'NOT_FOUND', 404], ['agent_id', null, 'INVALID_INPUT', 400],
    ['name', '   ', 'INVALID_INPUT', 400], ['prompt', 123, 'INVALID_INPUT', 400],
    ['enabled', '1', 'INVALID_INPUT', 400], ['enabled', null, 'INVALID_INPUT', 400],
    ['cron_expr', '60 * * * *', 'INVALID_CRON', 400],
  ]) {
    assert.equal((await post(hub, '/schedules', { ...fields, [field]: value }, status)).error, code);
    assert.equal((await patch(hub, path, { [field]: value }, status)).error, code);
  }
  assert.equal(await deleteAt(hub, path), '');
  assert.equal(await activeSchedules(), 0);
  assert.deepEqual(await request(hub, '/schedules?agentId=' + agent.id), []);
  assert.equal((await deleteAt(hub, path, 404)).error, 'NOT_FOUND');
  assert.equal((await patch(hub, path, { enabled: true }, 404)).error, 'NOT_FOUND');
  assert.equal((await post(hub, path + '/run', undefined, 404)).error, 'NOT_FOUND');
  await deleteAt(hub, '/agents/' + other.id);
  assert.deepEqual(await request(hub, '/schedules'), []);
});

test('Cron tick initializes recurrence, dispatches once per due minute and skips disabled schedules', async t => {
  const hub = await hubFixture(t);
  const agent = dbAgent(hub);
  const fields = { agent_id: agent.id, name: '每分钟', cron_expr: '* * * * *', prompt: '定时报表' };
  const schedule = hub.db.createSchedule(fields);
  const disabled = hub.db.createSchedule({ ...fields, enabled: 0, next_run_at: local(2026, 1, 5).toISOString() });
  const initial = local(2026, 1, 5, 8, 0, 10);
  await hub.cron.tick(initial);
  const due = local(2026, 1, 5, 8, 1);
  assert.equal(hub.db.getSchedule(schedule.id).next_run_at, due.toISOString());
  assert.deepEqual(hub.db.listRuns(agent.id), []);

  const now = local(2026, 1, 5, 8, 4, 10);
  await hub.cron.tick(now);
  const [run] = hub.db.listRuns(agent.id);
  assert.deepEqual([run.source, run.prompt], ['cron', fields.prompt]);
  assert.ok(run.idempotency_key.startsWith('cron:' + schedule.id + ':'));
  const saved = hub.db.getSchedule(schedule.id);
  assert.deepEqual([saved.last_run_id, saved.last_run_at, saved.last_error, saved.next_run_at],
    [run.id, now.toISOString(), null, local(2026, 1, 5, 8, 5).toISOString()]);
  await hub.cron.tick(now);
  // Replay a tick whose run was inserted before the schedule row could be advanced.
  hub.db.updateSchedule(schedule.id, { next_run_at: due.toISOString() });
  await hub.cron.tick(local(2026, 1, 5, 8, 4, 20));
  assert.equal(hub.db.listRuns(agent.id).length, 1);
  assert.equal(hub.db.getSchedule(schedule.id).last_run_id, run.id);
  assert.equal(hub.db.getSchedule(disabled.id).last_run_at, null);
});

test('Cron records an archived target failure and still dispatches other due schedules', async t => {
  const hub = await hubFixture(t);
  const archived = dbAgent(hub, { archived: 1 });
  const agent = dbAgent(hub);
  const due = local(2026, 1, 5, 8, 0);
  const fields = { name: '巡检', cron_expr: '@hourly', prompt: '检查进度', next_run_at: due.toISOString() };
  const failed = hub.db.createSchedule({ ...fields, agent_id: archived.id });
  const healthy = hub.db.createSchedule({ ...fields, agent_id: agent.id });
  await hub.cron.tick(due);
  const failedState = hub.db.getSchedule(failed.id);
  assert.deepEqual([failedState.last_run_at, failedState.last_run_id, failedState.next_run_at],
    [due.toISOString(), null, local(2026, 1, 5, 9).toISOString()]);
  assert.match(failedState.last_error, /取消归档/);
  assert.equal(hub.db.listRuns(archived.id).length, 0);
  assert.equal(hub.db.getSchedule(healthy.id).last_run_id, hub.db.listRuns(agent.id)[0].id);
  hub.db.updateAgent(archived.id, { archived: 0 });
  await hub.cron.tick(local(2026, 1, 5, 9));
  assert.equal(hub.db.getSchedule(failed.id).last_error, null);
});

test('the server starts the Cron timer and stops it on demand', async t => {
  const hub = await hubFixture(t, { enableCron: true, cronIntervalMs: 10 });
  const now = local(2026, 1, 5, 8, 0);
  hub.cron.now = () => now;
  const agent = dbAgent(hub);
  const schedule = hub.db.createSchedule({
    agent_id: agent.id, name: '定时器', cron_expr: '@hourly', prompt: '到点执行', next_run_at: now.toISOString(),
  });
  await until(() => hub.db.getSchedule(schedule.id).last_run_id);
  hub.cron.stop();
  hub.db.updateSchedule(schedule.id, { next_run_at: now.toISOString(), last_run_id: null });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(hub.db.getSchedule(schedule.id).last_run_id, null);
});

const processAdapter = {
  start: (agent, input) => spawnWithPrompt(process.execPath, ['-e', `
    const prompt = require('node:fs').readFileSync(0, 'utf8');
    if (prompt === 'hold') setInterval(() => {}, 10000);
    else console.log(JSON.stringify({ type: 'final', payload: { text: prompt } }));
  `], { cwd: agent.cwd, input }),
  createParser: () => value => value ? [value] : [],
};

test('global stop publishes queue cancellation first, kills all active subprocesses and accepts new work', async t => {
  const hub = await hubFixture(t, { getAdapter: () => processAdapter });
  const [gm] = hub.db.listAgents();
  const worker = dbAgent(hub, { auto_report_to: gm.id });
  const active = [gm, worker].map(agent => hub.scheduler.sendTask(agent.id, 'hold').run);
  const queued = active.map(run => hub.scheduler.sendTask(run.agent_id, 'discard', { queue: true }).run);
  const pids = await until(() => {
    const state = hub.scheduler.getActiveState();
    return state.every(item => item.pid) && state.map(item => item.pid);
  });
  const [gmCard, workerCard] = await request(hub, '/agents');
  assert.deepEqual([gmCard.queued_runs, workerCard.queued_runs], [1, 1]);
  const broadcast = [];
  const unsubscribe = hub.scheduler.subscribe(event => broadcast.push(event));
  t.after(unsubscribe);

  assert.deepEqual(await post(hub, '/stop-all', undefined, 200), {
    stoppedRunning: 2, cancelledQueued: 2, total: 4, errors: [],
  });
  assert.deepEqual(hub.scheduler.getActiveState(), []);
  for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  assert.deepEqual(active.map(run => hub.db.getRun(run.id).status), ['stopped', 'stopped']);
  assert.deepEqual(broadcast.slice(0, 2).map(event => event.run_id).sort(), queued.map(run => run.id).sort());
  for (const run of queued) {
    const stored = hub.db.getRun(run.id);
    assert.deepEqual([stored.status, stored.started_at], ['stopped', null]);
    assert.ok(stored.finished_at);
    const events = await request(hub, '/runs/' + run.id + '/events');
    assert.deepEqual(events.map(event => event.payload.status), ['queued', 'stopped']);
    assert.deepEqual(events[1].payload, { status: 'stopped', agentStatus: 'running', source: 'user', reason: 'stop_all' });
    assert.ok(broadcast.some(event => event.id === events[1].id));
  }
  assert.equal(hub.db.listRuns(gm.id).length, 2);
  assert.ok((await request(hub, '/agents')).every(agent => agent.queued_runs === 0));
  assert.deepEqual(await post(hub, '/stop-all', {}, 200), { stoppedRunning: 0, cancelledQueued: 0, total: 0, errors: [] });
  assert.equal((await post(hub, '/stop-all', { includeQueued: 1 }, 400)).error, 'INVALID_INPUT');

  const newRun = await post(hub, '/agents/' + gm.id + '/send', { prompt: 'fresh task' });
  await until(() => hub.db.getRun(newRun.id).status === 'completed');
  assert.equal(hub.db.getRun(newRun.id).final_text, 'fresh task');
});

test('global stop can preserve queued work', async t => {
  const hub = await hubFixture(t, { getAdapter: () => processAdapter });
  const [agent] = hub.db.listAgents();
  hub.scheduler.sendTask(agent.id, 'hold');
  const { run } = hub.scheduler.sendTask(agent.id, 'keep', { queue: true });
  assert.deepEqual(await post(hub, '/stop-all', { includeQueued: false }, 200), {
    stoppedRunning: 1, cancelledQueued: 0, total: 1, errors: [],
  });
  await until(() => hub.db.getRun(run.id).status === 'completed');
  assert.equal(hub.db.getRun(run.id).final_text, 'keep');
});

test('global stop ignores NOT_RUNNING races and reports other stop failures', async t => {
  const hub = await hubFixture(t);
  const ended = dbAgent(hub);
  const failed = dbAgent(hub);
  for (const agent of [ended, failed]) hub.scheduler.sendTask(agent.id, 'hold');
  const stub = t.mock.method(hub.scheduler, 'stopAgent', async agentId => {
    if (agentId === ended.id) throw new HubError(409, 'NOT_RUNNING', 'already ended');
    throw new Error('stop failed');
  });
  try {
    assert.deepEqual(await hub.scheduler.stopAll(), {
      stoppedRunning: 0, cancelledQueued: 0, total: 0, errors: [{ agentId: failed.id, message: 'stop failed' }],
    });
  } finally {
    stub.mock.restore();
  }
});

test('agent API supports reparenting and rejects invalid hierarchies on create and update', async t => {
  const hub = await hubFixture(t);
  const [gm] = hub.db.listAgents();
  const create = (role, parent_agent_id, status = 201) => post(hub, '/agents', {
    name: role, role, parent_agent_id, cwd: hub.cwd, engine: 'codex',
  }, status);
  const managerA = await create('manager', gm.id);
  const managerB = await create('manager', gm.id);
  const worker = await create('worker', managerA.id);
  const workerPath = '/agents/' + worker.id;
  assert.equal((await patch(hub, workerPath, { parent_agent_id: managerB.id })).parent_agent_id, managerB.id);
  assert.equal((await patch(hub, workerPath, { parent_agent_id: gm.id })).parent_agent_id, gm.id);
  assert.equal((await patch(hub, workerPath, { parent_agent_id: null })).parent_agent_id, null);

  const otherWorker = dbAgent(hub);
  assert.equal((await patch(hub, '/agents/' + managerA.id, { parent_agent_id: managerB.id })).parent_agent_id, managerB.id);
  for (const [agent, parentId, message] of [
    [worker, worker.id, '不能将自己设为直属上级'],
    [gm, managerA.id, '总经理不能设置直属上级'],
    [managerA, worker.id, '项目主管的直属上级只能是总经理或其他项目主管'],
    [managerB, managerA.id, '不能将下属设为直属上级（会产生循环层级）'],
    [worker, otherWorker.id, '员工的直属上级只能是项目主管或总经理'],
    [worker, 'missing', '指定的直属上级不存在'],
  ]) {
    assert.deepEqual(await patch(hub, '/agents/' + agent.id, { parent_agent_id: parentId }, 400),
      { error: 'INVALID_PARENT', message });
  }
  assert.equal((await patch(hub, '/agents/' + managerA.id, { parent_agent_id: gm.id })).parent_agent_id, gm.id);
  for (const [role, parentId] of [['gm', gm.id], ['manager', worker.id], ['worker', worker.id], ['worker', 'missing']]) {
    assert.equal((await create(role, parentId, 400)).error, 'INVALID_PARENT');
  }
  assert.equal(hub.db.getAgent(worker.id).parent_agent_id, null);
  assert.equal(hub.db.getAgent(managerA.id).parent_agent_id, gm.id);
});

test('MCP update_agent advertises parent_agent_id and uses the same reparenting rules', async t => {
  const script = fileURLToPath(new URL('../src/mcp-server.mjs', import.meta.url));
  const tools = spawnSync(process.execPath, [script], {
    input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n',
    encoding: 'utf8', windowsHide: true, timeout: 5000,
  });
  assert.equal(tools.status, 0, tools.stderr);
  const update = JSON.parse(tools.stdout).result.tools.find(tool => tool.name === 'update_agent');
  assert.deepEqual(update.inputSchema.properties.parent_agent_id.type, ['string', 'null']);

  const hub = await hubFixture(t);
  const [gm] = hub.db.listAgents();
  const manager = dbAgent(hub, { role: 'manager', parent_agent_id: gm.id });
  const worker = dbAgent(hub, { parent_agent_id: gm.id });
  hub.scheduler.sendTask(gm.id, 'hold');
  const { context } = await until(() => hub.turns.get(gm.id));
  const reparent = (parent_agent_id, status) => request(hub, '/internal/mcp', {
    method: 'POST', status,
    body: { name: 'update_agent', arguments: { agentId: worker.id, parent_agent_id } },
    headers: { 'x-hub-token': context.token, 'x-hub-caller-id': gm.id, 'x-hub-caller-run-id': context.runId },
  });
  assert.equal((await reparent(manager.id, 200)).parent_agent_id, manager.id);
  assert.equal((await reparent(worker.id, 400)).error, 'INVALID_PARENT');
  assert.equal((await reparent(null, 200)).parent_agent_id, null);
});
