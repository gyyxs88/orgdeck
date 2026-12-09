import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import test from 'node:test';
import { buildInteractionResponse } from '../src/adapters/codex-app-server.mjs';
import { HubDatabase } from '../src/db.mjs';
import { testHub, until } from './fixtures/hub.mjs';
import { client } from './fixtures/mcp.mjs';

const command = {
  kind: 'command_approval', method: 'item/commandExecution/requestApproval', params: { command: 'npm test' },
};
const question = {
  kind: 'user_input', method: 'item/tool/requestUserInput', params: { questions: [{ id: 'scope', question: '审查范围？' }] },
};
const acceptForSession = { decision: 'acceptForSession' };

async function fixture(t, options) {
  const turns = new Map();
  const parallelTurns = new Map();
  const notifications = [];
  const adapter = {
    interactive: true,
    runTurn(agent, prompt, { hubContext, onInteraction, sessionKey }) {
      const { promise, resolve } = Promise.withResolvers();
      const map = sessionKey ? parallelTurns : turns;
      const key = sessionKey ?? agent.id;
      const entry = { prompt, hubContext, onInteraction, sessionKey, finish: null };
      entry.finish = result => {
        if (map.get(key) === entry) map.delete(key);
        if (!sessionKey && turns.get(agent.id) === entry) turns.delete(agent.id);
        resolve({ exitCode: 0, final: { text: '完成' }, ...result });
      };
      map.set(key, entry);
      if (sessionKey && !turns.has(agent.id)) turns.set(agent.id, entry);
      return { done: promise, interrupt: () => entry.finish({ interrupted: true }) };
    },
  };
  const hub = await testHub(t, { getAdapter: () => adapter, enableCron: false, ...options });
  const gm = hub.db.listAgents().find(agent => agent.role === 'gm');
  const addAgent = fields => hub.db.createAgent({ engine: 'codex', cwd: hub.cwd, ...fields });
  const manager = addAgent({ name: '项目主管', role: 'manager', parent_agent_id: gm.id, auto_report_to: gm.id });
  const worker = addAgent({ name: '项目员工', role: 'worker', parent_agent_id: manager.id });
  const events = [];
  hub.scheduler.subscribe(event => events.push(event));

  async function request(path, { method = 'GET', body, headers, status = 200 } = {}) {
    const response = await fetch(hub.url + '/api' + path, {
      method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', ...headers },
    });
    const data = await response.json();
    assert.equal(response.status, status, JSON.stringify(data));
    return data;
  }

  const activeTurn = agent => {
    for (const entry of parallelTurns.values()) {
      if (entry.hubContext?.callerId === agent.id) return entry;
    }
    return turns.get(agent.id);
  };

  async function mcp(agent, name, args, status) {
    const turn = activeTurn(agent);
    const { token, callerId, runId } = turn.hubContext;
    return request('/internal/mcp', {
      method: 'POST', body: { name, arguments: args }, status,
      headers: { 'x-hub-token': token, 'x-hub-caller-id': callerId, 'x-hub-caller-run-id': runId },
    });
  }

  async function start(agent, prompt = '工作') {
    const { run } = hub.scheduler.sendTask(agent.id, prompt);
    await until(() => turns.get(agent.id));
    return run;
  }

  async function interact(agent, interaction = command) {
    const run = await start(agent);
    const turn = turns.get(agent.id);
    const response = turn.onInteraction(interaction, {
      validateResponse: value => buildInteractionResponse(interaction.method, interaction.params, value),
    });
    void response.then(() => { if (turns.get(agent.id) === turn) turn.finish(); });
    const [info] = hub.scheduler.listPendingInteractions(agent.id);
    assert.equal(info.run_id, run.id);
    return { info, response, run, args: { targetType: 'interaction', id: info.id } };
  }

  const reviewFor = agent => hub.db.listRuns(agent.id).filter(run => run.source === 'approval').at(-1);
  const current = id => hub.scheduler.getPendingInteraction(id)?.info;
  return { ...hub, gm, manager, worker, addAgent, turns, parallelTurns, activeTurn, events, notifications, request, mcp, start, interact, reviewFor, current };
}

