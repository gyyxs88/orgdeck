import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createHubServer } from '../src/server.mjs';
import { until } from './fixtures/hub.mjs';

function interactiveAdapter({ interrupt, ...methods } = {}) {
  const turns = [];
  return {
    interactive: true, turns, ...methods,
    runTurn(agent, prompt, { onEvent, logWrite }) {
      const { promise, resolve } = Promise.withResolvers();
      const turn = {
        agent, prompt, ready: false, logWrite,
        emit: (type, payload) => onEvent({ type, payload }),
        finish: result => resolve({ exitCode: 0, final: { text: 'done' }, ...result }),
      };
      turns.push(turn);
      return {
        done: promise, canSteer: () => turn.ready, steer: async () => {},
        interrupt: () => interrupt ? interrupt(turn) : turn.finish({ interrupted: true }),
      };
    },
  };
}

async function fixture(t, { adapter = interactiveAdapter(), ...options } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'agent-hub-phase10-runtime-'));
  const hub = createHubServer({
    dataDir: cwd, defaultCwd: cwd, enableCron: false, getAdapter: () => adapter,
    wecom: { webhook: null }, ...options,
  });
  let closing;
  const close = () => closing ??= hub.close();
  t.after(async () => {
    try { await close(); } finally { rmSync(cwd, { recursive: true, force: true }); }
  });
  hub.server.listen(0, '127.0.0.1');
  await once(hub.server, 'listening');
  const url = `http://127.0.0.1:${hub.server.address().port}/api`;
  async function request(path, method = 'GET', body) {
    const response = await fetch(url + path, {
      method, headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: response.status === 204 ? null : await response.json() };
  }
  function addAgent(fields = {}) {
    return hub.db.createAgent({ name: 'Worker', role: 'worker', engine: 'codex', cwd, ...fields });
  }
  return { ...hub, adapter, addAgent, close, cwd, url, request };
}

test('streaming text is stored and broadcast as individual fragments and steer readiness is live', { timeout: 10000 }, async t => {
  const { db, scheduler, adapter, addAgent, request, url } = await fixture(t);
  const agent = addAgent();
  const response = await fetch(url + '/events?agentId=' + agent.id);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  try {
    const { run } = scheduler.sendTask(agent.id, 'stream text');
    const turn = await until(() => adapter.turns[0]);
    assert.equal(scheduler.canSteer(agent.id), false);
    turn.ready = true;
    turn.emit('steer_ready', { turnId: 'turn-1' });
    const fragments = Array.from({ length: 64 }, (_, index) => ({ text: `${index} `, itemId: 'answer', delta: true }));
    for (const fragment of fragments) turn.emit('text', fragment);

    const events = [];
    let buffer = '';
    while (events.filter(event => event.type === 'text').length < fragments.length) {
      const { value, done } = await reader.read();
      assert.equal(done, false);
      const lines = (buffer + value).split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        if (line.startsWith('data: ')) events.push(JSON.parse(line.slice(6)));
      }
    }
    const ready = events.find(event => event.type === 'steer_ready');
    assert.deepEqual([ready.run_id, ready.agent_id, ready.payload], [run.id, agent.id, { turnId: 'turn-1' }]);
    assert.deepEqual(events.filter(event => event.type === 'text').map(event => event.payload), fragments);
    assert.equal((await request('/agents')).body.find(row => row.id === agent.id).can_steer, true);

    const stored = db.listEvents(run.id).filter(event => event.type === 'text');
    assert.deepEqual(stored.map(event => JSON.parse(event.payload_json)), fragments);
    const text = fragments.map(fragment => fragment.text).join('');
    turn.finish({ final: { text } });
    assert.equal((await until(() => {
      const row = db.getRun(run.id);
      return row.status === 'completed' && row;
    })).final_text, text);
  } finally {
    await reader.cancel();
  }
});

