import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { testHub, until } from './fixtures/hub.mjs';
import { client, turn } from './fixtures/mcp.mjs';

const mcpScript = fileURLToPath(new URL('../src/mcp-server.mjs', import.meta.url));

function workerMcpClient(t, { url, token, callerId, runId }) {
  const child = spawn(process.execPath, [mcpScript, '--worker'], {
    env: {
      ...process.env, AGENT_HUB_URL: url, AGENT_HUB_TOKEN: token,
      AGENT_HUB_CALLER_ID: callerId, AGENT_HUB_CALLER_RUN_ID: runId,
    },
    stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true,
  });
  const exited = once(child, 'close');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const write = message => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  let id = 0;
  t.after(async () => { child.stdin.end(); assert.equal((await exited)[0], 0); });

  async function request(method, params) {
    write({ id: ++id, method, params });
    const next = await lines.next();
    return JSON.parse(next.value);
  }
  return {
    request,
    async tool(name, args = {}) {
      const res = await request('tools/call', { name, arguments: args });
      if (res.error) return { rpcError: res.error };
      return { isError: res.result.isError ?? false, value: JSON.parse(res.result.content[0].text) };
    },
  };
}

test('search_history and paged read_run work across engines with strict worker read-only isolation', async t => {
  const hub = await testHub(t);
  const [gm] = hub.db.listAgents();
  const manager = hub.db.createAgent({
    name: '主管', role: 'manager', engine: 'codex', cwd: hub.cwd, parent_agent_id: gm.id,
  });
  const worker = hub.db.createAgent({
    name: '执行员工', role: 'worker', engine: 'agy', cwd: hub.cwd, parent_agent_id: manager.id,
  });
  const otherWorker = hub.db.createAgent({
    name: '其他员工', role: 'worker', engine: 'codex', cwd: hub.cwd, parent_agent_id: gm.id,
  });

  // Seed 25 historical runs across engines on GM, plus runs on worker and otherWorker.
  const longText = '完整正文开始-' + 'X'.repeat(1500) + '-关键标记BETA99';
  let oldGmRun;
  for (let i = 1; i <= 25; i++) {
    const r = hub.db.createRun({ agent_id: gm.id, source: 'user', prompt: `第${i}轮任务`, status: 'completed' });
    hub.db.updateRun(r.id, {
      engine_used: i <= 15 ? 'agy' : 'codex',
      final_text: i === 2 ? longText : `第${i}轮回复完成`,
    });
    if (i === 2) {
      oldGmRun = r;
      hub.db.appendEvent(r, 1, 'thought', { text: '思考内容' });
      hub.db.appendEvent(r, 2, 'tool_call', { tool: 'shell', cmd: 'deploy_alpha_script --dry-run' });
      hub.db.appendEvent(r, 3, 'tool_result', { output: 'ALPHA_EVENT_TOKEN_42' });
      hub.db.appendEvent(r, 4, 'final', { text: longText });
    }
  }
  const workerOldRun = hub.db.createRun({ agent_id: worker.id, source: 'manager', prompt: '核对 212 磁盘', status: 'completed' });
  hub.db.updateRun(workerOldRun.id, { engine_used: 'agy', final_text: '212 磁盘占用 86%，已迁出至机械盘' });
  hub.db.appendEvent(workerOldRun, 1, 'tool_call', { cmd: 'df -h /mnt/hdd_backup' });
  const otherRun = hub.db.createRun({ agent_id: otherWorker.id, source: 'gm', prompt: '机密财务数据', status: 'completed' });
  hub.db.updateRun(otherRun.id, { final_text: '机密财务结果' });

  // Activate turns for GM and worker.
  const gmTurn = await turn(hub, gm);
  const workerTurn = await turn(hub, worker);
  const gmMcp = client(t, gmTurn.context);
  const workerMcp = workerMcpClient(t, workerTurn.context);

  // 1. Worker tools/list strictly exposes only search_history and read_run.
  const workerList = await workerMcp.request('tools/list');
  assert.deepEqual(workerList.result.tools.map(item => item.name), ['search_history', 'read_run']);
  const blockedRpc = await workerMcp.tool('list_agents');
  assert.equal(blockedRpc.rpcError.code, -32602);

  // Even if someone bypasses --worker flag and calls server directly, server enforces 403 on non-history tools.
  const forgedWorkerMcp = client(t, workerTurn.context);
  const forgedList = await forgedWorkerMcp.tool('list_agents', {});
  assert.equal(forgedList.isError, true);
  assert.equal(forgedList.value.status, 403);

  // 2. Worker can search and read its own historical runs (even from previous engine), but cannot access others.
  const workerSearch = await workerMcp.tool('search_history', { query: '机械盘' });
  assert.equal(workerSearch.isError, false);
  assert.equal(workerSearch.value.total, 1);
  assert.equal(workerSearch.value.items[0].runId, workerOldRun.id);
  assert.equal(workerSearch.value.items[0].engine, 'agy');

  const workerEventSearch = await workerMcp.tool('search_history', { query: 'hdd_backup', includeEvents: true });
  assert.equal(workerEventSearch.value.total, 1);
  assert.equal(workerEventSearch.value.items[0].runId, workerOldRun.id);

  const workerReadSelf = await workerMcp.tool('read_run', { runId: workerOldRun.id, includeEvents: true });
  assert.equal(workerReadSelf.isError, false);
  assert.equal(workerReadSelf.value.run.final_text, '212 磁盘占用 86%，已迁出至机械盘');
  assert.equal(workerReadSelf.value.events.length, 1);

  const workerSneakAgent = await workerMcp.tool('search_history', { agentId: otherWorker.id, query: '机密' });
  assert.equal(workerSneakAgent.isError, true);
  assert.equal(workerSneakAgent.value.status, 403);

  const workerSneakRun = await workerMcp.tool('read_run', { runId: otherRun.id });
  assert.equal(workerSneakRun.isError, true);
  assert.equal(workerSneakRun.value.status, 403);

  // 3. GM can search beyond the old 20-run cap, match tool events, and paginate full untruncated read_run.
  const gmFullList = await gmMcp.tool('search_history', { agentId: gm.id, limit: 10, offset: 20 });
  assert.equal(gmFullList.isError, false);
  assert.ok(gmFullList.value.total >= 25);
  assert.ok(gmFullList.value.items.length >= 5);

  const gmEventHit = await gmMcp.tool('search_history', { query: 'ALPHA_EVENT_TOKEN_42', includeEvents: true });
  assert.equal(gmEventHit.value.total, 1);
  assert.equal(gmEventHit.value.items[0].runId, oldGmRun.id);
  assert.match(gmEventHit.value.items[0].matchedSnippet, /ALPHA_EVENT_TOKEN_42/);

  const pagedEvents = await gmMcp.tool('read_run', {
    runId: oldGmRun.id, eventTypes: ['tool_call', 'tool_result'], eventOffset: 1, eventLimit: 1,
  });
  assert.equal(pagedEvents.isError, false);
  assert.equal(pagedEvents.value.run.final_text, longText);
  assert.equal(pagedEvents.value.totalEvents, 2);
  assert.equal(pagedEvents.value.events.length, 1);
  assert.equal(pagedEvents.value.events[0].type, 'tool_result');
});