async function eventStream(t, hub, agent) {
  const response = await fetch(hub.url + '/api/events?agentId=' + agent.id, { signal: AbortSignal.timeout(10000) });
  assert.equal(response.status, 200);
  const reader = createInterface({ input: Readable.fromWeb(response.body) });
  t.after(() => reader.close());
  const lines = reader[Symbol.asyncIterator]();
  return async type => {
    for (let result = await lines.next(); !result.done; result = await lines.next()) {
      const line = result.value;
      if (line.startsWith('data: ')) {
        const event = JSON.parse(line.slice(6));
        if (event.type === type) return event.payload;
      }
    }
    assert.fail('Missing SSE event ' + type);
  };
}

test('command approval goes to the manager and MCP acceptForSession resumes the worker', async t => {
  const hub = await fixture(t);
  const { gm, manager, worker } = hub;
  const nextEvent = await eventStream(t, hub, worker);
  const { info, args, response, run } = await hub.interact(worker);
  assert.deepEqual(await nextEvent('interaction_required'), info);
  assert.deepEqual([info.assignee_type, info.assignee_agent_id, info.assignee_name, info.assignee_role, info.escalation_trail],
    ['agent', manager.id, manager.name, 'manager', []]);
  assert.deepEqual(await hub.request('/interactions'), [info]);
  const node = (await hub.request('/agents')).find(agent => agent.id === worker.id);
  assert.deepEqual([node.pending_interactions, node.internal_interactions], [0, 1]);
  assert.deepEqual(hub.scheduler.listPendingInteractions(null, { onlyHuman: true }), []);
  assert.deepEqual(hub.scheduler.listPendingInteractions(null, { assigneeAgentId: manager.id }), [info]);
  assert.equal(hub.notifications.length, 0);

  const review = hub.reviewFor(manager);
  assert.deepEqual([review.source, review.priority, review.status], ['approval', 10, 'running']);
  for (const detail of [info.id, worker.name, worker.role, worker.engine, 'npm test', 'escalation_trail',
    'decide_approval', 'escalate_approval', 'acceptForSession']) assert.ok(review.prompt.includes(detail));
  const { hubContext } = await until(() => hub.turns.get(manager.id));
  const managerMcp = client(t, hubContext);
  assert.deepEqual((await managerMcp.tool('list_pending_approvals', {})).value, { interactions: [info], dispatches: [] });
  assert.deepEqual(await managerMcp.tool('decide_approval', { ...args, response: acceptForSession }), {
    isError: false, value: { id: info.id, status: 'resolved' },
  });
  assert.deepEqual(await response, acceptForSession);
  hub.turns.get(manager.id).finish();
  await until(() => hub.db.getRun(run.id).status === 'completed' && hub.db.getRun(review.id).status === 'completed');
  assert.equal(hub.current(info.id), undefined);
  assert.equal(hub.db.listRuns(gm.id).length, 0);
  assert.equal(hub.events.some(event => event.type === 'approval_escalated'), false);
});

