import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { HubDatabase } from '../src/db.mjs';
import { AgentScheduler } from '../src/scheduler.mjs';
import { createHubServer } from '../src/server.mjs';
import { testHub, until } from './fixtures/hub.mjs';

async function request(hub, path, { method = 'GET', body, headers, status = 200 } = {}) {
  const response = await fetch(hub.url + path, {
    method, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  const result = await response.json();
  assert.equal(response.status, status, JSON.stringify(result));
  return result;
}

const post = (hub, path, body, status) => request(hub, path, { method: 'POST', body, status });
const patch = (hub, id, body, status) => request(hub, '/api/agents/' + id, { method: 'PATCH', body, status });
const send = (hub, id, body) => post(hub, '/api/agents/' + id + '/send', body, 202);
const decide = (hub, runId, action, body, status) => post(hub, '/api/runs/' + runId + '/' + action, body, status);

const mcp = (hub, context, name, args, status) => request(hub, '/api/internal/mcp', {
  method: 'POST', status, body: { name, arguments: args },
  headers: {
    'x-hub-token': context.token, 'x-hub-caller-id': context.callerId, 'x-hub-caller-run-id': context.runId,
  },
});

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-hub-phase4-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function addAgent(hub, fields = {}) {
  return hub.db.createAgent({ name: '受派角色', role: 'worker', engine: 'codex', cwd: hub.cwd, ...fields });
}

async function sseEvents(reader, count) {
  const decoder = new TextDecoder();
  const events = [];
  let pending = '';
  while (events.length < count) {
    const { value, done } = await reader.read();
    assert.equal(done, false);
    pending += decoder.decode(value, { stream: true });
    const parts = pending.split('\n\n');
    pending = parts.pop();
    for (const part of parts) {
      const data = part.split('\n').find(line => line.startsWith('data: '));
      if (data) events.push(JSON.parse(data.slice(6)));
    }
  }
  return events;
}

for (const engine of ['agy', 'codex', 'claude', 'opencode', 'opencode-ssh']) {
  test('system prompt is injected once per session for ' + engine, async t => {
    const hub = await testHub(t);
    const location = engine === 'opencode-ssh'
      ? { cwd: '/srv/project', extra_config_json: { sshHost: 'local-fixture' } }
      : { cwd: hub.cwd };
    const agent = await post(hub, '/api/agents', {
      name: engine, role: 'worker', engine, ...location, system_prompt: '先核实再汇报', auto_report_to: null,
    }, 201);
    assert.equal(agent.system_prompt, '先核实再汇报');
    assert.equal(agent.require_approval, 0);
    const first = await send(hub, agent.id, { prompt: '原始任务\n第二行' });
    assert.equal((await until(() => hub.turns.get(agent.id))).prompt,
      '【角色岗位说明书（请严格遵守）】\n先核实再汇报\n\n【本轮任务】\n原始任务\n第二行');
    assert.equal(hub.db.getRun(first.id).prompt, '原始任务\n第二行');
    hub.finish(agent.id);
    await until(() => hub.db.getRun(first.id).status === 'completed');

    await patch(hub, agent.id, { system_prompt: '更新后的职责' });
    const resumed = await send(hub, agent.id, { prompt: '跟进' });
    assert.equal((await until(() => hub.turns.get(agent.id))).prompt, '跟进');
    hub.finish(agent.id);
    await until(() => hub.db.getRun(resumed.id).status === 'completed');

    assert.equal((await patch(hub, agent.id, { resetSession: true })).session_id, null);
    await send(hub, agent.id, { prompt: '开启新会话' });
    assert.match((await until(() => hub.turns.get(agent.id))).prompt, /更新后的职责\n\n【本轮任务】\n开启新会话$/);
  });
}

test('REST validates the Unicode system prompt limit and normalizes approval flags', async t => {
  const hub = await testHub(t);
  const fields = { role: 'worker', engine: 'codex', cwd: hub.cwd, name: '长度测试', auto_report_to: null };
  const tooLong = await post(hub, '/api/agents', { ...fields, system_prompt: '字'.repeat(16001) }, 400);
  assert.equal(tooLong.error, 'INVALID_INPUT');
  const long = '🙂'.repeat(16000);
  const agent = await post(hub, '/api/agents', { ...fields, system_prompt: long, require_approval: true }, 201);
  assert.deepEqual([agent.system_prompt, agent.require_approval], [long, 1]);
  assert.equal((await patch(hub, agent.id, { system_prompt: 123 }, 400)).error, 'INVALID_INPUT');
  assert.equal((await patch(hub, agent.id, { require_approval: 'false' }, 400)).error, 'INVALID_INPUT');
  const cleared = await patch(hub, agent.id, { system_prompt: null, require_approval: false });
  assert.deepEqual([cleared.system_prompt, cleared.require_approval], [null, 0]);
  await patch(hub, agent.id, { system_prompt: ' \n\t ' });
  await send(hub, agent.id, { prompt: '空白说明书' });
  assert.equal((await until(() => hub.turns.get(agent.id))).prompt, '空白说明书');
});

test('phase 4 migration preserves old rows and can run again', t => {
  let db;
  t.after(() => db?.close());
  const filename = join(temp(t), 'hub.sqlite');
  db = new HubDatabase(filename);
  const agent = db.createAgent({ name: '旧角色', role: 'gm', engine: 'agy', cwd: tmpdir() });
  const run = db.createRun({ agent_id: agent.id, prompt: '旧任务', status: 'completed' });
  db.appendEvent(run, 1, 'final', { text: '旧回报' });
  db.sqlite.exec([
    'ALTER TABLE agents DROP COLUMN system_prompt',
    'ALTER TABLE agents DROP COLUMN require_approval',
    'ALTER TABLE runs DROP COLUMN approval_reason',
  ].join(';'));
  db.close();

  db = new HubDatabase(filename);
  const migrated = db.getAgent(agent.id);
  assert.deepEqual([migrated.name, migrated.system_prompt, migrated.require_approval], ['旧角色', null, 0]);
  assert.deepEqual([db.getRun(run.id).prompt, db.getRun(run.id).approval_reason], ['旧任务', null]);
  assert.equal(JSON.parse(db.listEvents(run.id)[0].payload_json).text, '旧回报');
  db.updateAgent(agent.id, { system_prompt: '新职责', require_approval: 1 });
  db.updateRun(run.id, { approval_reason: '已复核' });
  db.close();

  db = new HubDatabase(filename);
  assert.equal(db.getAgent(agent.id).system_prompt, '新职责');
  assert.equal(db.getAgent(agent.id).require_approval, 1);
  assert.equal(db.getRun(run.id).approval_reason, '已复核');
});

test('MCP advertises the new configuration and enforces the management hierarchy', async t => {
  const tools = spawnSync(process.execPath, [fileURLToPath(new URL('../src/mcp-server.mjs', import.meta.url))], {
    input: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n', encoding: 'utf8', windowsHide: true,
  });
  assert.equal(tools.status, 0, tools.stderr);
  for (const name of ['create_agent', 'update_agent']) {
    const { properties } = JSON.parse(tools.stdout).result.tools.find(tool => tool.name === name).inputSchema;
    assert.equal(properties.system_prompt.maxLength, 16000);
    assert.equal(properties.require_approval.type, 'boolean');
  }
  assert.equal(JSON.parse(tools.stdout).result.tools.some(tool => /^(approve|reject)/.test(tool.name)), false);

  const hub = await testHub(t);
  const [gm] = hub.db.listAgents();
  await send(hub, gm.id, { prompt: '管理任务' });
  const gmContext = (await until(() => hub.turns.get(gm.id))).context;
  const manager = await mcp(hub, gmContext, 'create_agent', {
    name: '受审经理', role: 'manager', engine: 'codex', cwd: hub.cwd, system_prompt: '编排', require_approval: true,
  });
  assert.deepEqual([manager.system_prompt, manager.require_approval], ['编排', 1]);
  const updated = await mcp(hub, gmContext, 'update_agent', {
    agentId: manager.id, system_prompt: '验收', require_approval: true,
  });
  assert.deepEqual([updated.system_prompt, updated.require_approval], ['验收', 1]);
  await send(hub, manager.id, { prompt: '人工启动' });
  const managerContext = (await until(() => hub.turns.get(manager.id))).context;
  const forbidden = await mcp(hub, managerContext, 'update_agent', { agentId: manager.id, require_approval: false }, 403);
  assert.equal(forbidden.error, 'FORBIDDEN');
  assert.equal(hub.db.getAgent(manager.id).require_approval, 1);

  const own = await mcp(hub, managerContext, 'create_agent', {
    name: '直属员工', role: 'worker', engine: 'agy', cwd: hub.cwd, system_prompt: '备份', require_approval: false,
  });
  const managed = await mcp(hub, managerContext, 'update_agent', {
    agentId: own.id, system_prompt: '提交复核', require_approval: true,
  });
  assert.deepEqual([managed.parent_agent_id, managed.system_prompt, managed.require_approval],
    [manager.id, '提交复核', 1]);
  const other = addAgent(hub, { parent_agent_id: gm.id });
  assert.equal((await mcp(hub, managerContext, 'update_agent', {
    agentId: other.id, system_prompt: '越权修改', require_approval: false,
  }, 403)).error, 'FORBIDDEN');
  const dispatched = await mcp(hub, managerContext, 'send_task', { agentId: own.id, prompt: '等待批准' });
  assert.equal(dispatched.status, 'pending_approval');
  assert.equal(hub.scheduler.activeRuns.has(own.id), false);
  const forged = await request(hub, '/api/runs/' + dispatched.runId + '/approve', {
    method: 'POST', status: 403, headers: { 'x-hub-token': managerContext.token },
  });
  assert.equal(forged.error, 'FORBIDDEN');
});

test('GM dispatch waits for approval, emits SSE and sends one WeCom notification', async t => {
  const notifications = [];
  const hub = await testHub(t, { wecom: {
    webhook: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=phase4',
    fetchImpl: async (_url, request) => {
      notifications.push(JSON.parse(request.body));
      return Response.json({ errcode: 0 });
    },
  } });
  const [gm] = hub.db.listAgents();
  const target = addAgent(hub, { name: '数据库经理', role: 'manager', require_approval: 1 });
  const parent = await send(hub, gm.id, { prompt: '安排工作' });
  const { context } = await until(() => hub.turns.get(gm.id));
  const stream = await fetch(hub.url + '/api/events?agentId=' + target.id, { signal: AbortSignal.timeout(10000) });
  const reader = stream.body.getReader();
  t.after(() => reader.cancel());
  const args = { agentId: target.id, prompt: '审核 <数据> ' + '长'.repeat(350), idempotencyKey: 'review' };
  const { runId, status, duplicate } = await mcp(hub, context, 'send_task', args);
  assert.deepEqual([status, duplicate], ['pending_approval', false]);
  assert.deepEqual(await mcp(hub, context, 'send_task', args), { runId, status, duplicate: true });
  assert.equal(hub.turns.has(target.id), false);
  assert.equal(hub.scheduler.activeRuns.has(target.id), false);
  assert.equal(hub.db.getAgent(target.id).status, 'idle');
  assert.deepEqual(hub.db.listEvents(runId).map(event => event.type), ['approval_required', 'status']);
  const [required, state] = await sseEvents(reader, 2);
  assert.deepEqual([required.type, required.payload], ['approval_required', {
    runId, agentId: target.id, agentName: target.name, source: 'gm', fromAgentId: gm.id,
    promptSummary: args.prompt.slice(0, 300),
    assignee_type: 'human', assignee_agent_id: null, assignee_name: null, assignee_role: null, escalation_trail: [],
  }]);
  assert.deepEqual([state.type, state.payload], ['status', {
    status: 'pending_approval', agentStatus: 'idle', source: 'gm', fromAgentId: gm.id,
  }]);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].msgtype, 'markdown');
  assert.match(notifications[0].markdown.content, /待人工审批/);
  assert.match(notifications[0].markdown.content, /数据库经理 · codex\n> 审核 &lt;数据&gt;/);

  const later = await mcp(hub, context, 'send_task', { agentId: target.id, prompt: '第二个审批' });
  const approvals = await request(hub, '/api/approvals');
  assert.deepEqual(approvals.map(run => run.id), [runId, later.runId]);
  assert.deepEqual([approvals[0].parent_run_id, approvals[0].agent_name, approvals[0].agent_role,
    approvals[0].agent_engine, approvals[0].from_agent_id, approvals[0].from_agent_name],
    [parent.id, target.name, target.role, target.engine, gm.id, gm.name]);
  const agents = await request(hub, '/api/agents');
  assert.equal(agents.find(agent => agent.id === target.id).pending_approvals, 2);
  assert.equal(agents.find(agent => agent.id === gm.id).pending_approvals, 0);
});

