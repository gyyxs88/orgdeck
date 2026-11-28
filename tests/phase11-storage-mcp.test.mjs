import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HubDatabase } from '../src/db.mjs';
import { createWecomNotifier } from '../src/notifier.mjs';
import { client } from './fixtures/mcp.mjs';

const createAgent = (db, name, role = 'worker') => db.createAgent({ name, role, engine: 'agy', cwd: process.cwd() });

test('old runs retain data and events through migration, and reviews jump the queue', t => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-hub-phase11-'));
  const filename = join(directory, 'hub.sqlite');
  let db;
  t.after(() => {
    db?.close();
    rmSync(directory, { recursive: true, force: true });
  });

  const previous = new HubDatabase(filename);
  let old;
  let event;
  try {
    const agent = createAgent(previous, '主管', 'manager');
    old = previous.createRun({ agent_id: agent.id, prompt: '旧任务' });
    event = previous.appendEvent(old, 1, 'status', { status: 'queued' });
    previous.sqlite.exec(`
      ALTER TABLE runs DROP COLUMN priority;
      ALTER TABLE runs DROP COLUMN approval_assignee_id;
      ALTER TABLE runs DROP COLUMN escalation_trail_json;
    `);
  } finally {
    previous.close();
  }

  db = new HubDatabase(filename);
  assert.deepEqual([old.priority, old.approval_assignee_id, old.escalation_trail_json], [0, null, null]);
  assert.deepEqual(db.getRun(old.id), old);
  assert.deepEqual({ ...db.listEvents(old.id)[0] }, event);

  const newer = db.createRun({ agent_id: old.agent_id, source: 'approval', prompt: '较晚的审批', priority: 10 });
  const first = db.createRun({ agent_id: old.agent_id, source: 'approval', prompt: '第一件审批', priority: 10 });
  const next = db.createRun({ agent_id: old.agent_id, source: 'approval', prompt: '第二件审批', priority: 10 });
  const setCreatedAt = db.sqlite.prepare('UPDATE runs SET created_at = ? WHERE id = ?');
  setCreatedAt.run('2026-01-01T00:00:00.000Z', old.id);
  setCreatedAt.run('2026-01-01T00:00:01.000Z', first.id);
  setCreatedAt.run('2026-01-01T00:00:01.000Z', next.id);
  setCreatedAt.run('2026-01-01T00:00:02.000Z', newer.id);
  for (const expected of [first, next, newer, old]) {
    assert.equal(db.nextQueued(old.agent_id).id, expected.id);
    db.updateRun(expected.id, { status: 'completed' });
  }
  assert.equal(db.nextQueued(old.agent_id), undefined);
});

test('approval counts and assignee details reflect current routing and agent deletion', t => {
  const db = new HubDatabase(':memory:');
  t.after(() => db.close());
  const worker = createAgent(db, '员工');
  const manager = createAgent(db, '主管', 'manager');
  const escalation_trail_json = JSON.stringify([{ from_name: '主管', note: '请复核' }]);
  const human = db.createRun({ agent_id: worker.id, prompt: '人工审批', status: 'pending_approval' });
  const internal = db.createRun({
    agent_id: worker.id, prompt: '内部审理', status: 'pending_approval',
    priority: 5, approval_assignee_id: manager.id, escalation_trail_json,
  });
  assert.deepEqual([internal.priority, internal.approval_assignee_id, internal.escalation_trail_json],
    [5, manager.id, escalation_trail_json]);
  const finished = db.createRun({ agent_id: worker.id, prompt: '已结束的记录', status: 'completed' });
  const updated = db.updateRun(finished.id, { priority: 7, approval_assignee_id: manager.id, escalation_trail_json });
  assert.deepEqual([updated.priority, updated.approval_assignee_id, updated.escalation_trail_json],
    [7, manager.id, escalation_trail_json]);

  const counts = id => {
    const { pending_approvals, internal_approvals } = db.listAgents().find(agent => agent.id === id);
    return [pending_approvals, internal_approvals];
  };
  const approvals = () => db.listApprovals().map(run => [run.id, run.assignee_name, run.assignee_role]);
  assert.deepEqual(counts(worker.id), [1, 1]);
  assert.deepEqual(counts(manager.id), [0, 0]);
  assert.deepEqual(approvals(), [[human.id, null, null], [internal.id, manager.name, manager.role]]);

  assert.equal(db.deleteAgent(manager.id), true);
  assert.equal(db.getRun(internal.id).approval_assignee_id, null);
  assert.equal(db.getRun(internal.id).escalation_trail_json, escalation_trail_json);
  assert.equal(db.getRun(finished.id).approval_assignee_id, null);
  assert.deepEqual(counts(worker.id), [2, 0]);
  assert.deepEqual(approvals(), [[human.id, null, null], [internal.id, null, null]]);
});