test('manager and GM opinions reach the human through SSE', async t => {
  const hub = await fixture(t);
  const { gm, manager, worker } = hub;
  const nextEvent = await eventStream(t, hub, worker);
  const { info, args, response, run } = await hub.interact(worker, question);
  await nextEvent('interaction_required');
  await until(() => hub.turns.get(manager.id));
  assert.equal((await hub.mcp(manager, 'escalate_approval', { ...args, note: '  ' }, 400)).error, 'INVALID_INPUT');
  const firstNote = '主管意见：需要确认范围';
  const first = await hub.mcp(manager, 'escalate_approval', { ...args, note: firstNote });
  assert.deepEqual(await nextEvent('approval_escalated'), first);
  assert.deepEqual([first.fromAgentId, first.toAgentId, first.toHuman, first.auto], [manager.id, gm.id, false, false]);
  assert.equal(hub.current(info.id).assignee_agent_id, gm.id);
  assert.ok(hub.reviewFor(gm).prompt.includes(firstNote));

  await until(() => hub.turns.get(gm.id));
  const secondNote = '总经理建议：仅检查本地';
  const second = await hub.mcp(gm, 'escalate_approval', { ...args, note: secondNote });
  assert.deepEqual(await nextEvent('approval_escalated'), second);
  assert.deepEqual([second.targetType, second.id, second.runId, second.agentId, second.agentName, second.kind,
    second.fromAgentId, second.fromAgentName, second.toHuman, second.toAgentId, second.toAgentName],
    ['interaction', info.id, run.id, worker.id, worker.name, 'user_input', gm.id, gm.name, true, null, null]);
  assert.deepEqual(second.escalation_trail.map(step => [step.from_agent_id, step.from_name, step.from_role, step.note, step.auto]),
    [[manager.id, manager.name, 'manager', firstNote, false], [gm.id, gm.name, 'gm', secondNote, false]]);
  assert.ok(second.escalation_trail.every(step => Number.isFinite(Date.parse(step.at))));
  assert.deepEqual([hub.current(info.id).assignee_type, hub.current(info.id).escalation_trail], ['human', second.escalation_trail]);

  const answer = { answers: { scope: { answers: ['只检查本地'] } } };
  await hub.request('/interactions/' + info.id + '/respond', { method: 'POST', body: answer });
  assert.deepEqual(await response, answer);
  await until(() => hub.db.getRun(run.id).status === 'completed');
});

test('manager dispatch cannot self-approve, GM can decide or escalate, and GM dispatch starts with a human', async t => {
  const hub = await fixture(t);
  const { gm, manager, worker } = hub;
  await hub.start(manager);
  const configured = await hub.mcp(manager, 'update_agent', { agentId: worker.id, require_approval: true, permission_mode: 'full' });
  assert.deepEqual([configured.require_approval, configured.permission_mode], [1, 'full']);
  const nextEvent = await eventStream(t, hub, worker);
  const dispatch = prompt => hub.mcp(manager, 'send_task', { agentId: worker.id, prompt });
  const first = await dispatch('第一项派发');
  const args = { targetType: 'dispatch', id: first.runId };
  assert.equal(first.status, 'pending_approval');
  assert.deepEqual([hub.db.getRun(first.runId).approval_assignee_id, hub.db.getRun(first.runId).escalation_trail_json], [gm.id, '[]']);
  const required = await nextEvent('approval_required');
  assert.deepEqual([required.assignee_type, required.assignee_agent_id, required.assignee_name, required.assignee_role,
    required.escalation_trail], ['agent', gm.id, gm.name, 'gm', []]);
  assert.equal(hub.notifications.length, 0);
  assert.equal((await hub.mcp(manager, 'decide_approval', { ...args, decision: 'approve' }, 403)).error, 'FORBIDDEN');

  await until(() => hub.turns.get(gm.id));
  const listed = await hub.mcp(gm, 'list_pending_approvals', {});
  assert.deepEqual(listed.dispatches.map(run => [run.id, run.from_agent_id, run.assignee_role]), [[first.runId, manager.id, 'gm']]);
  const approved = await hub.mcp(gm, 'decide_approval', { ...args, decision: 'approve', reason: '已复核' });
  assert.deepEqual([approved.status, approved.approval_reason], ['running', '已复核']);

  const second = await dispatch('第二项派发');
  const rejected = await hub.mcp(gm, 'decide_approval', { ...args, id: second.runId, decision: 'reject', reason: '范围过大' });
  assert.deepEqual([rejected.status, rejected.approval_reason], ['rejected', '范围过大']);
  assert.match(hub.db.findRunByKey('reject:' + second.runId).prompt, /上级「总经理」驳回（原因：范围过大）/);

  const third = await dispatch('第三项派发');
  const moved = await hub.mcp(gm, 'escalate_approval', { ...args, id: third.runId, note: '需人工确认预算' });
  assert.equal(moved.toHuman, true);
  const escalated = hub.db.getRun(third.runId);
  assert.equal(escalated.approval_assignee_id, null);
  assert.deepEqual(JSON.parse(escalated.escalation_trail_json), moved.escalation_trail);

  assert.equal((await hub.mcp(gm, 'send_task', { agentId: worker.id, prompt: '审批轮越权派发' }, 403)).error, 'FORBIDDEN');
  await hub.start(gm, '正常主线派发');
  const mainGmCtx = hub.turns.get(gm.id).hubContext;
  const direct = await hub.request('/internal/mcp', {
    method: 'POST',
    body: { name: 'send_task', arguments: { agentId: worker.id, prompt: '总经理派发' } },
    headers: { 'x-hub-token': mainGmCtx.token, 'x-hub-caller-id': mainGmCtx.callerId, 'x-hub-caller-run-id': mainGmCtx.runId },
  });
  const directEvent = hub.events.find(event => event.type === 'approval_required' && event.run_id === direct.runId);
  assert.deepEqual([direct.status, directEvent.payload.assignee_type, directEvent.payload.assignee_agent_id,
    directEvent.payload.assignee_name, directEvent.payload.assignee_role, directEvent.payload.escalation_trail],
    ['pending_approval', 'human', null, null, null, []]);
  assert.equal(hub.db.getRun(direct.runId).approval_assignee_id, null);
});

