import assert from 'node:assert/strict';
import test from 'node:test';
import { testHub } from './fixtures/hub.mjs';
import { client, turn } from './fixtures/mcp.mjs';

test('GM manages ongoing topics via MCP, user replies bind to topic context, and runs API supports source/topic filtering', async t => {
  const hub = await testHub(t, { enableCron: false });
  const [gm] = hub.db.listAgents();
  const manager = hub.db.createAgent({
    name: '项目主管', role: 'manager', engine: 'codex', cwd: hub.cwd, parent_agent_id: gm.id,
  });

  // Seed mixed runs on GM (callback + cron + user) to verify sourceGroup filtering
  const cbRun = hub.db.createRun({ agent_id: gm.id, source: 'callback', prompt: '下属汇报 1', status: 'completed' });
  const cronRun = hub.db.createRun({ agent_id: gm.id, source: 'cron', prompt: '定时巡检 1', status: 'completed' });

  const gmTurn = await turn(hub, gm);
  const mgrTurn = await turn(hub, manager);
  const gmMcp = client(t, gmTurn.context);
  const mgrMcp = client(t, mgrTurn.context);

  // Non-GM callers cannot create or list GM topics
  const denied = await mgrMcp.tool('manage_topic', { action: 'open', title: '越权议题' });
  assert.equal(denied.isError, true);
  assert.equal(denied.value.status, 403);

  // GM opens an ongoing discussion topic
  const opened = await gmMcp.tool('manage_topic', {
    action: 'open',
    title: '三站付费转化方案',
    summary: '已拿到 30 天转化漏斗，准备分两步优化。',
    next_question: '先改定价页还是先补付费弹窗？',
    priority: 'high',
  });
  assert.equal(opened.isError, false, JSON.stringify(opened.value));
  const topic = opened.value.topic;
  assert.equal(topic.status, 'open');
  assert.equal(topic.priority, 'high');
  assert.equal(topic.created_run_id, gmTurn.run.id);

  // GM updates consensus and focus
  const updated = await gmMcp.tool('manage_topic', {
    action: 'update',
    id: topic.id,
    summary: '已确认先保付费弹窗体验，再做定价实验。',
    next_question: '灰度流量比例设 20% 还是 50%？',
  });
  assert.equal(updated.isError, false, JSON.stringify(updated.value));
  assert.match(updated.value.topic.next_question, /20%/);

  // GM lists open topics
  const listed = await gmMcp.tool('list_topics', { status: 'open' });
  assert.equal(listed.isError, false);
  assert.equal(listed.value.items.length, 1);
  assert.equal(listed.value.items[0].id, topic.id);

  // Finish current GM turn before user sends a topic-bound follow-up
  hub.finish(gm.id);

  // User replies under the topic via REST
  const replyRes = await fetch(hub.url + `/api/agents/${gm.id}/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: '先放 20% 观察三天。', topicId: topic.id, queue: true }),
  });
  assert.equal(replyRes.status, 202);
  const replyRun = await replyRes.json();
  assert.equal(replyRun.topic_id, topic.id);
  assert.equal(replyRun.prompt, '先放 20% 观察三天。');

  // Verify scheduler injected the topic context header into the prompt sent to the engine
  await new Promise(r => setTimeout(r, 60));
  const currentTurn = hub.turns.get(gm.id);
  assert.ok(currentTurn);
  assert.match(currentTurn.prompt, /持续议题续聊：三站付费转化方案/);
  assert.match(currentTurn.prompt, /先放 20% 观察三天。/);

  // REST sourceGroup and topicId filters work cleanly
  const userRuns = await fetch(hub.url + `/api/agents/${gm.id}/runs?sourceGroup=user`).then(r => r.json());
  assert.ok(userRuns.length >= 2);
  assert.ok(userRuns.every(r => r.source === 'user'));

  const autoRuns = await fetch(hub.url + `/api/agents/${gm.id}/runs?sourceGroup=auto`).then(r => r.json());
  assert.deepEqual(autoRuns.map(r => r.id), [cbRun.id, cronRun.id]);

  const topicRuns = await fetch(hub.url + `/api/agents/${gm.id}/runs?topicId=${topic.id}`).then(r => r.json());
  assert.deepEqual(topicRuns.map(r => r.id), [gmTurn.run.id, replyRun.id]);

  // GM resolves the topic once concluded
  const gmTurn2Ctx = hub.scheduler.getHubContext(gm, replyRun);
  const gmMcp2 = client(t, gmTurn2Ctx);
  const resolved = await gmMcp2.tool('manage_topic', {
    action: 'resolve',
    id: topic.id,
    resolution: '定案：先放 20% 流量灰度三天，已转交运营执行。',
  });
  assert.equal(resolved.isError, false, JSON.stringify(resolved.value));
  assert.equal(resolved.value.topic.status, 'resolved');
  assert.equal(resolved.value.topic.next_question, null);
  assert.ok(resolved.value.topic.resolved_at);

  const restTopics = await fetch(hub.url + `/api/agents/${gm.id}/topics?status=all`).then(r => r.json());
  assert.equal(restTopics.length, 1);
  assert.equal(restTopics[0].status, 'resolved');
  assert.equal(restTopics[0].run_count, 2);

  hub.finish(gm.id);
  hub.finish(manager.id);
});

test('REST /api/history/search and /api/runs/:id search full history across single or all agents including events', async t => {
  const hub = await testHub(t);
  const { db } = hub;
  const [gm] = db.listAgents();
  const mgr = db.createAgent({
    name: '增长主管', role: 'manager', engine: 'codex', cwd: hub.cwd,
    parent_agent_id: gm.id, auto_report_to: gm.id,
  });

  const r1 = db.createRun({ agent_id: gm.id, source: 'user', status: 'completed', prompt: '聊聊 DemoApp 留存实验' });
  db.updateRun(r1.id, { final_text: '留存实验建议分三步走' });
  const r2 = db.createRun({ agent_id: gm.id, source: 'callback', status: 'completed', prompt: '下属汇报' });
  db.updateRun(r2.id, { final_text: '常规汇报内容' });
  db.appendEvent(r2, 1, 'tool_result', { output: 'SECRET_TOOL_TOKEN_9981' });
  const r3 = db.createRun({ agent_id: mgr.id, source: 'user', status: 'completed', prompt: 'DemoApp 渠道投放计划' });
  db.updateRun(r3.id, { final_text: '首周预算 500 美元' });

  // Single-agent keyword search
  const s1 = await fetch(hub.url + `/api/history/search?q=DemoApp&agentId=${gm.id}`).then(r => r.json());
  assert.equal(s1.total, 1);
  assert.equal(s1.items[0].runId, r1.id);
  assert.match(s1.items[0].matchedSnippet, /DemoApp/);

  // Cross-agent company-wide search
  const sAll = await fetch(hub.url + '/api/history/search?q=DemoApp').then(r => r.json());
  assert.equal(sAll.total, 2);
  assert.deepEqual(new Set(sAll.items.map(i => i.runId)), new Set([r1.id, r3.id]));

  // Search inside tool events only when includeEvents=1
  const sNoEv = await fetch(hub.url + `/api/history/search?q=SECRET_TOOL_TOKEN_9981&agentId=${gm.id}`).then(r => r.json());
  assert.equal(sNoEv.total, 0);
  const sWithEv = await fetch(hub.url + `/api/history/search?q=SECRET_TOOL_TOKEN_9981&agentId=${gm.id}&includeEvents=1`).then(r => r.json());
  assert.equal(sWithEv.total, 1);
  assert.equal(sWithEv.items[0].runId, r2.id);

  // Single-run detail endpoint returns full text + events + agent_name
  const detail = await fetch(hub.url + `/api/runs/${r2.id}`).then(r => r.json());
  assert.equal(detail.id, r2.id);
  assert.equal(detail.agent_name, gm.name);
  assert.equal(detail.final_text, '常规汇报内容');
  assert.equal(detail.events.length, 1);
  assert.equal(detail.events[0].payload.output, 'SECRET_TOOL_TOKEN_9981');
});
