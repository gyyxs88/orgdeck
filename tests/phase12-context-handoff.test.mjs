import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { CodexAppServerAdapter } from '../src/adapters/codex-app-server.mjs';
import { testHub, until } from './fixtures/hub.mjs';
import { client } from './fixtures/mcp.mjs';

const terminal = ['completed', 'failed', 'stopped'];
const context = ({ session_id, session_turns, session_input_tokens, handoff_pending }) =>
  [session_id, session_turns, session_input_tokens, handoff_pending];
const finished = (hub, id) => until(() => {
  const run = hub.db.getRun(id);
  return terminal.includes(run?.status) && run;
});

async function api(hub, method, path, body, status) {
  const response = await fetch(hub.url + '/api' + path, {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const result = await response.json();
  assert.equal(response.status, status, JSON.stringify(result));
  return result;
}

async function fixture(t) {
  const turns = new Map();
  const notifications = [];
  let sessionNumber = 0;
  const adapter = {
    interactive: true,
    runTurn(agent, prompt, { hubContext, onEvent, onInteraction }) {
      const { promise, resolve } = Promise.withResolvers();
      const finish = ({ text = '完成', tokens, ...result } = {}) => {
        turns.delete(agent.id);
        resolve({ exitCode: 0, sessionId: agent.session_id ?? `new-session-${++sessionNumber}`,
          final: { text, usage: { input_tokens: tokens } }, ...result });
      };
      turns.set(agent.id, { agent, prompt, hubContext, onEvent, onInteraction, finish });
      return { done: promise, interrupt: () => finish({ interrupted: true, sessionId: 'interrupted-session' }) };
    },
  };
  const hub = await testHub(t, { getAdapter: () => adapter, enableCron: false });
  const [gm] = hub.db.listAgents();
  const add = (fields = {}) => hub.db.createAgent({ name: '员工', role: 'worker', engine: 'codex', cwd: hub.cwd, ...fields });
  const agentPath = agent => `/agents/${agent.id}`;
  const request = (method, path, body, status = 200) => api(hub, method, path, body, status);
  const send = (agent, prompt, options) => request('POST', agentPath(agent) + '/send', { prompt, ...options }, 202);
  const patch = (agent, fields, status) => request('PATCH', agentPath(agent), fields, status);
  const settings = fields => request('PATCH', '/settings', fields);
  const handoff = (agent, status = 202) => request('POST', agentPath(agent) + '/handoff', undefined, status);
  const get = agent => hub.db.getAgent(agent.id);
  const runs = agent => hub.db.listRuns(agent.id);
  const active = agent => until(() => turns.get(agent.id));
  const waitFor = run => until(() => {
    const row = hub.db.getRun(run.id);
    return row?.status === 'running' && turns.get(row.agent_id);
  });
  const finish = async (run, result) => {
    (await waitFor(run)).finish(result);
    return finished(hub, run.id);
  };
  const seed = async (agent, sessionId, tokens = 30) => {
    const run = await send(agent, '主线背景');
    assert.equal((await finish(run, { sessionId, tokens })).status, 'completed');
    return run;
  };
  return { ...hub, gm, add, request, send, patch, settings, handoff, get, runs, active, waitFor, finish, seed, notifications };
}

test('REST and MCP handoff summarize the old session without notifications or automatic reports', async t => {
  const hub = await fixture(t);
  const worker = hub.add({ system_prompt: '按岗位要求交付' });
  assert.equal((await hub.handoff(worker, 409)).error, 'NO_ACTIVE_SESSION');
  await hub.seed(worker, 'old-session');
  await hub.finish(await hub.send(worker, '第二轮'), { tokens: 55 });
  assert.deepEqual(context(hub.get(worker)), ['old-session', 2, 55, 0]);
  await hub.patch(worker, { auto_report_to: hub.gm.id });
  hub.scheduler.pauseEngine(worker.engine);
  assert.equal((await hub.handoff(worker, 409)).error, 'BUSY');
  hub.scheduler.resumeEngine(worker.engine);
  const notificationCount = hub.notifications.length;

  const handoff = await hub.handoff(worker);
  assert.deepEqual([handoff.source, handoff.session_mode, handoff.priority], ['handoff', 'continue', 15]);
  const turn = await hub.waitFor(handoff);
  assert.equal(turn.agent.session_id, 'old-session');
  assert.match(turn.prompt, /800.*工作交接单.*当前目标.*关键文件.*硬性约束.*未完成的下一步/);
  const duplicate = await hub.handoff(worker);
  assert.equal(duplicate.status, 'queued');
  const done = await hub.finish(handoff, { text: '  第一份交接单  ', tokens: 70 });
  const skipped = await finished(hub, duplicate.id);
  assert.equal(skipped.status, 'failed');
  assert.match(skipped.error_message, /无需换班/);
  const handedOff = hub.get(worker);
  assert.deepEqual(context(handedOff), [null, 0, 0, 1]);
  assert.equal(handedOff.handoff_summary, '第一份交接单');
  assert.equal(handedOff.handoff_updated_at, done.finished_at);
  assert.equal(hub.notifications.length, notificationCount);
  assert.equal(hub.db.findRunByKey('callback:' + handoff.id), undefined);
  assert.equal(hub.db.findRunByKey('callback:' + duplicate.id), undefined);

  await hub.patch(worker, { auto_report_to: null });
  const next = await hub.send(worker, '接着做');
  const first = await hub.waitFor(next);
  assert.equal(first.agent.session_id, null);
  assert.match(first.prompt, /【角色岗位说明书（请严格遵守）】\n按岗位要求交付\n\n【上一班次工作交接单（请无缝衔接）】\n第一份交接单\n\n【本轮任务】\n接着做/);
  await hub.finish(next, { sessionId: 'new-main', tokens: 12 });
  assert.deepEqual(context(hub.get(worker)), ['new-main', 1, 12, 0]);
  assert.equal(hub.get(worker).handoff_summary, '第一份交接单');

  await hub.patch(worker, { auto_report_to: hub.gm.id });
  const gmRun = await hub.send(hub.gm, '管理交接');
  const mcp = client(t, (await hub.waitFor(gmRun)).hubContext);
  assert.equal((await mcp.tool('handoff_agent', { agentId: hub.gm.id })).value.error, 'FORBIDDEN');
  const previousNotifications = hub.notifications.length;
  const { value: accepted, isError } = await mcp.tool('handoff_agent', { agentId: worker.id });
  assert.equal(isError, false);
  assert.equal(accepted.status, 'running');
  const second = hub.db.getRun(accepted.runId);
  assert.equal(second.source, 'handoff');
  assert.equal((await hub.waitFor(second)).agent.session_id, 'new-main');
  await hub.finish(second, { text: '第二份交接单' });
  assert.deepEqual(context(hub.get(worker)), [null, 0, 0, 1]);
  assert.equal(hub.get(worker).handoff_summary, '第二份交接单');
  assert.equal(hub.notifications.length, previousNotifications);
  assert.equal(hub.db.findRunByKey('callback:' + second.id), undefined);
  const listed = (await mcp.tool('list_agents', {})).value.find(agent => agent.id === worker.id);
  assert.deepEqual([listed.session_turns, listed.session_input_tokens, listed.handoff_updated_at],
    [0, 0, hub.get(worker).handoff_updated_at]);
  await hub.finish(gmRun);
});

test('lazy token and turn thresholds are applied when user and callback turns are ready to run', async t => {
  const hub = await fixture(t);
  const manager = hub.add({ name: '主管', role: 'manager' });
  const worker = hub.add({ auto_report_to: manager.id });
  await hub.settings({ auto_handoff_tokens: 10, auto_handoff_turns: 0 });
  await hub.seed(manager, 'full-session', 10);
  assert.deepEqual(hub.runs(manager).map(run => run.source), ['user']);

  const fresh = await hub.send(manager, '直接换项目', { sessionMode: 'fresh' });
  assert.equal((await hub.waitFor(fresh)).agent.session_id, null);
  assert.deepEqual(context(hub.get(manager)), [null, 0, 0, 0]);
  await hub.finish(fresh, { sessionId: 'fresh-session', tokens: 11 });
  assert.deepEqual(hub.runs(manager).map(run => run.source), ['user', 'user']);

  const original = await hub.send(manager, '继续旧任务');
  assert.equal(original.status, 'queued');
  const [tokenHandoff, queuedOriginal] = hub.runs(manager).slice(-2);
  assert.equal(queuedOriginal.id, original.id);
  assert.deepEqual([tokenHandoff.source, tokenHandoff.priority, tokenHandoff.session_mode], ['handoff', 20, 'continue']);
  assert.equal((await hub.waitFor(tokenHandoff)).agent.session_id, 'fresh-session');
  await hub.finish(tokenHandoff, { text: '由输入水位触发的交接单' });
  assert.match((await hub.waitFor(original)).prompt, /由输入水位触发的交接单.*\n\n【本轮任务】\n继续旧任务/);
  await hub.finish(original, { sessionId: 'after-token-handoff', tokens: 5 });

  await hub.settings({ auto_handoff_tokens: 0, auto_handoff_turns: 1 });
  const workerRun = await hub.send(worker, '产生自动汇报');
  await hub.finish(workerRun);
  const callback = hub.db.findRunByKey('callback:' + workerRun.id);
  assert.equal(callback.status, 'queued');
  const [turnHandoff, queuedCallback] = hub.runs(manager).slice(-2);
  assert.equal(queuedCallback.id, callback.id);
  assert.equal(turnHandoff.source, 'handoff');
  assert.equal((await hub.waitFor(turnHandoff)).agent.session_id, 'after-token-handoff');
  await hub.finish(turnHandoff, { text: '由轮数触发的交接单' });
  const resumed = await hub.waitFor(callback);
  assert.equal(resumed.agent.session_id, null);
  assert.match(resumed.prompt, /由轮数触发的交接单[\s\S]*收到下属轮次的自动汇报/);
  await hub.finish(callback, { sessionId: 'after-turn-handoff', tokens: 90 });

  await hub.settings({ auto_handoff_tokens: 0, auto_handoff_turns: 0 });
  const continued = await hub.send(manager, '两个维度均关闭');
  assert.equal(continued.status, 'running');
  assert.equal((await hub.waitFor(continued)).agent.session_id, 'after-turn-handoff');
  await hub.finish(continued);
  assert.deepEqual(context(hub.get(manager)), ['after-turn-handoff', 2, 90, 0]);
  assert.equal(hub.runs(manager).filter(run => run.source === 'handoff').length, 2);
});

test('failed, empty and interrupted handoffs preserve the old session and let the original task proceed once', async t => {
  const hub = await fixture(t);
  const worker = hub.add();
  await hub.seed(worker, 'keep-session');
  await hub.settings({ auto_handoff_tokens: 1, auto_handoff_turns: 0 });
  const outcomes = [
    ['failed', { failure: 'mock failure', sessionId: 'other-session' }],
    ['completed', { text: '  ', sessionId: 'other-session' }],
    ['stopped', { text: '未完成的交接单', interrupted: true, sessionId: 'other-session' }],
  ];
  for (const [status, result] of outcomes) {
    const original = await hub.send(worker, '等待交接结果');
    const [handoff, queuedOriginal] = hub.runs(worker).slice(-2);
    assert.equal(queuedOriginal.id, original.id);
    assert.equal(handoff.source, 'handoff');
    const before = context(hub.get(worker));
    (await hub.waitFor(handoff)).onEvent({ type: 'text', payload: { text: '交接进行中' } });
    assert.equal((await hub.finish(handoff, result)).status, status);
    assert.deepEqual(context(hub.get(worker)), before);
    assert.equal(hub.get(worker).handoff_summary, null);
    assert.equal((await hub.waitFor(original)).agent.session_id, 'keep-session');
    assert.deepEqual(hub.runs(worker).slice(-2).map(r => r.id), [handoff.id, original.id]);
    assert.equal((await hub.finish(original)).status, 'completed');
  }
  const original = await hub.send(worker, '全局停止时继续排队');
  await hub.active(worker);
  await hub.request('POST', '/stop-all', { includeQueued: false });
  assert.equal(hub.db.getRun(original.id).status, 'queued');
  assert.equal(hub.get(worker).session_id, 'keep-session');
});

test('MCP send_task supports all four modes and preserves subordinate configuration permissions', async t => {
  const hub = await fixture(t);
  const manager = hub.add({ role: 'manager', parent_agent_id: hub.gm.id });
  const worker = hub.add({ parent_agent_id: manager.id, system_prompt: '员工岗位说明书' });
  const dispatch = await hub.send(manager, '安排任务');
  const mcp = client(t, (await hub.waitFor(dispatch)).hubContext);
  const update = async fields => {
    const { isError, value } = await mcp.tool('update_agent', { agentId: worker.id, ...fields });
    assert.equal(isError, false, JSON.stringify(value));
    return value;
  };
  const send = async sessionMode => {
    const { isError, value } = await mcp.tool('send_task', { agentId: worker.id, prompt: '派发任务', sessionMode });
    assert.equal(isError, false, JSON.stringify(value));
    const row = hub.db.getRun(value.runId);
    assert.equal(row.session_mode, sessionMode);
    return row;
  };
  const configured = await update({ permission_mode: 'full', require_approval: true });
  assert.deepEqual([configured.permission_mode, configured.require_approval], ['full', 1]);
  await hub.seed(worker, 'main-before-modes');
  const pending = await send('handoff');
  assert.equal(pending.status, 'pending_approval');
  assert.equal(hub.runs(worker).filter(run => run.source === 'handoff').length, 0);
  const approved = await hub.request('POST', `/runs/${pending.id}/approve`, { reason: '允许派发' });
  assert.deepEqual([approved.status, approved.approval_reason], ['queued', '允许派发']);
  const [handoff, queuedPending] = hub.runs(worker).slice(-2);
  assert.equal(queuedPending.id, pending.id);
  assert.equal(handoff.source, 'handoff');
  assert.equal((await hub.waitFor(handoff)).agent.session_id, 'main-before-modes');
  await hub.finish(handoff, { text: '准备进入下一阶段' });
  const handoffNext = await hub.waitFor(pending);
  assert.equal(handoffNext.agent.session_id, null);
  assert.match(handoffNext.prompt, /准备进入下一阶段/);
  await hub.finish(pending, { sessionId: 'main-after-handoff', tokens: 45 });

  await update({ require_approval: false });
  const continued = await send('continue');
  assert.equal((await hub.waitFor(continued)).agent.session_id, 'main-after-handoff');
  await hub.finish(continued, { tokens: 46 });
  hub.db.updateAgent(worker.id, { handoff_pending: 1 });
  const fresh = await send('fresh');
  const freshTurn = await hub.waitFor(fresh);
  assert.equal(freshTurn.agent.session_id, null);
  assert.deepEqual(context(hub.get(worker)), [null, 0, 0, 0]);
  assert.match(freshTurn.prompt, /员工岗位说明书/);
  assert.doesNotMatch(freshTurn.prompt, /准备进入下一阶段/);
  await hub.finish(fresh, { sessionId: 'main-after-fresh', tokens: 51 });

  const manual = await update({ handoff_summary: '人工补充交接单' });
  assert.equal(manual.handoff_pending, 0);
  hub.db.updateAgent(worker.id, { handoff_pending: 1 });
  const before = context(hub.get(worker));
  const ephemeral = await send('ephemeral');
  const isolated = await hub.waitFor(ephemeral);
  assert.equal(isolated.agent.session_id, null);
  assert.match(isolated.prompt, /员工岗位说明书/);
  assert.doesNotMatch(isolated.prompt, /人工补充交接单/);
  await hub.finish(ephemeral, { sessionId: 'throwaway', tokens: 500 });
  assert.deepEqual(context(hub.get(worker)), before);
  const resumed = await send('continue');
  assert.equal((await hub.waitFor(resumed)).agent.session_id, 'main-after-fresh');
  await hub.finish(resumed);
  await hub.finish(dispatch);
});

test('Codex app-server explicitly resumes the original main thread after an ephemeral turn', async t => {
  let adapter;
  const hub = await testHub(t, { getAdapter: () => adapter, enableCron: false });
  const wire = join(hub.cwd, 'rpc.jsonl');
  const mock = new URL('./fixtures/codex-app-server-mock.mjs', import.meta.url);
  writeFileSync(join(hub.cwd, 'app-server'), 'void import(' + JSON.stringify(mock.href) + ');\n');
  adapter = new CodexAppServerAdapter({
    command: process.execPath, codexHome: hub.cwd, env: { ...process.env, MOCK_CODEX_WIRE: wire },
  });
  const worker = hub.db.createAgent({ name: 'Codex', role: 'worker', engine: 'codex', cwd: hub.cwd });
  const send = async (prompt, sessionMode) => {
    const run = await api(hub, 'POST', `/agents/${worker.id}/send`, { prompt, sessionMode }, 202);
    assert.equal((await finished(hub, run.id)).status, 'completed');
  };
  await send('主线首轮', 'continue');
  const before = context(hub.db.getAgent(worker.id));
  await send('临时独立任务', 'ephemeral');
  assert.deepEqual(context(hub.db.getAgent(worker.id)), before);
  await send('回到主线', 'continue');
  const calls = readFileSync(wire, 'utf8').trim().split('\n').map(line => JSON.parse(line).message).filter(Boolean);
  assert.deepEqual(calls.filter(call => call.method.startsWith('thread/')).map(call => [call.method, call.params.threadId]),
    [['thread/start', undefined], ['thread/start', undefined], ['thread/resume', before[0]]]);
  const threadIds = calls.filter(call => call.method === 'turn/start').map(call => call.params.threadId);
  assert.equal(threadIds[0], before[0]);
  assert.notEqual(threadIds[1], before[0]);
  assert.equal(threadIds[2], before[0]);
});

test('cron uses ephemeral by default and supports fresh and continue through REST and MCP', async t => {
  const hub = await fixture(t);
  const worker = hub.add();
  await hub.seed(worker, 'cron-main');
  const before = context(hub.get(worker));
  const fields = { name: '任务', cron_expr: '* * * * *', prompt: '定时运行' };
  const schedule = await hub.request('POST', '/schedules', { ...fields, agent_id: worker.id }, 201);
  assert.equal(schedule.session_mode, 'ephemeral');
  const reference = new Date('2026-01-01T00:00:00.000Z');
  hub.db.updateSchedule(schedule.id, { next_run_at: reference.toISOString() });
  await hub.cron.tick(reference);
  const scheduledRun = hub.runs(worker).at(-1);
  assert.deepEqual([scheduledRun.source, scheduledRun.session_mode], ['cron', 'ephemeral']);
  assert.equal((await hub.waitFor(scheduledRun)).agent.session_id, null);
  await hub.finish(scheduledRun, { sessionId: 'cron-throwaway', tokens: 100 });
  assert.deepEqual(context(hub.get(worker)), before);

  const path = '/schedules/' + schedule.id;
  assert.equal((await hub.request('PATCH', path, { session_mode: 'handoff' }, 400)).error, 'INVALID_INPUT');
  assert.equal((await hub.request('PATCH', path, { session_mode: 'fresh' })).session_mode, 'fresh');
  const fresh = (await hub.request('POST', path + '/run', undefined, 202)).run;
  assert.equal(fresh.session_mode, 'fresh');
  assert.equal((await hub.waitFor(fresh)).agent.session_id, null);
  await hub.finish(fresh, { sessionId: 'cron-fresh-main' });

  const manage = await hub.send(hub.gm, '管理定时任务');
  const mcp = client(t, (await hub.waitFor(manage)).hubContext);
  const { value: made } = await mcp.tool('create_schedule', { ...fields, agentId: worker.id, session_mode: 'fresh' });
  assert.equal(made.session_mode, 'fresh');
  assert.equal((await mcp.tool('update_schedule', { scheduleId: made.id, session_mode: 'handoff' })).isError, true);
  const { value: changed } = await mcp.tool('update_schedule', { scheduleId: made.id, session_mode: 'continue' });
  assert.equal(changed.session_mode, 'continue');
  const { value: triggered } = await mcp.tool('run_schedule', { scheduleId: made.id });
  assert.equal(triggered.run.session_mode, 'continue');
  assert.equal((await hub.waitFor(triggered.run)).agent.session_id, 'cron-fresh-main');
  await hub.finish(triggered.run);
  await hub.finish(manage);
});

test('hierarchical approvals use ephemeral sessions and reviewers can read main-thread context through MCP', async t => {
  const hub = await fixture(t);
  const manager = hub.add({ role: 'manager', parent_agent_id: hub.gm.id });
  const worker = hub.add({ parent_agent_id: manager.id });
  const managerMain = await hub.seed(manager, 'manager-main');
  const gmMain = await hub.seed(hub.gm, 'main-sess');
  await hub.patch(hub.gm, { handoff_summary: '交'.repeat(400) + '超出预览范围' });
  const workerRun = await hub.send(worker, '员工当前在执行的工作');
  const work = await hub.waitFor(workerRun);
  const response = work.onInteraction({ kind: 'command_approval', method: 'command/request', params: { command: 'npm test' } });
  const [{ id }] = hub.scheduler.listPendingInteractions(worker.id);
  const args = { targetType: 'interaction', id };
  const oldManagerContext = context(hub.get(manager));
  const oldGmContext = context(hub.get(hub.gm));
  const review = async (agent, main) => {
    const turn = await hub.active(agent);
    const row = hub.runs(agent).at(-1);
    assert.deepEqual([row.source, row.session_mode, turn.agent.session_id], ['approval', 'ephemeral', null]);
    assert.ok(turn.prompt.includes('下属当前轮次 ID（可按需调 read_run 查阅执行上下文）：' + workerRun.id));
    assert.ok(turn.prompt.includes('你的角色 ID（可按需调 read_agent 查阅自己主线背景）：' + agent.id));
    assert.ok(turn.prompt.includes('你主线程最近一轮 ID（可按需调 read_run 查阅）：' + main.id));
    assert.match(turn.prompt, /独立临时会话.*read_run \/ read_agent/);
    return { row, turn, mcp: client(t, turn.hubContext) };
  };
  const first = await review(manager, managerMain);
  assert.equal((await first.mcp.tool('read_run', { runId: workerRun.id })).value.run.prompt, '员工当前在执行的工作');
  assert.equal((await first.mcp.tool('escalate_approval', { ...args, note: '请总经理复核' })).isError, false);
  await hub.finish(first.row, { sessionId: 'manager-review', tokens: 999 });
  assert.deepEqual(context(hub.get(manager)), oldManagerContext);

  const second = await review(hub.gm, gmMain);
  assert.ok(second.turn.prompt.includes('交'.repeat(400)));
  assert.doesNotMatch(second.turn.prompt, /超出预览范围/);
  const self = await second.mcp.tool('read_agent', { agentId: hub.gm.id });
  assert.equal(self.isError, false);
  assert.equal(self.value.agent.session_id, 'main-sess');
  assert.ok(self.value.recentRuns.some(run => run.runId === gmMain.id));
  const main = await second.mcp.tool('read_run', { runId: gmMain.id, includeEvents: true });
  assert.equal(main.isError, false);
  assert.equal(main.value.run.prompt, '主线背景');
  assert.ok(main.value.events.some(event => event.type === 'final'));
  assert.equal((await second.mcp.tool('decide_approval', { ...args, response: { decision: 'accept' } })).isError, false);
  assert.deepEqual(await response, { decision: 'accept' });
  await hub.finish(second.row, { sessionId: 'gm-review', tokens: 999 });
  assert.deepEqual(context(hub.get(hub.gm)), oldGmContext);
  assert.equal(hub.db.latestMainRun(hub.gm.id).id, gmMain.id);
  await hub.finish(workerRun);
});

test('REST validates settings and edits, clears or resets saved handoff state', async t => {
  const hub = await fixture(t);
  const worker = hub.add();
  for (const invalid of [{ auto_handoff_tokens: -1 }, { auto_handoff_tokens: 2000001 },
    { auto_handoff_turns: 1.5 }, { auto_handoff_turns: 501 }]) {
    assert.equal((await hub.request('PATCH', '/settings', invalid, 400)).error, 'INVALID_INPUT');
  }
  const defaults = (await hub.request('GET', '/settings')).settings;
  assert.deepEqual([defaults.auto_handoff_tokens, defaults.auto_handoff_turns], [0, 0]);
  assert.equal((await hub.request('POST', `/agents/${worker.id}/send`, { prompt: '模式', sessionMode: 'invalid' }, 400)).error,
    'INVALID_INPUT');
  assert.equal((await hub.patch(worker, { handoff_summary: '字'.repeat(16001) }, 400)).error, 'INVALID_INPUT');
  const edited = await hub.patch(worker, { handoff_summary: '人工交接' });
  assert.equal(edited.handoff_summary, '人工交接');
  assert.ok(Number.isFinite(Date.parse(edited.handoff_updated_at)));
  assert.deepEqual(context(edited), [null, 0, 0, 1]);
  const ephemeral = await hub.send(worker, '独立任务', { sessionMode: 'ephemeral' });
  assert.doesNotMatch((await hub.waitFor(ephemeral)).prompt, /人工交接/);
  await hub.finish(ephemeral);
  assert.deepEqual(context(hub.get(worker)), [null, 0, 0, 1]);
  const first = await hub.send(worker, '开始主线');
  assert.match((await hub.waitFor(first)).prompt, /人工交接/);
  await hub.finish(first, { sessionId: 'main-after-edit', tokens: 18 });

  const changed = await hub.patch(worker, { handoff_summary: '更新摘要' });
  assert.deepEqual(context(changed), ['main-after-edit', 1, 18, 0]);
  const reset = await hub.patch(worker, { resetSession: true });
  assert.deepEqual(context(reset), [null, 0, 0, 0]);
  assert.equal(reset.handoff_summary, '更新摘要');
  for (const empty of ['', null]) {
    assert.equal((await hub.patch(worker, { handoff_summary: '待清空' })).handoff_pending, 1);
    const cleared = await hub.patch(worker, { handoff_summary: empty });
    assert.deepEqual([cleared.handoff_summary, cleared.handoff_updated_at, cleared.handoff_pending], [null, null, 0]);
  }
});
