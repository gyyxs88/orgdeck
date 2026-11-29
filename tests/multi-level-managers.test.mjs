import assert from 'node:assert/strict';
import test from 'node:test';
import { testHub, until } from './fixtures/hub.mjs';
import { client, turn } from './fixtures/mcp.mjs';

async function connect(t, hub, caller) {
  const { context, run } = await turn(hub, caller);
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

test('multi-level managers can build and govern their own subtree while staying isolated from peers and cycles', async t => {
  const hub = await testHub(t);
  const [gm] = hub.db.listAgents();
  const base = { engine: 'agy', cwd: hub.cwd };
  const director = hub.db.createAgent({ ...base, name: '研发主管', role: 'manager', parent_agent_id: gm.id, auto_report_to: gm.id });
  const peer = hub.db.createAgent({ ...base, name: '运营主管', role: 'manager', parent_agent_id: gm.id, auto_report_to: gm.id });
  const peerWorker = hub.db.createAgent({ ...base, name: '运营专员', role: 'worker', parent_agent_id: peer.id });

  const dirMcp = await connect(t, hub, director);
  const projA = await dirMcp.call('create_agent', { ...base, name: '项目A经理', role: 'manager' });
  const projB = await dirMcp.call('create_agent', { ...base, name: '项目B经理', role: 'manager' });
  assert.deepEqual([projA.parent_agent_id, projA.auto_report_to], [director.id, director.id]);

  // Director can create a worker directly under its subordinate manager and reparent within its subtree.
  const workerA = await dirMcp.call('create_agent', { ...base, name: '项目A开发', role: 'worker', parent_agent_id: projA.id });
  assert.deepEqual([workerA.parent_agent_id, workerA.auto_report_to], [projA.id, projA.id]);
  const moved = await dirMcp.call('update_agent', { agentId: workerA.id, parent_agent_id: projB.id, auto_report_to: projB.id });
  assert.deepEqual([moved.parent_agent_id, moved.auto_report_to], [projB.id, projB.id]);

  // Director sees its full subtree, never GM or peer department.
  const dirList = (await dirMcp.call('list_agents')).map(a => a.id);
  assert.deepEqual(new Set(dirList), new Set([director.id, projA.id, projB.id, workerA.id]));
  assert.ok(!dirList.includes(gm.id) && !dirList.includes(peer.id) && !dirList.includes(peerWorker.id));

  // Sub-manager sees only itself and its own subtree, cannot touch director or sibling sub-manager.
  const projBMcp = await connect(t, hub, projB);
  assert.deepEqual(new Set((await projBMcp.call('list_agents')).map(a => a.id)), new Set([projB.id, workerA.id]));
  await projBMcp.expectError('read_agent', { agentId: director.id }, 403, 'FORBIDDEN');
  await projBMcp.expectError('read_agent', { agentId: projA.id }, 403, 'FORBIDDEN');
  await projBMcp.expectError('update_agent', { agentId: workerA.id, parent_agent_id: projA.id }, 403, 'FORBIDDEN');

  // Cycle prevention through both REST and MCP.
  const cycleRes = await fetch(hub.url + '/api/agents/' + director.id, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ parent_agent_id: projB.id }),
  });
  assert.equal(cycleRes.status, 400);
  assert.equal((await cycleRes.json()).error, 'INVALID_PARENT');

  // Director can also reparent projA under projB, and cannot create a cycle projB -> projA afterwards.
  assert.equal((await dirMcp.call('update_agent', { agentId: projA.id, parent_agent_id: projB.id })).parent_agent_id, projB.id);
  await dirMcp.expectError('update_agent', { agentId: projB.id, parent_agent_id: projA.id }, 400, 'INVALID_PARENT');

  // Director can manage schedules and delete agents in its subtree, but never peers.
  const sched = await dirMcp.call('create_schedule', {
    agentId: workerA.id, name: '巡检', cron_expr: '0 9 * * *', prompt: '检查构建',
  });
  assert.equal(sched.agent_id, workerA.id);
  await dirMcp.expectError('create_schedule', {
    agentId: peerWorker.id, name: '越权', cron_expr: '0 9 * * *', prompt: '越权',
  }, 403, 'FORBIDDEN');

  // Finish running turns and clean up.
  hub.finish(projB.id);
  await until(() => hub.db.getRun(projBMcp.run.id).status === 'completed');
  assert.deepEqual(await dirMcp.call('delete_agent', { agentId: workerA.id }), { deleted: true, agentId: workerA.id });
  hub.finish(director.id);
  await until(() => hub.db.getRun(dirMcp.run.id).status === 'completed');
});