test('retry injects the system prompt after first-turn failure, then resumes a completed session', async t => {
  const { db, scheduler, adapter, addAgent } = await fixture(t);
  const agent = addAgent({ system_prompt: '先核实，再汇报' });
  const prompt = '检查任务';
  const first = scheduler.sendTask(agent.id, prompt).run;
  const initial = await until(() => adapter.turns[0]);
  assert.match(initial.prompt, /先核实，再汇报/);
  initial.emit('session', { sessionId: 'empty-session' });
  assert.equal(db.getAgent(agent.id).session_id, null);
  initial.finish({ exitCode: 1, failure: 'configuration failed', sessionId: 'empty-session' });
  await until(() => db.getRun(first.id).status === 'failed');
  assert.equal(db.getAgent(agent.id).session_id, null);

  const retry = scheduler.retryRun(first.id, false);
  const retried = await until(() => adapter.turns[1]);
  assert.equal(retried.agent.session_id, null);
  assert.equal(retried.prompt, initial.prompt);
  retried.emit('session', { sessionId: 'completed-session' });
  retried.finish();
  await until(() => db.getRun(retry.id).status === 'completed');
  assert.equal(db.getAgent(agent.id).session_id, 'completed-session');
  scheduler.sendTask(agent.id, prompt);
  const resumed = await until(() => adapter.turns[2]);
  assert.equal(resumed.agent.session_id, 'completed-session');
  assert.equal(resumed.prompt, prompt);
  resumed.finish();
});

test('an interrupted first turn saves a session only after model activity', async t => {
  const { db, scheduler, adapter, addAgent } = await fixture(t);
  for (const [index, modelEvent] of [null, 'text', 'thought', 'tool_call'].entries()) {
    const agent = addAgent();
    const { run } = scheduler.sendTask(agent.id, 'wait for stop');
    const turn = await until(() => adapter.turns[index]);
    const sessionId = 'interrupted-' + index;
    turn.emit('session', { sessionId });
    if (modelEvent) turn.emit(modelEvent, { text: 'work started' });
    await scheduler.stopAgent(agent.id);
    assert.equal(db.getRun(run.id).status, 'stopped');
    assert.equal(db.getAgent(agent.id).session_id, modelEvent ? sessionId : null);
  }
});

test('upgrade holds queued work and commits a rejection callback, then starts them in order', async t => {
  const evicting = Promise.withResolvers();
  const evicted = Promise.withResolvers();
  const upgrading = Promise.withResolvers();
  const upgraded = Promise.withResolvers();
  const adapter = interactiveAdapter({ evictSession: () => { evicting.resolve(); return evicted.promise; } });
  const refreshes = [];
  const { db, scheduler, addAgent, request } = await fixture(t, {
    adapter,
    cliManager: { upgrade(engine) { upgrading.resolve(engine); return upgraded.promise; } },
    engineOptions: async refresh => { refreshes.push(refresh); return { agy: { models: ['current-models'] } }; },
  });
  const gm = db.listAgents()[0];
  const worker = addAgent({ require_approval: 1 });
  const parent = scheduler.sendTask(gm.id, 'dispatch work').run;
  (await until(() => adapter.turns[0])).finish();
  await until(() => db.getRun(parent.id).status === 'completed');
  const pending = scheduler.sendTask(worker.id, 'await approval', { source: 'gm', parentRunId: parent.id }).run;
  assert.equal(pending.status, 'pending_approval');

  const upgrade = request('/engines/agy/upgrade', 'POST');
  let queued;
  let callback;
  try {
    await evicting.promise;
    const cold = await request('/engines/options?refresh=1');
    assert.equal(cold.status, 200);
    assert.ok(cold.body.agy.models.length > 0);
    assert.deepEqual(refreshes, []);
    const send = '/agents/' + gm.id + '/send';
    const immediate = await request(send, 'POST', { prompt: 'immediate work', queue: false });
    assert.equal(immediate.status, 409);
    assert.equal(immediate.body.error, 'BUSY');
    queued = await request(send, 'POST', { prompt: 'queued work', queue: true });
    assert.equal(queued.status, 202);
    assert.equal(queued.body.status, 'queued');
    evicted.resolve();
    assert.equal(await upgrading.promise, 'agy');
    assert.equal((await request('/engines/options?refresh=1')).status, 200);
    assert.deepEqual(refreshes, []);

    const rejection = await request('/runs/' + pending.id + '/reject', 'POST', { reason: '请复核' });
    assert.equal(rejection.status, 200);
    assert.equal(rejection.body.status, 'rejected');
    assert.equal(db.getRun(pending.id).status, 'rejected');
    callback = db.findRunByKey('reject:' + pending.id);
    assert.deepEqual([callback.status, callback.agent_id, callback.source], ['queued', gm.id, 'callback']);
    assert.equal(adapter.turns.length, 1);
  } finally {
    evicted.resolve();
    upgraded.resolve({ ok: true });
    assert.equal((await upgrade).status, 200);
  }
  assert.deepEqual(refreshes, [true]);
  const next = await until(() => adapter.turns[1]);
  assert.equal(next.prompt, 'queued work');
  assert.equal(db.getRun(queued.body.id).status, 'running');
  next.finish();
  const nextCallback = await until(() => adapter.turns[2]);
  assert.equal(db.getRun(callback.id).status, 'running');
  assert.match(nextCallback.prompt, /请复核/);
  nextCallback.finish();
});

