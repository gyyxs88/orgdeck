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

test('approving multiple decisions rapidly coalesces queued decisions into one combined GM turn', async t => {
  const hub = await testHub(t);
  const [gm] = hub.db.listAgents();

  const d1 = hub.db.createDecision({
    agent_id: gm.id, title: '事项一：数据库迁移窗口', summary: '选时间窗口', options: [{ label: '今晚 23:00', recommended: true }, { label: '明早 06:00' }],
  });
  const d2 = hub.db.createDecision({
    agent_id: gm.id, title: '事项二：广告预算调整', summary: '预算方向', options: [{ label: '维持当前' }, { label: '加投 20%' }],
  });
  const d3 = hub.db.createDecision({
    agent_id: gm.id, title: '事项三：邮件对外发送', summary: '确认文案', options: [{ label: '立即发送' }, { label: '先改第二段' }],
  });

  // 1st click starts GM immediately.
  const r1 = await (await fetch(hub.url + `/api/decisions/${d1.id}/decide`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ choice: '今晚 23:00' }),
  })).json();
  assert.equal(r1.queued, false);
  assert.equal(r1.merged, false);
  await until(() => hub.turns.has(gm.id));

  // 2nd click enters GM's queue.
  const r2 = await (await fetch(hub.url + `/api/decisions/${d2.id}/decide`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ choice: '加投 20%' }),
  })).json();
  assert.equal(r2.queued, true);
  assert.equal(r2.merged, false);

  // 3rd click while GM is still busy automatically coalesces into the queued run from #2!
  const r3 = await (await fetch(hub.url + `/api/decisions/${d3.id}/decide`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ choice: '立即发送', note: '抄送财务' }),
  })).json();
  assert.equal(r3.queued, true);
  assert.equal(r3.merged, true);
  assert.equal(r3.run.id, r2.run.id);
  assert.equal(r3.decision.decided_run_id, r2.run.id);

  // Finish turn 1 -> GM receives ONE combined turn containing BOTH decision #2 and decision #3!
  hub.finish(gm.id, { text: '已安排今晚 23:00 迁移' });
  const combinedTurn = await until(() => {
    const active = hub.turns.get(gm.id);
    return active && active.prompt.includes('事项二：广告预算调整') ? active : null;
  });
  assert.match(combinedTurn.prompt, /已自动合并 2 条拍板/);
  assert.match(combinedTurn.prompt, /事项二：广告预算调整/);
  assert.match(combinedTurn.prompt, /加投 20%/);
  assert.match(combinedTurn.prompt, /事项三：邮件对外发送/);
  assert.match(combinedTurn.prompt, /立即发送/);
  assert.match(combinedTurn.prompt, /抄送财务/);

  hub.finish(gm.id, { text: '已统筹处理两项拍板' });
  await until(() => hub.db.getAgent(gm.id).status === 'idle');
});

test('POST /api/decisions/decide-batch atomically decides multiple items and dispatches ONE combined GM turn', async t => {
  const hub = await testHub(t);
  const [gm] = hub.db.listAgents();

  const d1 = hub.db.createDecision({
    agent_id: gm.id, title: '事项 A：定价策略', summary: '定档', options: [{ label: '99 元/月' }, { label: '199 元/月' }],
  });
  const d2 = hub.db.createDecision({
    agent_id: gm.id, title: '事项 B：灰度范围', summary: '多选', options: [{ label: '内部群' }, { label: '老客户' }], multi_select: true,
  });
  const d3 = hub.db.createDecision({
    agent_id: gm.id, title: '事项 C：发布窗口', summary: '选时间', options: [{ label: '周三晚' }, { label: '周五晚' }],
  });

  // Invalid batch (duplicate id) fails atomically without mutating any item.
  const badRes = await fetch(hub.url + '/api/decisions/decide-batch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ items: [{ id: d1.id, choice: '99 元/月' }, { id: d1.id, choice: '199 元/月' }] }),
  });
  assert.equal(badRes.status, 400);
  assert.equal(hub.db.getDecision(d1.id).status, 'pending');

  // Batch submit all 3 items at once -> ONE single run dispatched to GM containing all 3!
  const res = await fetch(hub.url + '/api/decisions/decide-batch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      items: [
        { id: d1.id, choice: '199 元/月', note: '先按季度收款' },
        { id: d2.id, choices: ['内部群', '老客户'] },
        { id: d3.id, note: '改到下周一上午' },
      ],
    }),
  });
  assert.equal(res.status, 200);
  const payload = await res.json();
  assert.equal(payload.count, 3);
  assert.equal(payload.runs.length, 1);
  assert.equal(payload.queued, false);
  for (const d of payload.decisions) {
    assert.equal(d.status, 'decided');
    assert.equal(d.decided_run_id, payload.runs[0].id);
  }
  assert.equal(payload.decisions[1].decision_choice, '内部群；老客户');
  assert.equal(payload.decisions[2].decision_choice, '自定义指示');
  assert.equal(payload.decisions[2].decision_note, '改到下周一上午');

  const gmTurn = await until(() => hub.turns.get(gm.id));
  assert.match(gmTurn.prompt, /批量打包 3 条拍板/);
  assert.match(gmTurn.prompt, /事项 A：定价策略/);
  assert.match(gmTurn.prompt, /199 元\/月/);
  assert.match(gmTurn.prompt, /内部群；老客户/);
  assert.match(gmTurn.prompt, /改到下周一上午/);

  // Re-submitting already decided batch returns 409 CONFLICT.
  const dupRes = await fetch(hub.url + '/api/decisions/decide-batch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ items: [{ id: d1.id, choice: '99 元/月' }] }),
  });
  assert.equal(dupRes.status, 409);

  hub.finish(gm.id, { text: '已统一按 3 项打包拍板安排执行' });
  await until(() => hub.db.getAgent(gm.id).status === 'idle');
});