test('4-level hierarchy escalates approvals worker -> sub-manager -> director -> GM -> human and allows ancestor override', async t => {
  const activeTurns = new Map();
  const adapter = {
    interactive: true,
    runTurn(agent, prompt, { hubContext, onInteraction }) {
      const { promise, resolve } = Promise.withResolvers();
      const finish = (text = '完成') => {
        activeTurns.delete(agent.id);
        resolve({ exitCode: 0, sessionId: agent.session_id ?? 'sess-' + agent.id, final: { text } });
      };
      activeTurns.set(agent.id, { agent, prompt, hubContext, onInteraction, finish });
      return { done: promise, interrupt: () => finish('已停止') };
    },
  };
  const hub = await testHub(t, { getAdapter: () => adapter, enableCron: false });
  const [gm] = hub.db.listAgents();
  const add = fields => hub.db.createAgent({ engine: 'codex', cwd: hub.cwd, ...fields });
  const director = add({ name: '研发主管', role: 'manager', parent_agent_id: gm.id });
  const projMgr = add({ name: '项目经理', role: 'manager', parent_agent_id: director.id });
  const worker = add({ name: '项目员工', role: 'worker', parent_agent_id: projMgr.id });

  const workerRun = hub.scheduler.sendTask(worker.id, '执行发布脚本').run;
  const workerTurn = await until(() => activeTurns.get(worker.id));
  const decisionPromise = workerTurn.onInteraction({
    kind: 'command_approval', method: 'item/commandExecution/requestApproval', params: { command: 'deploy.sh' },
  });

  // 1. Assigned to sub-manager (projMgr), who escalates to director.
  const [interaction] = hub.scheduler.listPendingInteractions(worker.id);
  assert.equal(interaction.assignee_agent_id, projMgr.id);
  const projReview = await until(() => activeTurns.get(projMgr.id));
  const projMcp = client(t, projReview.hubContext);
  const esc1 = await projMcp.tool('escalate_approval', { targetType: 'interaction', id: interaction.id, note: '涉及跨项目发布，请研发主管拍板' });
  assert.equal(esc1.isError, false);
  assert.equal(esc1.value.toAgentId, director.id);
  projReview.finish('已升级给研发主管');

  // 2. Assigned to director, who escalates to GM.
  const dirReview = await until(() => activeTurns.get(director.id));
  const dirMcp = client(t, dirReview.hubContext);
  const esc2 = await dirMcp.tool('escalate_approval', { targetType: 'interaction', id: interaction.id, note: '涉及线上变更，请总经理拍板' });
  assert.equal(esc2.isError, false);
  assert.equal(esc2.value.toAgentId, gm.id);
  dirReview.finish('已升级给总经理');

  // 3. Assigned to GM, who decides directly.
  const gmReview = await until(() => activeTurns.get(gm.id));
  const gmMcp = client(t, gmReview.hubContext);
  const decided = await gmMcp.tool('decide_approval', { targetType: 'interaction', id: interaction.id, response: { decision: 'accept' } });
  assert.equal(decided.isError, false);
  assert.deepEqual(await decisionPromise, { decision: 'accept' });
  gmReview.finish('已批准');

  // 4. Ancestor manager (director) can also view & override a review currently assigned to projMgr.
  const secondDecision = workerTurn.onInteraction({
    kind: 'command_approval', method: 'item/commandExecution/requestApproval', params: { command: 'npm run build' },
  });
  const [secondInteraction] = hub.scheduler.listPendingInteractions(worker.id);
  assert.equal(secondInteraction.assignee_agent_id, projMgr.id);
  await until(() => activeTurns.get(projMgr.id));

  const dirTurn = hub.scheduler.sendTask(director.id, '代批检查').run;
  const dirActive = await until(() => activeTurns.get(director.id));
  const dirOverrideMcp = client(t, dirActive.hubContext);
  const pending = (await dirOverrideMcp.tool('list_pending_approvals', { includeSubordinateReviews: true })).value;
  assert.ok(pending.interactions.some(item => item.id === secondInteraction.id));
  const override = await dirOverrideMcp.tool('decide_approval', {
    targetType: 'interaction', id: secondInteraction.id, response: { decision: 'accept' },
  });
  assert.equal(override.isError, false);
  assert.deepEqual(await secondDecision, { decision: 'accept' });

  activeTurns.get(projMgr.id)?.finish('已完成');
  dirActive.finish('已完成');
  workerTurn.finish('已完成');
  await until(() => hub.db.getRun(workerRun.id).status === 'completed');
  await until(() => hub.db.getRun(dirTurn.id).status === 'completed');
});