test('model options also skip probes for upgrades reported by the CLI manager', async t => {
  let runningUpgrade = false;
  const probes = [];
  const { request } = await fixture(t, {
    cliManager: { isUpgrading: engine => engine === 'agy' && runningUpgrade },
    engineOptions: async refresh => { probes.push(refresh); return { agy: { models: ['cached'] } }; },
  });
  const original = await request('/engines/options');
  runningUpgrade = true;
  assert.deepEqual(await request('/engines/options?refresh=1'), original);
  assert.deepEqual(probes, [false]);
});

test('settings hot reload uses the adapter setter and supports property-only adapters', async t => {
  const calls = [];
  const codex = interactiveAdapter({ setIdleTimeoutMs: ms => calls.push(ms) });
  const agy = interactiveAdapter({ idleTimeoutMs: 123 });
  const { scheduler, addAgent, request } = await fixture(t, { getAdapter: engine => ({ codex, agy })[engine] });
  for (const engine of ['codex', 'agy']) {
    scheduler.sendTask(addAgent({ engine }).id, 'register adapter');
  }
  const updated = await request('/settings', 'PATCH', { idle_session_minutes: 2 });
  assert.equal(updated.status, 200);
  assert.deepEqual(calls, [120000]);
  assert.equal(agy.idleTimeoutMs, 120000);
  scheduler.sendTask(addAgent().id, 'use the same adapter again');
  await until(() => codex.turns.length === 2);
  assert.deepEqual(calls, [120000]);
});