test('restart still exposes pending approvals and recovers only interrupted runs', async t => {
  const dataDir = temp(t);
  const db = new HubDatabase(join(dataDir, 'hub.sqlite'));
  const scheduler = new AgentScheduler(db, { logDir: join(dataDir, 'logs'), getAdapter: () => assert.fail('unexpected CLI') });
  const gm = db.createAgent({ name: '总经理', role: 'gm', engine: 'agy', cwd: dataDir });
  const agent = db.createAgent({ name: '审批恢复', role: 'manager', engine: 'codex', cwd: dataDir, require_approval: 1 });
  const pending = scheduler.sendTask(agent.id, '保留此任务', { source: 'gm' }).run;
  const running = db.createRun({ agent_id: gm.id, prompt: '中断', status: 'running' });
  const queued = db.createRun({ agent_id: gm.id, prompt: '排队', status: 'queued' });
  await scheduler.close();
  db.close();

  const hub = createHubServer({ dataDir, getAdapter: () => assert.fail('unexpected CLI on restart') });
  try {
    hub.server.listen(0, '127.0.0.1');
    await new Promise(resolve => hub.server.once('listening', resolve));
    hub.url = 'http://127.0.0.1:' + hub.server.address().port;
    assert.equal((await request(hub, '/api/approvals'))[0].id, pending.id);
    assert.deepEqual(hub.db.listEvents(pending.id).map(event => event.type), ['approval_required', 'status']);
    for (const id of [running.id, queued.id]) {
      const interrupted = hub.db.getRun(id);
      assert.deepEqual([interrupted.status, interrupted.error_message], ['failed', 'interrupted_by_restart']);
    }
  } finally {
    await hub.close();
  }
});