for (const [outcome, result, expected] of [
  ['fails', { failure: '审理引擎报错' }, /审理引擎报错/],
  ['finishes without a decision', {}, /未调用审批工具/],
  ['is stopped', { interrupted: true }, /未调用审批工具/],
]) {
  test('automatically escalates immediately when the reviewer ' + outcome, async t => {
    const hub = await fixture(t);
    const { gm, manager, worker } = hub;
    const { info } = await hub.interact(worker);
    const review = await until(() => hub.turns.get(manager.id));
    review.finish(result);
    const next = await until(() => {
      const pending = hub.current(info.id);
      return pending.assignee_agent_id === gm.id && pending;
    });
    assert.deepEqual(next.escalation_trail.map(step => [step.from_agent_id, step.auto]), [[manager.id, true]]);
    assert.match(next.escalation_trail[0].note, expected);
    assert.equal(hub.reviewFor(gm).priority, 10);
    assert.equal(hub.notifications.length, 0);
  });
}

test('setting timeout applies to existing reviews, can be disabled, and escalates on expiry', async t => {
  const hub = await fixture(t);
  const { gm, manager, worker } = hub;
  const patch = (minutes, status) => hub.request('/settings', {
    method: 'PATCH', body: { approval_escalation_minutes: minutes }, status,
  });
  for (const invalid of [-1, 121, 0.5, '1']) assert.equal((await patch(invalid, 400)).error, 'INVALID_INPUT');
  const { info } = await hub.interact(worker);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  assert.equal((await patch(120)).settings.approval_escalation_minutes, 120);
  t.mock.timers.tick(60000);
  assert.equal(hub.current(info.id).assignee_agent_id, manager.id);
  assert.equal((await patch(0)).settings.approval_escalation_minutes, 0);
  t.mock.timers.tick(120 * 60000);
  assert.equal(hub.current(info.id).assignee_agent_id, manager.id);
  assert.equal((await patch(1)).settings.approval_escalation_minutes, 1);
  t.mock.timers.tick(1);
  const escalated = hub.current(info.id);
  assert.equal(escalated.assignee_agent_id, gm.id);
  assert.deepEqual(escalated.escalation_trail.map(step => [step.note, step.auto]),
    [['等待上级审理超时，系统自动升级', true]]);
  assert.equal(hub.reviewFor(gm).priority, 10);
  t.mock.timers.reset();
});

test('archived bosses are skipped while routing, or escalated if archived during a queued review', async t => {
  const hub = await fixture(t);
  const { gm, manager, worker } = hub;
  hub.db.updateAgent(manager.id, { archived: 1 });
  const { info, response } = await hub.interact(worker);
  assert.equal(info.assignee_agent_id, gm.id);
  assert.equal(hub.reviewFor(manager), undefined);
  await hub.request('/interactions/' + info.id + '/respond', { method: 'POST', body: acceptForSession });
  await response;
  hub.db.updateAgent(manager.id, { archived: 0 });
  hub.scheduler.pauseEngine(manager.engine);
  const remote = hub.addAgent({ name: '远程员工', role: 'worker', engine: 'agy', parent_agent_id: manager.id });
  const second = await hub.interact(remote);
  const queued = hub.reviewFor(manager);
  assert.equal(queued.status, 'queued');
  await hub.request('/agents/' + manager.id, { method: 'PATCH', body: { archived: true } });
  assert.equal(hub.current(second.info.id).assignee_agent_id, gm.id);
  assert.equal(hub.current(second.info.id).escalation_trail[0].auto, true);
  assert.equal(hub.db.getRun(queued.id).status, 'stopped');
});