test('cancelQueuedRun stops only the requested queued run and records a single status event', t => {
  const db = new HubDatabase(':memory:');
  t.after(() => db.close());
  const agent = createAgent(db, '主管', 'manager');
  const review = db.createRun({ agent_id: agent.id, prompt: '待启动审批', source: 'approval' });
  const other = db.createRun({ agent_id: agent.id, prompt: '普通任务' });
  const running = db.createRun({ agent_id: agent.id, prompt: '正在运行', status: 'running' });
  db.appendEvent(review, 1, 'status', { status: 'queued' });

  const { run, event } = db.cancelQueuedRun(review.id);
  assert.equal(run.id, review.id);
  assert.equal(run.status, 'stopped');
  assert.ok(Number.isFinite(Date.parse(run.finished_at)));
  assert.deepEqual(db.getRun(review.id), run);
  assert.equal(event.type, 'status');
  assert.equal(event.seq, 2);
  assert.deepEqual(JSON.parse(event.payload_json), {
    status: 'stopped', agentStatus: agent.status, source: 'approval', reason: 'resolved',
  });
  assert.equal(db.cancelQueuedRun(review.id), null);
  assert.equal(db.cancelQueuedRun(running.id), null);
  assert.equal(db.cancelQueuedRun('missing'), null);
  assert.deepEqual(db.getRun(running.id), running);
  assert.deepEqual(db.listEvents(running.id), []);
  assert.deepEqual({ ...db.listEvents(review.id).at(-1) }, event);
  assert.equal(db.listEvents(review.id).length, 2);
  assert.deepEqual(db.nextQueued(agent.id), other);
  assert.equal(JSON.parse(db.cancelQueuedRun(other.id, 'human_decided').event.payload_json).reason, 'human_decided');
});

test('WeCom stays quiet during internal review and includes the trail when notifying a human', async () => {
  const messages = [];
  const notify = createWecomNotifier({
    webhook: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=test',
    fetchImpl: async (_url, { body }) => {
      messages.push(JSON.parse(body).markdown.content);
      return Response.json({ errcode: 0 });
    },
  });
  const agent = { name: '员工', engine: 'agy' };
  const dispatch = { status: 'pending_approval', approval_assignee_id: 'manager', prompt: '高危派发' };
  const review = { source: 'approval', status: 'completed', final_text: '审批结束' };
  const interaction = { assignee_type: 'agent', kind: 'user_input' };
  await notify(agent, { status: 'running' }, undefined, interaction);
  await notify(agent, dispatch);
  await notify(agent, review);
  await notify(agent, { ...review, status: 'failed' });
  assert.deepEqual(messages, []);

  const trail = [
    { from_name: '主管', from_role: 'manager', note: '请核实\n<范围>' },
    { from_role: 'gm', note: '复'.repeat(81) },
  ];
  await notify(agent, { ...review, escalation_trail_json: JSON.stringify([{ from_name: '旧意见', note: '旧' }]) },
    undefined, { ...interaction, assignee_type: 'human', escalation_trail: trail });
  await notify(agent, { ...dispatch, approval_assignee_id: null, escalation_trail_json: JSON.stringify(trail) });
  await notify(agent, { ...review, escalation_trail_json: '{' }, '超过链深');

  assert.equal(messages.length, 3);
  assert.match(messages[0], /待用户答复[\s\S]+角色提问/);
  assert.match(messages[1], /待人工审批[\s\S]+高危派发/);
  const summary = '\n> 审批意见：主管：请核实 &lt;范围&gt; → gm：' + '复'.repeat(80);
  assert.ok(messages[0].endsWith(summary));
  assert.ok(messages[1].endsWith(summary));
  assert.doesNotMatch(messages[0], /旧意见/);
  assert.match(messages[2], /链深熔断[\s\S]+超过链深$/);
});

test('MCP exposes the three approval tools with their input schemas and instructions', async t => {
  const mcp = client(t, {});
  const { instructions } = await mcp.request('initialize', { protocolVersion: '2025-11-25' });
  assert.match(instructions, /收到逐级审批任务时，能自行决断的直接调用 decide_approval 放行或驳回；涉及高风险或拿不准的，附清晰建议调用 escalate_approval 升级给上级，处理完立即结束本轮。$/);
  const { tools } = await mcp.request('tools/list');
  const string = { type: 'string' };
  const targetType = { enum: ['interaction', 'dispatch'] };
  for (const [name, properties, required] of [
    ['list_pending_approvals', { includeSubordinateReviews: { type: 'boolean' } }, []],
    ['decide_approval', {
      targetType, id: string, decision: { enum: ['approve', 'reject'] }, reason: string, response: { type: 'object' },
    }, ['targetType', 'id']],
    ['escalate_approval', { targetType, id: string, note: string }, ['targetType', 'id', 'note']],
  ]) {
    const definition = tools.find(tool => tool.name === name);
    assert.ok(definition, name);
    assert.deepEqual(definition.inputSchema, { type: 'object', properties, required, additionalProperties: false });
  }
});