test('approval starts idle targets and queues busy targets even without queue=true', async t => {
  const hub = await testHub(t);
  const [gm] = hub.db.listAgents();
  const agent = addAgent(hub, { require_approval: 1 });
  await send(hub, gm.id, { prompt: '保持总经理运行' });
  const { context } = await until(() => hub.turns.get(gm.id));
  const first = await mcp(hub, context, 'send_task', { agentId: agent.id, prompt: '第一条' });
  const approved = await decide(hub, first.runId, 'approve', { reason: ' 通过 ' });
  assert.deepEqual([approved.id, approved.status, approved.approval_reason], [first.runId, 'running', '通过']);
  assert.equal((await until(() => hub.turns.get(agent.id))).prompt, '第一条');

  const second = await mcp(hub, context, 'send_task', { agentId: agent.id, prompt: '第二条' });
  assert.equal(second.status, 'pending_approval');
  const queued = await decide(hub, second.runId, 'approve', { queue: false });
  assert.deepEqual([queued.status, queued.approval_reason], ['queued', null]);
  for (const action of ['approve', 'reject']) {
    assert.equal((await decide(hub, second.runId, action, undefined, 409)).error, 'INVALID_STATE');
  }
  assert.deepEqual(await request(hub, '/api/approvals'), []);
  assert.equal(hub.turns.get(agent.id).prompt, '第一条');
  hub.finish(agent.id);
  assert.equal((await until(() => hub.turns.get(agent.id))).prompt, '第二条');
  assert.deepEqual(hub.db.listEvents(second.runId).filter(event => event.type === 'status')
    .map(event => JSON.parse(event.payload_json).status), ['pending_approval', 'queued', 'running']);
  assert.equal(hub.db.getRun(first.runId).status, 'completed');
});

