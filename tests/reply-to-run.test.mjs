import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { HubDatabase } from '../src/db.mjs';
import { createHubServer } from '../src/server.mjs';
import { testHub, until } from './fixtures/hub.mjs';

async function apiJson(baseUrl, path, method = 'GET', body, expectedStatus = null) {
  const res = await fetch(`${baseUrl}/api${path}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (expectedStatus !== null) assert.equal(res.status, expectedStatus, text);
  else assert.ok(res.ok, `${method} ${path} failed (${res.status}): ${text}`);
  return text ? JSON.parse(text) : null;
}

test('replyToRunId persists cleanly, injects quoted context for the agent, enforces same-agent isolation, and checks idempotency', async t => {
  const hub = await testHub(t, { enableCron: false, enableFeishu: false, enableRemoteTunnel: false });
  const a1 = await apiJson(hub.url, '/agents', 'POST', { name: '角色甲', role: 'worker', engine: 'codex', cwd: hub.cwd });
  const a2 = await apiJson(hub.url, '/agents', 'POST', { name: '角色乙', role: 'worker', engine: 'codex', cwd: hub.cwd });

  // Run 1 on a1
  const run1 = await apiJson(hub.url, `/agents/${a1.id}/send`, 'POST', { prompt: '请给出三个架构方案' });
  await until(() => hub.turns.get(a1.id));
  hub.finish(a1.id, { text: '方案一：单库 WAL\n方案二：分库分表\n方案三：冷热分离' });
  await until(() => hub.db.getRun(run1.id).status === 'completed');

  // Run 1 on a2 (other agent, used for cross-agent isolation test)
  const otherRun = await apiJson(hub.url, `/agents/${a2.id}/send`, 'POST', { prompt: '乙的私有消息' });
  await until(() => hub.turns.get(a2.id));
  hub.finish(a2.id, { text: '乙的机密回复' });
  await until(() => hub.db.getRun(otherRun.id).status === 'completed');

  // Validation: invalid / missing / cross-agent replyToRunId
  await apiJson(hub.url, `/agents/${a1.id}/send`, 'POST', { prompt: '追问', replyToRunId: 123 }, 400);
  await apiJson(hub.url, `/agents/${a1.id}/send`, 'POST', { prompt: '追问', replyToRunId: '   ' }, 400);
  await apiJson(hub.url, `/agents/${a1.id}/send`, 'POST', { prompt: '追问', replyToRunId: 'no-such-run' }, 404);
  await apiJson(hub.url, `/agents/${a1.id}/send`, 'POST', { prompt: '追问', replyToRunId: otherRun.id }, 404);

  // Send a reply targeting run1
  const run2 = await apiJson(hub.url, `/agents/${a1.id}/send`, 'POST', {
    prompt: '细化一下方案三的落地步骤',
    replyToRunId: run1.id,
    idempotencyKey: 'reply-key-1',
  }, 202);

  // Stored prompt remains clean while reply metadata is attached
  assert.equal(run2.prompt, '细化一下方案三的落地步骤');
  assert.equal(run2.reply_to_run_id, run1.id);
  assert.equal(run2.reply_to_source, 'user');
  assert.ok(run2.reply_to_preview.includes('方案三：冷热分离'));

  // Adapter receives structured quoted context + runId hint
  await until(() => hub.turns.get(a1.id)?.runId !== run1.id && hub.turns.get(a1.id)?.prompt?.includes('细化一下方案三'));
  const deliveredPrompt = hub.turns.get(a1.id).prompt;
  assert.ok(deliveredPrompt.includes('【引用回复历史轮次'));
  assert.ok(deliveredPrompt.includes(run1.id));
  assert.ok(deliveredPrompt.includes('> 方案三：冷热分离'));
  assert.ok(deliveredPrompt.includes('read_run'));
  assert.ok(deliveredPrompt.endsWith('细化一下方案三的落地步骤'));

  hub.finish(a1.id, { text: '方案三具体分三步执行。' });
  await until(() => hub.db.getRun(run2.id).status === 'completed');

  // GET /runs and GET /runs/:id both return reply metadata
  const listed = await apiJson(hub.url, `/agents/${a1.id}/runs?limit=10`);
  const listedRun2 = listed.find(r => r.id === run2.id);
  assert.equal(listedRun2.reply_to_run_id, run1.id);
  assert.ok(listedRun2.reply_to_preview.includes('方案一：单库 WAL'));

  const detail = await apiJson(hub.url, `/runs/${run2.id}`);
  assert.equal(detail.reply_to_run_id, run1.id);
  assert.ok(detail.reply_to_preview.includes('方案三：冷热分离'));

  // Idempotency: same key + same replyToRunId returns 200 duplicate; different replyToRunId returns 409
  const dup = await apiJson(hub.url, `/agents/${a1.id}/send`, 'POST', {
    prompt: '细化一下方案三的落地步骤',
    replyToRunId: run1.id,
    idempotencyKey: 'reply-key-1',
  }, 200);
  assert.equal(dup.id, run2.id);

  await apiJson(hub.url, `/agents/${a1.id}/send`, 'POST', {
    prompt: '细化一下方案三的落地步骤',
    replyToRunId: run2.id,
    idempotencyKey: 'reply-key-1',
  }, 409);

  // retryRun preserves reply_to_run_id when retrying a failed run
  const failedRun = hub.db.createRun({ agent_id: a1.id, prompt: '需要重试的引用追问', status: 'failed', reply_to_run_id: run1.id });
  const retried = await apiJson(hub.url, `/runs/${failedRun.id}/retry`, 'POST', {}, 202);
  assert.equal(retried.reply_to_run_id, run1.id);
  await until(() => hub.turns.get(a1.id)?.prompt?.includes('需要重试的引用追问'));
  assert.ok(hub.turns.get(a1.id).prompt.includes(run1.id));
  hub.finish(a1.id, { text: '重试成功' });
  await until(() => hub.db.getRun(retried.id).status === 'completed');

  // UNC / SMB paths are rejected with 403 before touching the filesystem
  const uncRes = await fetch(`${hub.url}/api/fs/file?path=${encodeURIComponent('\\\\attacker.example\\share\\secret.txt')}`);
  assert.equal(uncRes.status, 403);
  const uncSlashRes = await fetch(`${hub.url}/api/fs/file?path=${encodeURIComponent('//attacker.example/share/secret.txt')}`);
  assert.equal(uncSlashRes.status, 403);
});

test('POST /api/agents/:id/steer supports replyToRunId and records quoted metadata in steer event', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'orgdeck-reply-steer-'));
  const steers = [];
  const turns = new Map();
  const interactiveAdapter = {
    interactive: true,
    runTurn(agent, prompt, { onEvent }) {
      const done = Promise.withResolvers();
      const rec = {
        prompt,
        finish: (text = 'done') => done.resolve({ exitCode: 0, final: { text } }),
      };
      turns.set(agent.id, rec);
      onEvent({ type: 'steer_ready', payload: { turnId: 't-1' } });
      return {
        done: done.promise,
        steer: async text => { steers.push(text); },
        interrupt: async () => done.resolve({ exitCode: 0, interrupted: true }),
      };
    },
    close: async () => {},
  };
  const hub = createHubServer({
    dataDir: dir, defaultCwd: dir, enableCron: false, enableFeishu: false, enableRemoteTunnel: false,
    getAdapter: () => interactiveAdapter, gmSystemPrompt: null,
  });
  t.after(async () => {
    try { await hub.close(); } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  hub.server.listen(0, '127.0.0.1');
  await once(hub.server, 'listening');
  const url = 'http://127.0.0.1:' + hub.server.address().port;

  const agent = await apiJson(url, '/agents', 'POST', { name: '插话角色', role: 'worker', engine: 'codex', cwd: dir });
  const run1 = await apiJson(url, `/agents/${agent.id}/send`, 'POST', { prompt: '先看第一批日志' });
  await until(() => turns.get(agent.id));
  turns.get(agent.id).finish('发现 3 条 502 超时错误');
  await until(() => hub.db.getRun(run1.id).status === 'completed');

  const run2 = await apiJson(url, `/agents/${agent.id}/send`, 'POST', { prompt: '继续排查全部模块' });
  await until(() => turns.get(agent.id)?.prompt?.includes('继续排查'));

  await apiJson(url, `/agents/${agent.id}/steer`, 'POST', {
    prompt: '优先查那 3 条 502',
    runId: run2.id,
    replyToRunId: run1.id,
  }, 200);

  assert.equal(steers.length, 1);
  assert.ok(steers[0].includes('【引用回复历史轮次'));
  assert.ok(steers[0].includes('发现 3 条 502 超时错误'));
  assert.ok(steers[0].endsWith('优先查那 3 条 502'));

  const events = await apiJson(url, `/runs/${run2.id}/events`);
  const steerEv = events.find(e => e.type === 'steer');
  assert.equal(steerEv.payload.reply_to_run_id, run1.id);
  assert.ok(steerEv.payload.reply_to_preview.includes('502'));

  turns.get(agent.id).finish('排查完毕');
  await until(() => hub.db.getRun(run2.id).status === 'completed');
});

test('HubDatabase migrates legacy runs table to add reply_to_run_id without losing existing data', t => {
  const dir = mkdtempSync(join(tmpdir(), 'orgdeck-reply-mig-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'legacy.sqlite');
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    CREATE TABLE agents (id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL, parent_agent_id TEXT, auto_report_to TEXT,
      engine TEXT NOT NULL, cwd TEXT NOT NULL, session_id TEXT, model TEXT, effort TEXT, service_tier TEXT,
      permission_mode TEXT NOT NULL, extra_config_json TEXT, status TEXT NOT NULL DEFAULT 'idle',
      pinned INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0, last_error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE runs (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, idempotency_key TEXT UNIQUE, source TEXT NOT NULL,
      prompt TEXT NOT NULL, status TEXT NOT NULL, model_used TEXT, effort_used TEXT, permission_used TEXT,
      exit_code INTEGER, final_text TEXT, error_message TEXT, log_path TEXT, started_at TEXT, finished_at TEXT, created_at TEXT NOT NULL);
    CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, agent_id TEXT NOT NULL,
      seq INTEGER NOT NULL, type TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE (run_id, seq));
  `);
  const ts = new Date().toISOString();
  legacy.prepare(`INSERT INTO agents (id, name, role, engine, cwd, permission_mode, created_at, updated_at) VALUES ('a1', 'GM', 'gm', 'codex', ?, 'auto', ?, ?)`).run(dir, ts, ts);
  legacy.prepare(`INSERT INTO runs (id, agent_id, source, prompt, status, final_text, created_at) VALUES ('r1', 'a1', 'user', 'old', 'completed', 'old answer', ?)`).run(ts);
  legacy.close();

  const db = new HubDatabase(dbPath);
  try {
    const r2 = db.createRun({ agent_id: 'a1', prompt: 'follow up', reply_to_run_id: 'r1' });
    assert.equal(r2.reply_to_run_id, 'r1');
    const listed = db.listRuns('a1');
    assert.equal(listed.length, 2);
    assert.equal(listed[1].reply_to_run_id, 'r1');
    assert.equal(listed[1].reply_to_preview, 'old answer');
  } finally {
    db.close();
  }
});