test('REST preserves the last available GM and validates report targets and CLI arguments', async t => {
  const { db, request, cwd } = await fixture(t);
  const gm = db.listAgents()[0];
  const gmPath = '/agents/' + gm.id;
  const last = { status: 409, body: { error: 'LAST_GM', message: '不能删除唯一的总经理角色' } };
  assert.deepEqual(await request(gmPath, 'DELETE'), last);
  const alternate = db.createAgent({ name: 'Backup GM', role: 'gm', engine: 'agy', cwd, archived: 1 });
  assert.deepEqual(await request(gmPath, 'DELETE'), last);
  db.updateAgent(alternate.id, { archived: 0 });

  const fields = { name: 'Worker', role: 'worker', engine: 'agy', cwd };
  assert.equal((await request('/agents', 'POST', { ...fields, auto_report_to: 'missing' })).status, 400);
  for (const extra of [
    { agent: '--help' }, { project: '-x' }, { addDirs: ['C:/work', '--help'] },
    { agent: ' ' }, { agent: 'first\nsecond' }, { project: 'first\0second' }, { addDirs: ['a\rb'] },
  ]) {
    const invalid = await request('/agents', 'POST', { ...fields, extra_config_json: JSON.stringify(extra) });
    assert.equal(invalid.status, 400, JSON.stringify(extra));
    assert.equal(invalid.body.error, 'INVALID_INPUT');
  }
  const extra = { agent: 'reviewer', project: 'test-project', addDirs: [cwd] };
  const worker = await request('/agents', 'POST', { ...fields, extra_config_json: extra, auto_report_to: alternate.id });
  assert.equal(worker.status, 201);
  assert.deepEqual(JSON.parse(worker.body.extra_config_json), extra);
  const workerPath = '/agents/' + worker.body.id;
  for (const target of [worker.body.id, 'missing']) {
    assert.equal((await request(workerPath, 'PATCH', { auto_report_to: target })).status, 400);
  }
  assert.equal((await request(workerPath, 'PATCH', { extra_config_json: { agent: '-x' } })).status, 400);
  assert.equal(db.getAgent(worker.body.id).auto_report_to, alternate.id);
  assert.equal((await request(workerPath, 'PATCH', { auto_report_to: null })).body.auto_report_to, null);
  assert.equal((await request(gmPath, 'DELETE')).status, 204);
  db.updateAgent(alternate.id, { archived: 1 });
  assert.deepEqual(await request('/agents/' + alternate.id, 'DELETE'), last);
});

test('HTTP errors after headers end the response and missing approval rows do not break broadcasts', async t => {
  const { db, scheduler, addAgent, server, url } = await fixture(t);
  server.prependOnceListener('request', (_req, res) => res.writeHead(200));
  const response = await fetch(url + '/missing');
  assert.equal(response.status, 200);
  assert.equal(await response.text(), '');

  const agent = addAgent({ require_approval: 1 });
  const readRun = db.getRun.bind(db);
  const getRun = t.mock.method(db, 'getRun', id => {
    // The second lookup is by the notifier, after createRun has returned the row.
    return getRun.mock.callCount() === 1 ? undefined : readRun(id);
  });
  const events = [];
  const unsubscribe = scheduler.subscribe(event => events.push(event.type));
  const { run } = scheduler.sendTask(agent.id, 'approval', { source: 'gm' });
  unsubscribe();
  assert.equal(run.status, 'pending_approval');
  assert.deepEqual(events, ['approval_required', 'status']);
});

test('shutdown is bounded and ignores adapter callbacks that arrive after SQLite closes', { timeout: 12000 }, async t => {
  const interrupted = Promise.withResolvers();
  const adapter = interactiveAdapter({ interrupt: () => interrupted.promise });
  const notify = t.mock.fn();
  const errors = t.mock.method(console, 'error', () => {});
  const { db, scheduler, addAgent, close } = await fixture(t, {
    adapter, wecom: { webhook: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=fixture' }, fetchImpl: notify,
  });
  const agent = addAgent();
  const { run } = scheduler.sendTask(agent.id, 'wait forever');
  const turn = await until(() => adapter.turns[0]);
  const active = scheduler.activeRuns.get(agent.id);
  const closing = close();
  const stop = active.stopRequest;
  await closing;
  assert.throws(() => db.getRun(run.id), /database is not open/i);
  turn.emit('text', { text: 'late callback', delta: true });
  turn.logWrite('late log entry');
  turn.finish({ interrupted: true });
  interrupted.resolve();
  await active.done;
  assert.equal((await stop).status, 'stopped');
  assert.equal(scheduler.activeRuns.size, 0);
  assert.equal(errors.mock.callCount(), 0);
  assert.equal(notify.mock.callCount(), 0);
});
