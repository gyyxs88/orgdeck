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

test('a callback over the limit records a warning in the ledger, emits SSE, and notifies superior once without cascading', { timeout: 10000 }, async t => {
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
  finish(manager.id, { text: '主管产出摘要' });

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
  assert.equal(db.getRun(task.id).status, 'completed');

  // Superior (GM) receives exactly one terminal system notice carrying the subordinate's result.
  const gmTurn = await until(() => turns.get(gm.id));
  const alertRun = db.findRunByKey('chain_limit:' + task.id);
  assert.ok(alertRun);
  assert.deepEqual([alertRun.agent_id, alertRun.source, alertRun.chain_depth, alertRun.parent_run_id],
    [gm.id, 'system', 1, task.id]);
  assert.match(gmTurn.prompt, /自动调度链深熔断通知/);
  assert.match(gmTurn.prompt, new RegExp(task.id));
  assert.match(gmTurn.prompt, /主管产出摘要/);
  finish(gm.id, { text: '总经理已记录' });
  await until(() => db.getRun(alertRun.id).status === 'completed');
  assert.deepEqual(db.listRuns(gm.id).map(run => run.id), [root.id, alertRun.id]);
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

test('suppresses intermediate manager callback while reporting subordinates are still active, then reports once settled', async t => {
  const hub = await testHub(t);
  const { db, scheduler, turns, finish } = hub;
  const [gm] = db.listAgents();
  const manager = addManager(hub, gm);
  const worker = db.createAgent({
    name: '执行员', role: 'worker', engine: 'codex', cwd: hub.cwd,
    parent_agent_id: manager.id, auto_report_to: manager.id,
  });

  // Manager runs and dispatches a task to its worker before ending its own turn.
  const managerTurn1 = scheduler.sendTask(manager.id, '派活给执行员').run;
  await until(() => turns.get(manager.id));
  const workerTurn = scheduler.sendTask(worker.id, '干活', { source: 'manager', parentRunId: managerTurn1.id, chainDepth: 1 }).run;
  await until(() => turns.get(worker.id));

  // Manager finishes while worker is still running -> should NOT bubble to GM.
  finish(manager.id, { text: '已派活，等待执行员' });
  await until(() => db.getRun(managerTurn1.id).status === 'completed');
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(db.listRuns(gm.id).length, 0);

  // Worker finishes -> wakes manager via callback; manager finishes with no active subordinates -> reports to GM once.
  finish(worker.id, { text: '执行完毕' });
  await until(() => turns.get(manager.id));
  finish(manager.id, { text: '全部验收完成' });
  const gmTurn = await until(() => turns.get(gm.id));
  assert.equal(db.listRuns(gm.id).length, 1);
  assert.match(gmTurn.prompt, /全部验收完成/);
  finish(gm.id);
  await until(() => db.listRuns(gm.id)[0].status === 'completed');

  // If manager FAILS while a subordinate is still running, failure must still report immediately.
  const workerTurn2 = scheduler.sendTask(worker.id, '第二轮干活').run;
  await until(() => turns.get(worker.id));
  const managerFail = scheduler.sendTask(manager.id, '会失败的轮次').run;
  await until(() => turns.get(manager.id));
  finish(manager.id, { error: '模型报错' });
  await until(() => turns.get(gm.id));
  assert.equal(db.listRuns(gm.id).length, 2);
  finish(gm.id);
  finish(worker.id);
  await until(() => db.getRun(workerTurn2.id).status === 'completed');
});

test('coalesces multiple queued callbacks for a busy GM into one combined turn', async t => {
  const hub = await testHub(t);
  const { db, scheduler, turns, finish } = hub;
  const [gm] = db.listAgents();
  const m1 = addManager(hub, gm, { name: '主管甲' });
  const m2 = addManager(hub, gm, { name: '主管乙' });

  // GM is busy on its own turn.
  const gmBusy = scheduler.sendTask(gm.id, '老板正在和总经理沟通').run;
  await until(() => turns.get(gm.id));

  // Both managers finish while GM is busy.
  const r1 = scheduler.sendTask(m1.id, '任务甲').run;
  const r2 = scheduler.sendTask(m2.id, '任务乙').run;
  await until(() => turns.get(m1.id) && turns.get(m2.id));
  finish(m1.id, { text: '甲已完成' });
  await until(() => db.findRunByKey('callback:' + r1.id));
  finish(m2.id, { text: '乙已完成' });
  await until(() => db.getRun(r2.id).status === 'completed');
  await new Promise(resolve => setTimeout(resolve, 40));

  // Only ONE queued callback run exists for GM, containing both reports.
  const gmRuns = db.listRuns(gm.id);
  assert.equal(gmRuns.length, 2);
  assert.equal(gmRuns[1].status, 'queued');
  assert.match(gmRuns[1].prompt, /收到 2 条下属轮次的自动汇报/);
  assert.match(gmRuns[1].prompt, /主管甲/);
  assert.match(gmRuns[1].prompt, /主管乙/);
  assert.match(gmRuns[1].prompt, /甲已完成/);
  assert.match(gmRuns[1].prompt, /乙已完成/);

  // Finishing GM wakes it once with the combined report.
  finish(gm.id);
  const combinedTurn = await until(() => turns.get(gm.id));
  assert.equal(combinedTurn.prompt, gmRuns[1].prompt);
  finish(gm.id);
  await until(() => db.getRun(gmRuns[1].id).status === 'completed');
});

test('human REST queued messages jump ahead of queued subordinate callbacks', async t => {
  const hub = await testHub(t);
  const { db, scheduler, turns, finish } = hub;
  const [gm] = db.listAgents();
  const manager = addManager(hub, gm, { name: '主管丙' });

  scheduler.sendTask(gm.id, '总经理当前轮次');
  await until(() => turns.get(gm.id));
  const task = scheduler.sendTask(manager.id, '子任务').run;
  await until(() => turns.get(manager.id));
  finish(manager.id, { text: '子任务汇报' });
  const cb = await until(() => db.findRunByKey('callback:' + task.id));
  assert.equal(cb.status, 'queued');

  const res = await fetch(hub.url + `/api/agents/${gm.id}/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: '老板紧急插队指令', queue: true }),
  });
  assert.equal(res.status, 202);
  const userRun = await res.json();
  assert.equal(userRun.status, 'queued');
  assert.equal(userRun.priority, 5);

  finish(gm.id);
  const nextTurn = await until(() => turns.get(gm.id));
  assert.equal(nextTurn.prompt, '老板紧急插队指令');
  finish(gm.id);
  const cbTurn = await until(() => turns.get(gm.id));
  assert.equal(cbTurn.prompt, cb.prompt);
  finish(gm.id);
  await until(() => db.getRun(cb.id).status === 'completed');
});

test('auto-clears subordinate error status after superior finishes handling failure callback (single & coalesced)', async t => {
  const hub = await testHub(t);
  const { db, scheduler, turns, finish } = hub;
  const [gm] = db.listAgents();
  const manager = addManager(hub, gm, { name: '数据主管' });
  const w1 = db.createAgent({
    name: '212 远端工位', role: 'worker', engine: 'codex', cwd: hub.cwd,
    parent_agent_id: manager.id, auto_report_to: manager.id,
  });
  const w2 = db.createAgent({
    name: '213 远端工位', role: 'worker', engine: 'codex', cwd: hub.cwd,
    parent_agent_id: manager.id, auto_report_to: manager.id,
  });

  // Manager is busy while both workers fail so their callbacks coalesce.
  scheduler.sendTask(manager.id, '主管巡检');
  await until(() => turns.get(manager.id));
  const r1 = scheduler.sendTask(w1.id, '任务 1').run;
  const r2 = scheduler.sendTask(w2.id, '任务 2').run;
  await until(() => turns.get(w1.id) && turns.get(w2.id));
  finish(w1.id, { error: '超时失败 1' });
  await until(() => db.findRunByKey('callback:' + r1.id));
  finish(w2.id, { error: '超时失败 2' });
  await until(() => db.getRun(r2.id).status === 'failed');
  assert.equal(db.getAgent(w1.id).status, 'error');
  assert.equal(db.getAgent(w2.id).status, 'error');

  // Manager finishes its own turn -> wakes on the coalesced callback.
  finish(manager.id, { text: '巡检完成' });
  const cbTurn = await until(() => turns.get(manager.id));
  assert.match(cbTurn.prompt, /超时失败 1/);
  assert.match(cbTurn.prompt, /超时失败 2/);
  // While manager is still handling callback, workers remain in error state.
  assert.equal(db.getAgent(w1.id).status, 'error');
  assert.equal(db.getAgent(w2.id).status, 'error');

  // Manager completes callback without retrying either worker -> both auto-reset to idle, preserving last_error.
  finish(manager.id, { text: '已改派给其他员工处理' });
  await until(() => db.getAgent(w1.id).status === 'idle' && db.getAgent(w2.id).status === 'idle');
  assert.equal(db.getAgent(w1.id).last_error, '超时失败 1');
  assert.equal(db.getAgent(w2.id).last_error, '超时失败 2');

  // Also works when GM (no auto_report_to) completes handling a direct subordinate's failure callback.
  const drainGm = async () => {
    await new Promise(resolve => setTimeout(resolve, 30));
    while (turns.get(gm.id)) {
      finish(gm.id, { text: '收到' });
      await new Promise(resolve => setTimeout(resolve, 30));
    }
  };
  await drainGm();
  const mgrFail = scheduler.sendTask(manager.id, '直属失败任务').run;
  await until(() => turns.get(manager.id));
  finish(manager.id, { error: '直属故障' });
  await until(() => db.getRun(mgrFail.id).status === 'failed');
  await until(() => turns.get(gm.id));
  assert.equal(db.getAgent(manager.id).status, 'error');
  finish(gm.id, { text: '已安排替代方案' });
  await until(() => db.getAgent(manager.id).status === 'idle');
  assert.equal(db.getAgent(manager.id).last_error, '直属故障');
});

test('PATCH /api/agents/:id supports manual clearError reset', async t => {
  const hub = await testHub(t);
  const { db } = hub;
  const [gm] = db.listAgents();
  const worker = db.createAgent({
    name: '异常工位', role: 'worker', engine: 'codex', cwd: hub.cwd,
    parent_agent_id: gm.id, auto_report_to: gm.id, status: 'error', last_error: '测试错误',
  });
  const bad = await fetch(hub.url + `/api/agents/${worker.id}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ clearError: 'yes' }),
  });
  assert.equal(bad.status, 400);

  const ok = await fetch(hub.url + `/api/agents/${worker.id}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ clearError: true }),
  });
  assert.equal(ok.status, 200);
  const updated = await ok.json();
  assert.equal(updated.status, 'idle');
  assert.equal(updated.last_error, '测试错误');
});

test('chain limit alerts coalesce on busy manager, prevent re-dispatch/cascading to GM, and deduplicate on dispatch blocks', { timeout: 10000 }, async t => {
  const hub = await testHub(t, { maxChainDepth: 2 });
  const { db, scheduler, coordinator, turns, finish } = hub;
  const [gm] = db.listAgents();
  const manager = addManager(hub, gm);
  const w1 = db.createAgent({
    name: '编辑甲', role: 'worker', engine: 'codex', cwd: hub.cwd,
    parent_agent_id: manager.id, auto_report_to: manager.id,
  });
  const w2 = db.createAgent({
    name: '编辑乙', role: 'worker', engine: 'codex', cwd: hub.cwd,
    parent_agent_id: manager.id, auto_report_to: manager.id,
  });

  // Keep manager busy while two workers both hit chain depth limit (2 -> 3 > 2).
  const mgrBusy = scheduler.sendTask(manager.id, '主管巡检', { source: 'user' }).run;
  await until(() => turns.get(manager.id));
  const r1 = scheduler.sendTask(w1.id, '核校 1', { source: 'manager', parentRunId: mgrBusy.id, chainDepth: 2 }).run;
  const r2 = scheduler.sendTask(w2.id, '核校 2', { source: 'manager', parentRunId: mgrBusy.id, chainDepth: 2 }).run;
  await until(() => turns.get(w1.id) && turns.get(w2.id));

  finish(w1.id, { text: '甲核校完成' });
  await until(() => db.findRunByKey('chain_limit:' + r1.id));
  finish(w2.id, { text: '乙核校完成' });
  await until(() => db.getRun(r2.id).status === 'completed');

  // Both worker alerts coalesced into one queued system run on manager.
  const alertRun = db.findRunByKey('chain_limit:' + r1.id);
  assert.equal(db.findRunByKey('chain_limit:' + r2.id), undefined);
  assert.equal(alertRun.status, 'queued');
  assert.equal(alertRun.chain_depth, 2);

  finish(manager.id, { text: '巡检完毕' });
  const alertTurn = await until(() => turns.get(manager.id));
  assert.match(alertTurn.prompt, /已合并 2 条/);
  assert.match(alertTurn.prompt, /甲核校完成/);
  assert.match(alertTurn.prompt, /乙核校完成/);
  // Drain the normal callback from mgrBusy (chainDepth 0 -> 1) before verifying alertRun does not cascade.
  const mgrBusyCb = await until(() => turns.get(gm.id));
  assert.match(mgrBusyCb.prompt, /巡检完毕/);
  finish(gm.id, { text: '已知悉巡检' });
  await until(() => !turns.get(gm.id));
  const gmCountBeforeAlert = db.listRuns(gm.id).length;

  // Attempting to dispatch from inside the system alert run is still blocked AND must NOT cascade to GM.
  const liveAlert = db.getRun(alertRun.id);
  assert.throws(
    () => coordinator.send(manager, liveAlert, w1, { prompt: '偷跑续派' }),
    err => err.code === 'CHAIN_DEPTH_EXCEEDED',
  );
  assert.equal(db.listRuns(gm.id).length, gmCountBeforeAlert);

  finish(manager.id, { text: '收尾完成' });
  await until(() => db.getRun(alertRun.id).status === 'completed');
  // Finishing a system alert must NOT auto-report or cascade to GM.
  assert.equal(db.listRuns(gm.id).length, gmCountBeforeAlert);

  // Now simulate manager itself hitting CHAIN_DEPTH_EXCEEDED while calling send twice on a normal run -> GM notified ONCE.
  const deepMgr = scheduler.sendTask(manager.id, '深度已满任务', { source: 'gm', chainDepth: 2 }).run;
  await until(() => turns.get(manager.id));
  const liveDeep = db.getRun(deepMgr.id);
  assert.throws(() => coordinator.send(manager, liveDeep, w1, { prompt: '越界派活 1' }), err => err.code === 'CHAIN_DEPTH_EXCEEDED');
  assert.throws(() => coordinator.send(manager, liveDeep, w2, { prompt: '越界派活 2' }), err => err.code === 'CHAIN_DEPTH_EXCEEDED');
  const gmAlertTurn = await until(() => turns.get(gm.id));
  const gmAlertRun = db.findRunByKey('chain_limit:' + deepMgr.id);
  assert.ok(gmAlertRun);
  assert.equal(gmAlertRun.source, 'system');
  assert.equal(gmAlertRun.chain_depth, 2);
  assert.match(gmAlertTurn.prompt, /create_decision/);
  finish(manager.id, { text: '停止派发' });
  finish(gm.id, { text: '总经理已收悉' });
  await until(() => db.getRun(deepMgr.id).status === 'completed' && db.getRun(gmAlertRun.id).status === 'completed');
  assert.equal(db.listRuns(gm.id).length, gmCountBeforeAlert + 1);

  // When maxChainDepth is 0 (hard kill-switch), no automatic superior alert is created.
  coordinator.maxChainDepth = 0;
  const zeroRun = scheduler.sendTask(w1.id, '零上限测试', { source: 'user', chainDepth: 0 }).run;
  await until(() => turns.get(w1.id));
  finish(w1.id, { text: '完成' });
  await until(() => db.getRun(zeroRun.id).status === 'completed');
  assert.equal(db.findRunByKey('chain_limit:' + zeroRun.id), undefined);
});

test('failed chain-limit alert escalates upward from manager to GM without looping, and failed runs fall back to parent_agent_id', { timeout: 10000 }, async t => {
  const hub = await testHub(t, { maxChainDepth: 2 });
  const { db, scheduler, turns, finish } = hub;
  const [gm] = db.listAgents();
  const manager = addManager(hub, gm);
  const worker = db.createAgent({
    name: '一线编辑', role: 'worker', engine: 'codex', cwd: hub.cwd,
    parent_agent_id: manager.id, auto_report_to: manager.id,
  });

  // 1. Worker hits chain limit -> notifies manager -> manager FAILS handling the alert -> auto-escalates to GM!
  const wRun = scheduler.sendTask(worker.id, '核校章节', { source: 'manager', chainDepth: 2 }).run;
  await until(() => turns.get(worker.id));
  finish(worker.id, { text: '核校成果已完成' });

  const mgrAlertTurn = await until(() => turns.get(manager.id));
  const mgrAlertRun = db.findRunByKey('chain_limit:' + wRun.id);
  assert.ok(mgrAlertRun);
  assert.match(mgrAlertTurn.prompt, /自动调度链深熔断通知/);

  // Manager fails (e.g. 5h rate limit) while handling the chain-limit alert.
  finish(manager.id, { error: 'You hit your 5-hour limit' });
  await until(() => db.getRun(mgrAlertRun.id).status === 'failed');

  const gmEscTurn = await until(() => turns.get(gm.id));
  const gmEscRun = db.findRunByKey('chain_limit:esc:' + mgrAlertRun.id);
  assert.ok(gmEscRun);
  assert.deepEqual([gmEscRun.agent_id, gmEscRun.source, gmEscRun.chain_depth, gmEscRun.parent_run_id],
    [gm.id, 'system', 2, mgrAlertRun.id]);
  assert.match(gmEscTurn.prompt, /自动调度链深熔断升级告警/);
  assert.match(gmEscTurn.prompt, /5-hour limit/);
  assert.match(gmEscTurn.prompt, /核校成果已完成/);

  // Even if GM also fails, it terminates cleanly at the top (no loop or bounce back).
  finish(gm.id, { error: 'GM temporary outage' });
  await until(() => db.getRun(gmEscRun.id).status === 'failed');
  assert.equal(db.listRuns(gm.id).length, 1);
  assert.equal(db.listRuns(manager.id).length, 1);

  // 2. Normal failed run on a worker with auto_report_to=null falls back to parent_agent_id (and skips archived manager to GM).
  const silentWorker = db.createAgent({
    name: '未配汇报员', role: 'worker', engine: 'codex', cwd: hub.cwd,
    parent_agent_id: manager.id, auto_report_to: null,
  });
  // Completed run stays silent when auto_report_to is null.
  const okRun = scheduler.sendTask(silentWorker.id, '安静完成', { source: 'user' }).run;
  await until(() => turns.get(silentWorker.id));
  finish(silentWorker.id, { text: 'ok' });
  await until(() => db.getRun(okRun.id).status === 'completed');
  assert.equal(db.findRunByKey('callback:' + okRun.id), undefined);

  // Failed run falls back to parent_agent_id (manager); if manager is archived, walks up to GM.
  db.updateAgent(manager.id, { archived: 1 });
  const failRun = scheduler.sendTask(silentWorker.id, '意外崩溃', { source: 'user' }).run;
  await until(() => turns.get(silentWorker.id));
  finish(silentWorker.id, { error: 'CLI crashed' });
  const gmFailCb = await until(() => turns.get(gm.id));
  assert.match(gmFailCb.prompt, /CLI crashed/);
  assert.match(gmFailCb.prompt, /未配汇报员/);
  finish(gm.id, { text: '已兜底接管' });
  await until(() => !turns.get(gm.id));
});