test('rejection is a single decision and sends a queued callback to the actual dispatcher', async t => {
  const hub = await testHub(t);
  const [gm] = hub.db.listAgents();
  await patch(hub, gm.id, { require_approval: true });
  const target = addAgent(hub, { name: '线上经理', role: 'manager', require_approval: 1, auto_report_to: null });
  const parent = await send(hub, gm.id, { prompt: '人工消息直接执行' });
  assert.equal(parent.status, 'running');
  const { context } = await until(() => hub.turns.get(gm.id));
  const { runId } = await mcp(hub, context, 'send_task', { agentId: target.id, prompt: '需复核' });
  const stream = await fetch(hub.url + '/api/events?agentId=' + target.id, { signal: AbortSignal.timeout(10000) });
  const reader = stream.body.getReader();
  t.after(() => reader.cancel());

  const responses = await Promise.all(Array.from({ length: 2 }, () => fetch(hub.url + '/api/runs/' + runId + '/reject', {
    method: 'POST', body: JSON.stringify({ reason: '缺少授权' }),
  })));
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 409]);
  const rejected = await responses.find(response => response.status === 200).json();
  assert.equal((await responses.find(response => response.status === 409).json()).error, 'INVALID_STATE');
  assert.deepEqual([rejected.status, rejected.approval_reason], ['rejected', '缺少授权']);
  assert.ok(rejected.finished_at);
  assert.equal(hub.turns.has(target.id), false);
  const [event] = await sseEvents(reader, 1);
  assert.deepEqual([event.type, event.payload.status, event.payload.approvalReason], ['status', 'rejected', '缺少授权']);

  const callback = hub.db.findRunByKey('reject:' + runId);
  assert.deepEqual([callback.agent_id, callback.source, callback.status, callback.chain_depth, callback.parent_run_id],
    [gm.id, 'callback', 'queued', 2, runId]);
  assert.equal(callback.prompt, '派发给 线上经理 的任务被人工驳回（原因：缺少授权），请调整方案或等待指示。');
  assert.equal(hub.db.listRuns(gm.id).length, 2);
  hub.finish(gm.id);
  assert.equal((await until(() => hub.turns.get(gm.id))).prompt, callback.prompt);
  assert.equal(hub.db.getRun(callback.id).status, 'running');
  assert.deepEqual(await request(hub, '/api/approvals'), []);
});

