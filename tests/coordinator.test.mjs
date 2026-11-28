import assert from 'node:assert/strict';
import test from 'node:test';
import { testHub, until } from './fixtures/hub.mjs';

function addManager(hub, gm, fields = {}) {
  return hub.db.createAgent({
    name: '项目经理', role: 'manager', engine: 'codex', cwd: hub.cwd,
    parent_agent_id: gm.id, auto_report_to: gm.id, ...fields,
  });
}

for (const status of ['completed', 'failed', 'stopped']) {
  test('reports a ' + status + ' manager to an idle GM exactly once', async t => {
    const hub = await testHub(t);
    const { db, scheduler, turns, finish, coordinator } = hub;
    const [gm] = db.listAgents();
    db.updateAgent(gm.id, { session_id: 'existing-gm-session' });
    const manager = addManager(hub, gm);
    const { run } = scheduler.sendTask(manager.id, '请执行');
    await until(() => turns.get(manager.id));
    if (status === 'stopped') await scheduler.stopAgent(manager.id);
    finish(manager.id, status === 'failed' ? { error: '额度耗尽' } : { text: '答'.repeat(4000) });

    const gmTurn = await until(() => turns.get(gm.id));
    const [callback] = db.listRuns(gm.id);
    assert.deepEqual([callback.source, callback.parent_run_id, callback.chain_depth, callback.idempotency_key],
      ['callback', run.id, 1, 'callback:' + run.id]);
    assert.equal(callback.status, 'running');
    assert.equal(gmTurn.sessionId, 'existing-gm-session');
    assert.equal(gmTurn.context.runId, callback.id);
    const report = JSON.parse(callback.prompt.slice(callback.prompt.indexOf('\n') + 1));
    assert.deepEqual(report, {
      agent_name: manager.name, agent_id: manager.id, cwd: hub.cwd, engine: 'codex', run_id: run.id, status,
      final_text: status === 'completed' ? '答'.repeat(3000) + '…' : null,
      error_message: status === 'failed' ? '额度耗尽' : null,
      log_path: db.getRun(run.id).log_path,
    });
    coordinator.report(db.getRun(run.id));
    assert.equal(db.listRuns(gm.id).length, 1);
    finish(gm.id);
    await until(() => db.getRun(callback.id).status === 'completed');
  });
}

test('a busy GM receives the callback from its queue after the current turn', async t => {
  const hub = await testHub(t);
  const { db, scheduler, turns, finish } = hub;
  const [gm] = db.listAgents();
  const manager = addManager(hub, gm);
  const first = scheduler.sendTask(gm.id, '先处理我的事').run;
  const task = scheduler.sendTask(manager.id, '项目任务').run;
  await until(() => turns.get(manager.id));
  finish(manager.id);

  const callback = await until(() => db.findRunByKey('callback:' + task.id));
  assert.equal(callback.status, 'queued');
  assert.equal(turns.get(gm.id).prompt, first.prompt);
  finish(gm.id);
  const resumed = await until(() => turns.get(gm.id));
  assert.equal(db.getRun(first.id).status, 'completed');
  assert.equal(resumed.prompt, callback.prompt);
  assert.equal(resumed.sessionId, db.getAgent(gm.id).session_id);
  finish(gm.id);
  await until(() => db.getRun(callback.id).status === 'completed');
  assert.deepEqual(db.listEvents(callback.id).filter(e => e.type === 'status').map(e => JSON.parse(e.payload_json).status),
    ['queued', 'running', 'completed']);
});

test('a callback over the limit records a warning in the ledger and SSE', { timeout: 10000 }, async t => {
  const hub = await testHub(t, { maxChainDepth: 1 });
  const { db, scheduler, turns, finish } = hub;
  const [gm] = db.listAgents();
  const manager = addManager(hub, gm);
  const response = await fetch(hub.url + '/api/events');
  const reader = response.body.getReader();
  t.after(() => reader.cancel());
  const root = db.createRun({ agent_id: gm.id, prompt: '根轮次', status: 'completed' });
  const task = scheduler.sendTask(manager.id, '工作', { source: 'gm', parentRunId: root.id, chainDepth: 1 }).run;
  await until(() => turns.get(manager.id));
  finish(manager.id);

  let streamed = '';
  const decoder = new TextDecoder();
  while (!streamed.includes('CHAIN_DEPTH_EXCEEDED')) {
    const { value, done } = await reader.read();
    assert.equal(done, false);
    streamed += decoder.decode(value, { stream: true });
  }
  const warning = db.listEvents(task.id).at(-1);
  assert.equal(warning.type, 'error');
  assert.match(JSON.parse(warning.payload_json).message, /2 超过上限 1/);
  assert.ok(streamed.includes('"run_id":"' + task.id + '"'));
  assert.deepEqual(db.listRuns(gm.id).map(run => run.id), [root.id]);
  assert.equal(db.getRun(task.id).status, 'completed');
});

test('callbacks skip null, missing, archived and self targets', async t => {
  const hub = await testHub(t);
  const { db, scheduler, turns, finish } = hub;
  const [gm] = db.listAgents();
  db.updateAgent(gm.id, { archived: 1 });
  const manager = addManager(hub, gm);
  for (const target of [null, 'missing', gm.id, manager.id]) {
    db.updateAgent(manager.id, { auto_report_to: target });
    const { run } = scheduler.sendTask(manager.id, '工作');
    await until(() => turns.get(manager.id));
    finish(manager.id);
    await until(() => db.getRun(run.id).status === 'completed');
    assert.deepEqual(db.listRuns(gm.id), []);
    assert.equal(db.findRunByKey('callback:' + run.id), undefined);
  }
  assert.deepEqual(db.listRuns(manager.id).map(run => run.source), Array(4).fill('user'));
});
