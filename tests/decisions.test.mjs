import assert from 'node:assert/strict';
import test from 'node:test';
import { testHub, until } from './fixtures/hub.mjs';
import { client, turn } from './fixtures/mcp.mjs';

test('GM decision approval board supports MCP request/list/cancel, manager 403 isolation, and boss decide dispatch', async t => {
  const hub = await testHub(t);
  const [gm] = hub.db.listAgents();
  const manager = hub.db.createAgent({
    name: '项目主管', role: 'manager', engine: 'codex', cwd: hub.cwd, parent_agent_id: gm.id,
  });

  const sseEvents = [];
  const unsub = hub.scheduler.subscribe(ev => {
    if (ev.type === 'decision_created' || ev.type === 'decision_updated') sseEvents.push(ev);
  });
  t.after(unsub);

  const gmTurn = await turn(hub, gm);
  const mgrTurn = await turn(hub, manager);
  const gmMcp = client(t, gmTurn.context);
  const mgrMcp = client(t, mgrTurn.context);

  // 1. Non-GM cannot register, list, or cancel boss decisions.
  const mgrBlocked = await mgrMcp.tool('request_decision', {
    title: '越权请示', summary: '主管不应绕过总经理直接发给老板', options: ['方案A', '方案B'],
  });
  assert.equal(mgrBlocked.isError, true);
  assert.equal(mgrBlocked.value.status, 403);

  const mgrListBlocked = await mgrMcp.tool('list_decisions', {});
  assert.equal(mgrListBlocked.isError, true);
  assert.equal(mgrListBlocked.value.status, 403);

  // 1b. GM must supply at least 2 concrete options (no lazy empty options).
  const missingOpts = await gmMcp.tool('request_decision', {
    title: '缺少选项', summary: '测试必须传 options',
  });
  assert.equal(missingOpts.isError, true);
  assert.equal(missingOpts.value.status, 400);

  const singleOpt = await gmMcp.tool('request_decision', {
    title: '只有一个选项', summary: '测试至少 2 个选项', options: ['唯一方案'],
  });
  assert.equal(singleOpt.isError, true);
  assert.equal(singleOpt.value.status, 400);

  // 2. GM registers two decision items (one urgent with recommended option, one multi-select).
  const created1 = await gmMcp.tool('request_decision', {
    title: '确认 212 服务器扩容方案',
    summary: '当前 SSD 占用 88%，需决定是否优先迁出冷数据到机械盘。',
    recommendation: '方案 A 零停机且成本最低。',
    options: [
      { label: '方案 A：迁冷数据至机械盘', description: '约 20 分钟，无服务中断', recommended: true },
      '方案 B：直接采购新 SSD',
      '方案 C：暂缓观察一周',
    ],
    urgency: 'high',
  });
  assert.equal(created1.isError, false);
  const d1 = created1.value.decision;
  assert.equal(d1.status, 'pending');
  assert.equal(d1.urgency, 'high');
  assert.equal(d1.multi_select, false);
  assert.deepEqual(d1.options, [
    { label: '方案 A：迁冷数据至机械盘', description: '约 20 分钟，无服务中断', recommended: true },
    { label: '方案 B：直接采购新 SSD' },
    { label: '方案 C：暂缓观察一周' },
  ]);
  assert.equal(created1.value.pendingCount, 1);

  const created2 = await gmMcp.tool('request_decision', {
    title: '确认首批上线站点范围',
    summary: '请选择本周优先灰度放量的站点（可多选）。',
    options: ['站点 A', '站点 B', '站点 C'],
    multiSelect: true,
  });
  assert.equal(created2.isError, false);
  const d2 = created2.value.decision;
  assert.equal(d2.multi_select, true);

  // 3. Agents API reflects pending_decisions count on GM.
  const agentsRes = await fetch(hub.url + '/api/agents');
  assert.equal(agentsRes.status, 200);
  const agents = await agentsRes.json();
  const gmRow = agents.find(a => a.id === gm.id);
  assert.equal(gmRow.pending_decisions, 2);

  // 4. GM lists pending decisions and cancels the stale one.
  const listed = await gmMcp.tool('list_decisions', { status: 'pending' });
  assert.equal(listed.isError, false);
  assert.equal(listed.value.items.length, 2);
  assert.equal(listed.value.items[0].id, d1.id); // high urgency first

  const cancelled = await gmMcp.tool('cancel_decision', { id: d2.id, reason: '暂不调整' });
  assert.equal(cancelled.isError, false);
  assert.equal(cancelled.value.decision.status, 'cancelled');

  // Finish GM's current turn so we can cleanly verify the boss decision triggers a new turn on GM.
  hub.finish(gm.id, { text: '已登记审批看板，等待老板拍板' });
  hub.finish(manager.id, { text: 'ok' });
  await until(() => hub.db.getAgent(gm.id).status === 'idle');

  // 5. Boss decides on d1 via REST API -> marks decided and dispatches a structured run to GM.
  const decideRes = await fetch(hub.url + `/api/decisions/${d1.id}/decide`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ choice: '方案 A：迁冷数据至机械盘', note: '今晚低峰期执行' }),
  });
  assert.equal(decideRes.status, 200);
  const decidedPayload = await decideRes.json();
  assert.equal(decidedPayload.decision.status, 'decided');
  assert.equal(decidedPayload.decision.decision_choice, '方案 A：迁冷数据至机械盘');
  assert.equal(decidedPayload.decision.decision_note, '今晚低峰期执行');
  assert.ok(decidedPayload.decision.decided_run_id);
  assert.equal(decidedPayload.run.id, decidedPayload.decision.decided_run_id);

  // Verify GM actually received the decision prompt.
  const gmNextTurn = await until(() => hub.turns.get(gm.id));
  assert.match(gmNextTurn.prompt, /审批看板拍板结果/);
  assert.match(gmNextTurn.prompt, /确认 212 服务器扩容方案/);
  assert.match(gmNextTurn.prompt, /方案 A：迁冷数据至机械盘/);
  assert.match(gmNextTurn.prompt, /今晚低峰期执行/);

  // 6. Duplicate decide returns 409 CONFLICT.
  const dupRes = await fetch(hub.url + `/api/decisions/${d1.id}/decide`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ choice: '重复提交' }),
  });
  assert.equal(dupRes.status, 409);

  // 7. Boss can also submit multi-select choices or ignore/cancel a pending decision via REST without waking GM.
  const gmMcp2 = client(t, gmNextTurn.context);
  const created3 = await gmMcp2.tool('request_decision', {
    title: '临时测试事项', summary: '测试忽略关闭', options: ['继续', '取消'],
  });
  const createdMulti = await gmMcp2.tool('request_decision', {
    title: '挑选要开启的模块', summary: '可多选', options: ['模块甲', '模块乙', '模块丙'], multiSelect: true,
  });
  hub.finish(gm.id, { text: '按方案 A 执行' });
  await until(() => hub.db.getAgent(gm.id).status === 'idle');

  const ignoreRes = await fetch(hub.url + `/api/decisions/${created3.value.decision.id}/cancel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reason: '忽略关闭' }),
  });
  assert.equal(ignoreRes.status, 200);
  assert.equal((await ignoreRes.json()).decision.status, 'cancelled');
  assert.equal(hub.turns.get(gm.id), undefined); // GM was NOT woken up

  const multiRes = await fetch(hub.url + `/api/decisions/${createdMulti.value.decision.id}/decide`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ choices: ['模块甲', '模块丙'] }),
  });
  assert.equal(multiRes.status, 200);
  assert.equal((await multiRes.json()).decision.decision_choice, '模块甲；模块丙');
  await until(() => hub.turns.get(gm.id));
  hub.finish(gm.id, { text: '已开启模块甲和模块丙' });
  await until(() => hub.db.getAgent(gm.id).status === 'idle');

  // 8. Verify GET /api/decisions and SSE events.
  const allRes = await fetch(hub.url + '/api/decisions?status=all');
  assert.equal(allRes.status, 200);
  const allItems = await allRes.json();
  assert.equal(allItems.length, 4);
  assert.ok(sseEvents.some(e => e.type === 'decision_created' && e.payload.decision.id === d1.id));
  assert.ok(sseEvents.some(e => e.type === 'decision_updated' && e.payload.decision.id === d1.id && e.payload.action === 'decided'));
});