test('rejection skips missing, archived and over-depth dispatchers', async t => {
  const hub = await testHub(t, { maxChainDepth: 2 });
  const [gm] = hub.db.listAgents();
  const target = addAgent(hub, { require_approval: 1 });
  const parent = hub.db.createRun({ agent_id: gm.id, prompt: '发单', status: 'completed' });
  for (const [parentRunId, chainDepth, archived] of [['missing', 1, 0], [parent.id, 1, 1], [parent.id, 2, 0]]) {
    hub.db.updateAgent(gm.id, { archived });
    const { run } = hub.scheduler.sendTask(target.id, '拒绝此单', { source: 'gm', parentRunId, chainDepth });
    const rejected = await decide(hub, run.id, 'reject');
    assert.deepEqual([rejected.status, rejected.approval_reason], ['rejected', '人工驳回']);
    assert.equal(hub.db.findRunByKey('reject:' + run.id), undefined);
  }
  assert.equal(hub.turns.size, 0);
});

test('activity returns dispatch origin, summaries, elapsed milliseconds, ordering and bounded filters', async t => {
  const hub = await testHub(t);
  const [gm] = hub.db.listAgents();
  const target = addAgent(hub, { name: '动态员工' });
  const parent = hub.db.createRun({ agent_id: gm.id, prompt: '发单', status: 'completed' });
  const prompt = '📝'.repeat(310);
  const child = hub.db.createRun({
    agent_id: target.id, prompt, source: 'gm', status: 'completed', parent_run_id: parent.id, chain_depth: 1,
  });
  hub.db.updateRun(child.id, {
    started_at: '2026-11-27T00:00:00.123Z', finished_at: '2026-11-27T00:00:01.456Z',
    final_text: '答'.repeat(315), model_used: 'fixture-model', effort_used: 'high', approval_reason: '已批准',
  });
  const open = hub.db.createRun({ agent_id: gm.id, prompt: '较晚轮次', status: 'pending_approval' });
  const [newest, next] = await request(hub, '/api/activity?limit=2');
  assert.deepEqual([newest.id, next.id, newest.duration_ms], [open.id, child.id, null]);
  assert.deepEqual(next, {
    id: child.id, agent_id: target.id, agent_name: target.name, agent_role: target.role, agent_engine: target.engine,
    agent_cwd: target.cwd, source: 'gm', session_mode: 'continue', parent_run_id: parent.id, from_agent_id: gm.id, from_agent_name: gm.name,
    chain_depth: 1, status: 'completed', prompt, prompt_summary: '📝'.repeat(300), final_text: '答'.repeat(300),
    error_message: null, approval_reason: '已批准', model_used: 'fixture-model', effort_used: 'high',
    input_tokens: null, output_tokens: null, total_tokens: null,
    started_at: '2026-11-27T00:00:00.123Z', finished_at: '2026-11-27T00:00:01.456Z',
    created_at: child.created_at, duration_ms: 1333,
  });
  assert.deepEqual(await request(hub, '/api/activity?status=completed&agentId=' + target.id), [next]);
  assert.deepEqual(await request(hub, '/api/activity?status=failed&agentId=' + target.id), []);
  assert.equal((await request(hub, '/api/activity?limit=-1', { status: 400 })).error, 'INVALID_INPUT');
  hub.db.transaction(() => {
    for (let i = 0; i < 205; i++) hub.db.createRun({ agent_id: target.id, prompt: '批量历史', status: 'completed' });
  });
  assert.equal((await request(hub, '/api/activity')).length, 50);
  assert.equal((await request(hub, '/api/activity?limit=201')).length, 200);
});