test('review runs in parallel without waiting for busy main turn and creates no automatic report', async t => {
  const hub = await fixture(t);
  const { gm, manager, worker } = hub;
  const mainRun = await hub.start(manager, '主管当前工作');
  const normal = hub.scheduler.sendTask(manager.id, '普通排队工作', { queue: true }).run;
  const { args, response } = await hub.interact(worker);
  const review = hub.reviewFor(manager);
  assert.deepEqual([normal.priority, review.priority, review.status, hub.db.nextQueued(manager.id).id], [0, 10, 'running', normal.id]);
  const reviewTurn = await until(() => hub.parallelTurns.get(`${manager.id}:approval:${review.id}`));
  assert.equal(hub.turns.get(manager.id).prompt, '主管当前工作');
  assert.equal(hub.db.getRun(mainRun.id).status, 'running');
  assert.equal(hub.db.getRun(normal.id).status, 'queued');

  // Manager approves in parallel while its main turn is still running!
  await hub.mcp(manager, 'decide_approval', { ...args, response: acceptForSession });
  assert.deepEqual(await response, acceptForSession);
  reviewTurn.finish();
  await until(() => hub.db.getRun(review.id).status === 'completed');
  // Main turn is still running undisturbed and normal queued task waits for main turn.
  assert.equal(hub.db.getRun(mainRun.id).status, 'running');
  assert.equal(hub.db.getRun(normal.id).status, 'queued');
  assert.equal(hub.db.findRunByKey('callback:' + review.id), undefined);

  // Finish main turn -> queued normal work runs next.
  hub.turns.get(manager.id).finish();
  await until(() => hub.turns.get(manager.id)?.prompt === normal.prompt);
  assert.equal(hub.db.listRuns(gm.id).filter(run => run.source === 'callback').length, 1);
});

test('REST human decisions cancel running parallel interaction and dispatch reviews, and OAuth starts with a human', async t => {
  const hub = await fixture(t);
  const { gm, manager, worker } = hub;
  await hub.start(manager);
  await hub.start(gm);
  const { info, response, run } = await hub.interact(worker);
  const review = hub.reviewFor(manager);
  assert.equal(review.status, 'running');
  await until(() => hub.parallelTurns.get(`${manager.id}:approval:${review.id}`));
  await hub.request('/interactions/' + info.id + '/respond', { method: 'POST', body: acceptForSession });
  assert.deepEqual(await response, acceptForSession);
  await until(() => hub.db.getRun(review.id).status === 'stopped');
  await until(() => hub.db.getRun(run.id).status === 'completed');

  const oauth = await hub.interact(worker, {
    kind: 'mcp_elicitation', method: 'mcpServer/elicitation/request', params: { url: ' https://example.test/oauth ' },
  });
  assert.deepEqual([oauth.info.assignee_type, oauth.info.assignee_agent_id, oauth.info.escalation_trail], ['human', null, []]);
  assert.equal(hub.reviewFor(manager).id, review.id);
  await hub.request('/interactions/' + oauth.info.id + '/respond', { method: 'POST', body: { action: 'accept' } });
  await oauth.response;
  await until(() => hub.db.getRun(oauth.run.id).status === 'completed');

  hub.db.updateAgent(worker.id, { require_approval: 1 });
  for (const [action, status] of [['approve', 'running'], ['reject', 'rejected']]) {
    const sent = await hub.mcp(manager, 'send_task', { agentId: worker.id, prompt: action });
    const parallelReview = hub.reviewFor(gm);
    assert.equal(parallelReview.status, 'running');
    await until(() => hub.parallelTurns.get(`${gm.id}:approval:${parallelReview.id}`));
    assert.equal((await hub.request('/runs/' + sent.runId + '/' + action, { method: 'POST' })).status, status);
    await until(() => hub.db.getRun(parallelReview.id).status === 'stopped');
    assert.ok(hub.events.some(event => event.run_id === parallelReview.id && event.type === 'status' && event.payload.status === 'stopped'));
  }
  assert.ok(hub.events.some(event => event.run_id === review.id && event.type === 'status' && event.payload.status === 'stopped'));
});