test('switching engine injects cross-engine history index once on the first turn and clears it afterward', async t => {
  const prompts = [];
  const adapter = {
    start: (_agent, prompt) => {
      prompts.push(prompt);
      const script = `
        console.log(JSON.stringify({ type: 'session', payload: { sessionId: 'new-sess-' + Date.now() } }));
        console.log(JSON.stringify({ type: 'final', payload: { text: '已收到' } }));
      `;
      return spawn(process.execPath, ['-e', script], { stdio: ['pipe', 'pipe', 'pipe'] });
    },
    createParser: () => value => (value ? [value] : []),
  };
  const hub = await testHub(t, { getAdapter: () => adapter });
  const [gm] = hub.db.listAgents();
  const worker = hub.db.createAgent({ name: '研发员工', role: 'worker', engine: 'agy', cwd: hub.cwd, parent_agent_id: gm.id });

  // Complete a first run under agy.
  const firstRun = hub.scheduler.sendTask(worker.id, '修复登录 bug').run;
  await until(() => hub.db.getRun(firstRun.id).status === 'completed');
  assert.equal(prompts.length, 1);
  assert.ok(!prompts[0].includes('跨引擎切换历史账本索引'));

  // Switch worker from agy -> codex via REST API.
  const patchRes = await fetch(hub.url + '/api/agents/' + worker.id, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ engine: 'codex' }),
  });
  assert.equal(patchRes.status, 200);
  const switched = hub.db.getAgent(worker.id);
  assert.equal(switched.engine, 'codex');
  assert.equal(switched.session_id, null);
  assert.equal(switched.switched_from_engine, 'agy');

  // First turn after engine switch receives the history index pointing to search_history / read_run.
  const secondRun = hub.scheduler.sendTask(worker.id, '查一下刚才登录 bug 的记录').run;
  await until(() => hub.db.getRun(secondRun.id).status === 'completed');
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /跨引擎切换历史账本索引（已从 agy 切换至 codex）/);
  assert.match(prompts[1], new RegExp(firstRun.id));
  assert.match(prompts[1], /search_history/);
  assert.equal(hub.db.getAgent(worker.id).switched_from_engine, null);

  // Second turn on the new session does NOT re-inject the index.
  const thirdRun = hub.scheduler.sendTask(worker.id, '继续下一步').run;
  await until(() => hub.db.getRun(thirdRun.id).status === 'completed');
  assert.equal(prompts.length, 3);
  assert.ok(!prompts[2].includes('跨引擎切换历史账本索引'));
});