test('retry creates a new human run, queues on request and validates original attachments', async t => {
  const hub = await testHub(t);
  const agent = addAgent(hub, { require_approval: 1 });
  const image = await post(hub, '/api/uploads', {
    name: 'fixture.png', mime: 'image/png', dataBase64: 'iVBORw0KGgo=',
  }, 201);
  const failed = await send(hub, agent.id, { prompt: '带图失败轮次', attachments: [{ id: image.id }] });
  assert.deepEqual((await until(() => hub.turns.get(agent.id))).attachments, [image.path]);
  hub.finish(agent.id, { error: '测试失败原因' });
  const original = await until(() => {
    const run = hub.db.getRun(failed.id);
    return run.status === 'failed' && run;
  });
  const busy = await send(hub, agent.id, { prompt: '人工工作' });
  assert.equal((await decide(hub, failed.id, 'retry', undefined, 409)).error, 'BUSY');
  const retried = await decide(hub, failed.id, 'retry', { queue: true }, 202);
  assert.notEqual(retried.id, failed.id);
  assert.deepEqual([retried.agent_id, retried.source, retried.status, retried.prompt, retried.attachments_json,
    retried.parent_run_id, retried.chain_depth, retried.approval_reason],
    [agent.id, 'user', 'queued', original.prompt, original.attachments_json, null, 0, null]);
  assert.deepEqual(hub.db.getRun(failed.id), original);
  hub.finish(agent.id);
  assert.deepEqual((await until(() => hub.turns.get(agent.id))).attachments, [image.path]);
  hub.finish(agent.id);
  await until(() => hub.db.getRun(retried.id).status === 'completed');
  assert.equal((await decide(hub, busy.id, 'retry', undefined, 409)).error, 'INVALID_STATE');

  unlinkSync(image.path);
  const missing = await decide(hub, failed.id, 'retry', undefined, 400);
  assert.equal(missing.error, 'MISSING_ATTACHMENT');
  assert.match(missing.message, /附件不存在/);
  assert.equal(hub.db.listRuns(agent.id).length, 3);
  for (const status of ['stopped', 'rejected']) {
    const old = hub.db.createRun({ agent_id: agent.id, prompt: status, source: 'gm', status });
    const run = await decide(hub, old.id, 'retry', undefined, 202);
    assert.deepEqual([run.prompt, run.source, run.status], [status, 'user', 'running']);
    await until(() => hub.turns.get(agent.id));
    hub.finish(agent.id);
    await until(() => hub.db.getRun(run.id).status === 'completed');
    assert.equal(hub.db.getRun(old.id).status, status);
  }
});