test('only an assigned reviewer or their GM can decide, and only the assignee can escalate', async t => {
  const hub = await fixture(t);
  const { gm, manager, worker } = hub;
  const otherManager = hub.addAgent({ name: '其他主管', role: 'manager' });
  await hub.start(otherManager);
  await hub.start(gm);
  const { args, info, response } = await hub.interact(worker);
  await until(() => hub.turns.get(manager.id));
  assert.equal((await hub.mcp(otherManager, 'decide_approval', { ...args, response: acceptForSession }, 403)).error, 'FORBIDDEN');
  assert.deepEqual(await hub.mcp(otherManager, 'list_pending_approvals', { includeSubordinateReviews: true }),
    { interactions: [], dispatches: [] });
  assert.deepEqual(await hub.mcp(gm, 'list_pending_approvals', {}), { interactions: [], dispatches: [] });
  assert.deepEqual((await hub.mcp(gm, 'list_pending_approvals', { includeSubordinateReviews: true })).interactions, [info]);
  assert.equal((await hub.mcp(gm, 'escalate_approval', { ...args, note: '越级升级' }, 403)).error, 'FORBIDDEN');
  await hub.mcp(gm, 'decide_approval', { ...args, response: acceptForSession });
  assert.deepEqual(await response, acceptForSession);
});

test('restart reissues internal dispatch reviews and escalates a persisted archived assignee', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agent-hub-approval-restart-'));
  const db = new HubDatabase(join(dataDir, 'hub.sqlite'));
  const add = (role, fields) => db.createAgent({ name: role, role, engine: 'codex', cwd: dataDir, ...fields });
  const gm = add('gm');
  const manager = add('manager', { parent_agent_id: gm.id });
  const worker = add('worker', { parent_agent_id: manager.id, require_approval: 1 });
  const old = db.createRun({ agent_id: gm.id, prompt: '旧审理', source: 'approval', status: 'running' });
  const parent = db.createRun({ agent_id: manager.id, prompt: '旧派发', status: 'completed' });
  const held = db.createRun({
    agent_id: worker.id, prompt: '重启后重新审理', source: 'manager', status: 'pending_approval',
    approval_assignee_id: gm.id, parent_run_id: parent.id, escalation_trail_json: '[]',
  });
  const archived = add('manager', { parent_agent_id: gm.id, archived: 1 });
  const moved = db.createRun({
    agent_id: worker.id, prompt: '重启后升级', source: 'manager', status: 'pending_approval',
    approval_assignee_id: archived.id, parent_run_id: parent.id,
  });
  db.close();
  const hub = await fixture(t, { dataDir });
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const review = await until(() => hub.turns.get(gm.id));
  assert.ok(review.hubContext && review.prompt.includes(held.id));
  assert.deepEqual([hub.db.getRun(old.id).status, hub.db.getRun(old.id).error_message], ['failed', 'interrupted_by_restart']);
  const rerouted = hub.db.getRun(moved.id);
  assert.equal(rerouted.approval_assignee_id, gm.id);
  assert.deepEqual(JSON.parse(rerouted.escalation_trail_json).map(step => [step.from_agent_id, step.auto]), [[archived.id, true]]);
  const reviews = hub.db.listRuns(gm.id).filter(run => run.source === 'approval');
  assert.deepEqual(reviews.map(run => run.status), ['failed', 'running', 'queued']);
  assert.ok(reviews[2].prompt.includes(moved.id));
  assert.equal((await hub.mcp(gm, 'list_pending_approvals', {})).dispatches.length, 2);
});