test('SSH discovery reads only display fields and first-level Include files', async t => {
  const home = temp(t);
  const hub = await testHub(t, { sshHome: home });
  assert.deepEqual(await request(hub, '/api/fs/ssh-hosts'), { hosts: [] });
  const ssh = join(home, '.ssh');
  mkdirSync(join(ssh, 'config.d'), { recursive: true });
  mkdirSync(join(home, 'space dir'));
  writeFileSync(join(ssh, 'config'), [
    '# Host ignored-comment',
    'HoSt = base spare *.corp qa? !excluded',
    '  HostName = "lab.example.test" # comment',
    '  User operator',
    '  IdentityFile ~/.ssh/key-fixture',
    '  ProxyCommand private-command-fixture',
    'Host *',
    '  User wildcard-default',
    'Include "config.d/*.conf" missing.conf "~/space dir/extra"',
    'Host tail base',
    '  HostName tail.example.test',
    'Match exec "ignored-command"',
    '  User conditional-user',
  ].join('\r\n'), 'utf8');
  writeFileSync(join(ssh, 'key-fixture'), 'Host hidden-private-file\n', 'utf8');
  writeFileSync(join(ssh, 'config.d', '20.conf'), 'Host later\nUser second\n', 'utf8');
  writeFileSync(join(ssh, 'config.d', '10.conf'), 'Host earlier\nHostname earlier.example.test\nInclude nested\n', 'utf8');
  writeFileSync(join(ssh, 'nested'), 'Host hidden-nested\n', 'utf8');
  writeFileSync(join(home, 'space dir', 'extra'), 'Host extra\nUser extra-user\n', 'utf8');
  assert.deepEqual(await request(hub, '/api/fs/ssh-hosts'), { hosts: [
    { alias: 'base', hostName: 'lab.example.test', user: 'operator' },
    { alias: 'spare', hostName: 'lab.example.test', user: 'operator' },
    { alias: 'earlier', hostName: 'earlier.example.test', user: null },
    { alias: 'later', hostName: null, user: 'second' },
    { alias: 'extra', hostName: null, user: 'extra-user' },
    { alias: 'tail', hostName: 'tail.example.test', user: null },
  ] });
});

test('SSH discovery scans the actual local SSH configuration read-only', async t => {
  const configPath = join(homedir(), '.ssh', 'config');
  let original;
  try { original = readFileSync(configPath); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const hub = await testHub(t);
  const { hosts } = await request(hub, '/api/fs/ssh-hosts');
  if (!original) {
    assert.deepEqual(hosts, []);
    return;
  }
  const actualAliases = new Set(hosts.map(host => host.alias));
  assert.equal(actualAliases.size, hosts.length);
  for (const [, value] of original.toString('utf8').matchAll(/^\s*Host\s+([a-z0-9._-]+)(?=[ \t\r\n#]|$)/gim)) {
    assert.equal(actualAliases.has(value), true);
  }
  assert.ok(hosts.every(host => Object.keys(host).sort().join() === 'alias,hostName,user'));
  assert.deepEqual(readFileSync(configPath), original);
});


test('token usage normalization and agent metrics aggregate across runs and expose active_started_at', async t => {
  const { normalizeUsage } = await import('../src/scheduler.mjs');
  assert.deepEqual(normalizeUsage({ input_tokens: 1200, output_tokens: 300, total_tokens: 1500 }),
    { input_tokens: 1200, output_tokens: 300, total_tokens: 1500 });
  assert.deepEqual(normalizeUsage({ input_tokens: 500, output_tokens: 120 }),
    { input_tokens: 500, output_tokens: 120, total_tokens: 620 });
  assert.deepEqual(normalizeUsage({ input: 14475, output: 24, total: 16345 }),
    { input_tokens: 14475, output_tokens: 24, total_tokens: 16345 });
  assert.deepEqual(normalizeUsage(null), { input_tokens: null, output_tokens: null, total_tokens: null });

  const hub = await testHub(t);
  const agent = addAgent(hub);
  const r1 = hub.db.createRun({ agent_id: agent.id, prompt: '第一轮', status: 'completed' });
  hub.db.updateRun(r1.id, { input_tokens: 1000, output_tokens: 200, total_tokens: 1200 });
  const r2 = hub.db.createRun({ agent_id: agent.id, prompt: '第二轮', status: 'running' });
  hub.db.updateRun(r2.id, { started_at: '2026-11-27T10:00:00.000Z' });
  hub.db.updateAgent(agent.id, { status: 'running' });

  const list = await request(hub, '/api/agents');
  const row = list.find(item => item.id === agent.id);
  assert.equal(row.input_tokens, 1000);
  assert.equal(row.output_tokens, 200);
  assert.equal(row.total_tokens, 1200);
  assert.equal(row.active_started_at, '2026-11-27T10:00:00.000Z');
});
