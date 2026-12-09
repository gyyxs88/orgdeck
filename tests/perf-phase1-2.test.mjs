import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { buildAppServerArgs, discoverLocalStdioMcps } from '../src/adapters/codex-app-server.mjs';
import { resolveCodexNativeBinary } from '../src/adapters/process-utils.mjs';
import { CronService } from '../src/cron.mjs';
import { HubDatabase } from '../src/db.mjs';
import { probeCodexRateLimits } from '../src/quota.mjs';
import { testHub, until } from './fixtures/hub.mjs';

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'orgdeck-perf-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function apiJson(hub, path, method = 'GET', body) {
  const res = await fetch(`${hub.url}/api${path}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  assert.ok(res.ok, `${method} ${path} failed (${res.status}): ${text}`);
  return text ? JSON.parse(text) : null;
}

function emitEvent(hub, agentId, type, payload) {
  hub.turns.get(agentId).child.stdout.write(JSON.stringify({ type, payload }) + '\n');
}

test('events REST and SSE omit duplicate payload_json while DB retains raw column', async t => {
  const hub = await testHub(t, { enableCron: false, enableFeishu: false, enableRemoteTunnel: false });
  const agent = await apiJson(hub, '/agents', 'POST', { name: 'SSE去重测试', role: 'worker', engine: 'codex', cwd: hub.cwd });

  const sseEvents = [];
  const sseAbort = new AbortController();
  const sseRes = await fetch(`${hub.url}/api/events?agentId=${agent.id}`, { signal: sseAbort.signal });
  const sseReader = (async () => {
    const decoder = new TextDecoder();
    let buf = '';
    for await (const chunk of sseRes.body) {
      buf += decoder.decode(chunk, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const dataLine = frame.split('\n').find(l => l.startsWith('data: '));
        if (dataLine) sseEvents.push(JSON.parse(dataLine.slice(6)));
      }
    }
  })().catch(() => {});

  const run = await apiJson(hub, `/agents/${agent.id}/send`, 'POST', { prompt: 'hello' });
  await until(() => hub.turns.get(agent.id));
  emitEvent(hub, agent.id, 'tool_call', { id: 'tc1', tool: 'shell', command: 'echo hi' });
  emitEvent(hub, agent.id, 'tool_result', { id: 'tc1', output: 'hi' });
  hub.finish(agent.id, { text: 'done' });
  await until(() => hub.db.getRun(run.id).status === 'completed');
  await until(() => sseEvents.some(e => e.type === 'final'));
  sseAbort.abort();
  await sseReader;

  // DB row still has payload_json
  const dbRows = hub.db.listEvents(run.id);
  assert.ok(dbRows.every(r => typeof r.payload_json === 'string'));

  // REST omits payload_json
  const restEvents = await apiJson(hub, `/runs/${run.id}/events`);
  assert.ok(restEvents.length >= 3);
  assert.ok(restEvents.every(e => !Object.hasOwn(e, 'payload_json') && e.payload && typeof e.payload === 'object'));

  const runDetail = await apiJson(hub, `/runs/${run.id}`);
  assert.ok(runDetail.events.every(e => !Object.hasOwn(e, 'payload_json')));

  // SSE omits payload_json
  assert.ok(sseEvents.length >= 3);
  assert.ok(sseEvents.every(e => !Object.hasOwn(e, 'payload_json') && e.payload && typeof e.payload === 'object'));
});

test('SSE scope=overview filters heavy text/tool_result and emits throttled live_note', async t => {
  const hub = await testHub(t, { enableCron: false, enableFeishu: false, enableRemoteTunnel: false });
  const agent = await apiJson(hub, '/agents', 'POST', { name: '概览流测试', role: 'worker', engine: 'codex', cwd: hub.cwd });

  const overviewEvents = [];
  const abort = new AbortController();
  const res = await fetch(`${hub.url}/api/events?scope=overview`, { signal: abort.signal });
  const reader = (async () => {
    const decoder = new TextDecoder();
    let buf = '';
    for await (const chunk of res.body) {
      buf += decoder.decode(chunk, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const dataLine = frame.split('\n').find(l => l.startsWith('data: '));
        if (dataLine) overviewEvents.push(JSON.parse(dataLine.slice(6)));
      }
    }
  })().catch(() => {});

  await apiJson(hub, `/agents/${agent.id}/send`, 'POST', { prompt: 'stream big' });
  await until(() => hub.turns.get(agent.id));
  emitEvent(hub, agent.id, 'tool_result', { id: 'big', output: 'X'.repeat(200_000) });
  emitEvent(hub, agent.id, 'text', { text: '第一行\n最终摘要行', delta: true });
  await until(() => overviewEvents.some(e => e.type === 'live_note'));
  hub.finish(agent.id, { text: 'done' });
  await until(() => overviewEvents.some(e => e.type === 'status' && e.payload?.status === 'completed'));
  abort.abort();
  await reader;

  assert.equal(overviewEvents.some(e => e.type === 'text'), false);
  assert.equal(overviewEvents.some(e => e.type === 'tool_result'), false);
  assert.equal(overviewEvents.some(e => e.type === 'final'), false);
  const noteEv = overviewEvents.find(e => e.type === 'live_note');
  assert.ok(noteEv && noteEv.payload.note.includes('最终摘要行'));
});

test('SSE backpressure disconnects stalled slow clients exceeding byte budget', async t => {
  const hub = await testHub(t, {
    enableCron: false, enableFeishu: false, enableRemoteTunnel: false,
    maxSseBufferedBytes: 1024,
  });
  const agent = await apiJson(hub, '/agents', 'POST', { name: '慢连接测试', role: 'worker', engine: 'codex', cwd: hub.cwd });
  const port = hub.server.address().port;

  const socket = connect({ host: '127.0.0.1', port });
  let closed = false;
  socket.on('close', () => { closed = true; });
  await new Promise(resolve => socket.once('connect', resolve));
  socket.write(`GET /api/events?agentId=${agent.id} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`);
  await new Promise(resolve => socket.once('data', resolve));
  // Pause reading so server socket buffer fills up
  socket.pause();

  await apiJson(hub, `/agents/${agent.id}/send`, 'POST', { prompt: 'flood' });
  await until(() => hub.turns.get(agent.id));
  const payload = Object.fromEntries(Array.from({ length: 16 }, (_, k) => ['k' + k, 'A'.repeat(12 * 1024)]));
  for (let i = 0; i < 32 && !closed; i++) {
    emitEvent(hub, agent.id, 'tool_result', { id: 'r' + i, ...payload });
    await new Promise(r => setTimeout(r, 10));
  }
  socket.resume();
  await until(() => closed);
  assert.equal(closed, true);
  hub.finish(agent.id, { text: 'done' });
});

test('static assets support quality negotiation and representation-specific ETag 304', async t => {
  const hub = await testHub(t, { enableCron: false, enableFeishu: false, enableRemoteTunnel: false });

  const brRes = await fetch(`${hub.url}/app.js`, { headers: { 'Accept-Encoding': 'br, gzip' } });
  assert.equal(brRes.status, 200);
  assert.equal(brRes.headers.get('content-encoding'), 'br');
  assert.equal(brRes.headers.get('vary'), 'Accept-Encoding');
  const brEtag = brRes.headers.get('etag');
  assert.ok(brEtag && brEtag.endsWith('-br"'));

  // Matching representation ETag returns 304
  const notMod = await fetch(`${hub.url}/app.js`, { headers: { 'Accept-Encoding': 'br, gzip', 'If-None-Match': brEtag } });
  assert.equal(notMod.status, 304);

  // Cross-encoding If-None-Match (br ETag on gzip request) must NOT return 304
  const gzCross = await fetch(`${hub.url}/app.js`, { headers: { 'Accept-Encoding': 'br;q=0, gzip', 'If-None-Match': brEtag } });
  assert.equal(gzCross.status, 200);
  assert.equal(gzCross.headers.get('content-encoding'), 'gzip');
  assert.ok(gzCross.headers.get('etag')?.endsWith('-gz"'));

  const gzRes = await fetch(`${hub.url}/style.css`, { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(gzRes.status, 200);
  assert.equal(gzRes.headers.get('content-encoding'), 'gzip');

  // Explicit rejection of all encodings including identity returns 406
  const notAcceptable = await fetch(`${hub.url}/style.css`, { headers: { 'Accept-Encoding': 'br;q=0, gzip;q=0, identity;q=0' } });
  assert.equal(notAcceptable.status, 406);
});

test('HubDatabase backfills has_trace on legacy DB, aggregates listAgents accurately, and checks hasEventAfterSeq', t => {
  const dir = scratch(t);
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
  legacy.prepare(`INSERT INTO runs (id, agent_id, source, prompt, status, created_at) VALUES ('r1', 'a1', 'user', 'hi', 'completed', ?)`).run(ts);
  legacy.prepare(`INSERT INTO runs (id, agent_id, source, prompt, status, created_at) VALUES ('r2', 'a1', 'user', 'hi2', 'completed', ?)`).run(ts);
  legacy.prepare(`INSERT INTO events (run_id, agent_id, seq, type, payload_json, created_at) VALUES ('r1', 'a1', 1, 'tool_call', '{"tool":"x"}', ?)`).run(ts);
  legacy.prepare(`INSERT INTO events (run_id, agent_id, seq, type, payload_json, created_at) VALUES ('r2', 'a1', 1, 'text', '{"text":"ok"}', ?)`).run(ts);
  legacy.close();

  const db = new HubDatabase(dbPath);
  try {
    const listed = db.listRuns('a1');
    assert.equal(listed.find(r => r.id === 'r1').has_trace, 1);
    assert.equal(listed.find(r => r.id === 'r2').has_trace, 0);
    assert.equal(db.hasEventAfterSeq('r1', 0, 'tool_call'), true);
    assert.equal(db.hasEventAfterSeq('r1', 1, 'tool_call'), false);

    const r2 = db.getRun('r2');
    db.appendEvent(r2, 2, 'thought', { text: 'thinking' });
    assert.equal(db.getRun('r2').has_trace, 1);

    db.updateRun('r1', { input_tokens: 100, output_tokens: 50, total_tokens: 150 });
    db.createRun({ agent_id: 'a1', prompt: 'q', status: 'queued' });
    db.createRun({ agent_id: 'a1', prompt: 'p1', status: 'pending_approval', approval_assignee_id: null });
    db.createRun({ agent_id: 'a1', prompt: 'p2', status: 'pending_approval', approval_assignee_id: 'a1' });
    db.createDecision({ agent_id: 'a1', title: 'D1', summary: 'S1', options: ['A', 'B'] });
    db.createTopic({ agent_id: 'a1', title: 'T1' });
    db.createSchedule({ agent_id: 'a1', name: 'S1', cron_expr: '0 * * * *', prompt: 'run', enabled: 1 });

    const [agg] = db.listAgents(true);
    assert.equal(agg.input_tokens, 100);
    assert.equal(agg.output_tokens, 50);
    assert.equal(agg.total_tokens, 150);
    assert.equal(agg.queued_runs, 1);
    assert.equal(agg.pending_approvals, 1);
    assert.equal(agg.internal_approvals, 1);
    assert.equal(agg.pending_decisions, 1);
    assert.equal(agg.open_topics, 1);
    assert.equal(agg.active_schedules, 1);
  } finally {
    db.close();
  }
});

test('CronService runs due check_command schedules concurrently with bounded pool', async t => {
  const dir = scratch(t);
  const db = new HubDatabase(join(dir, 'cron.sqlite'));
  try {
    const agent = db.createAgent({ name: 'CronWorker', role: 'worker', engine: 'codex', cwd: dir });
    const dueIso = new Date(Date.now() - 60_000).toISOString();
    for (let i = 0; i < 4; i++) {
      db.createSchedule({
        agent_id: agent.id, name: `check-${i}`, cron_expr: '* * * * *', prompt: 'alert',
        check_command: 'echo ok', next_run_at: dueIso, enabled: 1,
      });
    }
    let inFlight = 0;
    let maxObserved = 0;
    const cron = new CronService(db, { sendTask: () => ({ run: { id: 'r-x' } }) }, {
      enabled: false,
      maxConcurrentChecks: 4,
      runCheck: async () => {
        inFlight++;
        maxObserved = Math.max(maxObserved, inFlight);
        await new Promise(r => setTimeout(r, 60));
        inFlight--;
        return { stdout: '', stderr: '' };
      },
    });
    await cron.tick(new Date());
    assert.ok(maxObserved >= 3, `expected concurrent check execution, got maxObserved=${maxObserved}`);
  } finally {
    db.close();
  }
});

test('CronService claims check_command at slot acquisition and skips deleted/edited schedules', async t => {
  const dir = scratch(t);
  const db = new HubDatabase(join(dir, 'cron-cancel.sqlite'));
  try {
    const agent = db.createAgent({ name: 'CronCancel', role: 'worker', engine: 'codex', cwd: dir });
    const dueIso = new Date(Date.now() - 60_000).toISOString();
    const s1 = db.createSchedule({
      agent_id: agent.id, name: 'first', cron_expr: '@once', one_shot: 1, prompt: 'a',
      check_command: 'echo 1', next_run_at: dueIso, enabled: 1,
    });
    const s2 = db.createSchedule({
      agent_id: agent.id, name: 'second', cron_expr: '@once', one_shot: 1, prompt: 'b',
      check_command: 'echo 2', next_run_at: dueIso, enabled: 1,
    });
    const executed = [];
    const cron = new CronService(db, { sendTask: () => ({ run: { id: 'r-x' } }) }, {
      enabled: false,
      maxConcurrentChecks: 1,
      runCheck: async cmd => {
        executed.push(cmd);
        // Disable second schedule while first is running
        db.updateSchedule(s2.id, { enabled: 0 });
        await new Promise(r => setTimeout(r, 20));
        return { stdout: '', stderr: '' };
      },
    });
    await cron.tick(new Date());
    assert.deepEqual(executed, ['echo 1']);
    assert.equal(db.getSchedule(s1.id).enabled, 0);

    // Stopping cron while a check is in flight prevents post-stop sendTask/updateSchedule
    let dispatched = 0;
    const s3 = db.createSchedule({
      agent_id: agent.id, name: 'stop-race', cron_expr: '@once', one_shot: 1, prompt: 'c',
      check_command: 'echo 3', next_run_at: dueIso, enabled: 1,
    });
    const gate = Promise.withResolvers();
    const cron2 = new CronService(db, { sendTask: () => { dispatched++; return { run: { id: 'r-bad' } }; } }, {
      enabled: false,
      runCheck: async () => {
        await gate.promise;
        return { stdout: 'alert output', stderr: '' };
      },
    });
    const tickPromise = cron2.tick(new Date());
    await new Promise(r => setTimeout(r, 20));
    cron2.stop();
    gate.resolve();
    await tickPromise;
    await cron2.drain(1000);
    assert.equal(dispatched, 0);
    assert.equal(db.getSchedule(s3.id).last_check_status, null);
  } finally {
    db.close();
  }
});

test('Codex adapter disables local stdio MCPs (including top-level & inline/quoted TOML), preserves URL MCPs & agent_hub, and honors allowedMcps', t => {
  const codexHome = scratch(t);
  writeFileSync(join(codexHome, 'config.toml'), [
    'mcp_servers = { top_inline = { command = "node", args = ["top.mjs"] } }',
    '',
    '[mcp_servers.rea]',
    'command = "C:\\\\tools\\\\node.exe"',
    'args = ["rea.mjs", "mcp"]',
    '',
    '[mcp_servers."weird]name"]',
    '"command" = "node"',
    '',
    '[mcp_servers]',
    'inline_stdio = { command = "python", args = ["srv.py"] }',
    '',
    '[mcp_servers.agent_hub]',
    'command = "node"',
    '',
    '[mcp_servers.openaiDeveloperDocs]',
    'url = "https://developers.openai.com/mcp"',
    '',
    '[mcp_servers.already_off]',
    'command = "node"',
    'enabled = false',
  ].join('\n'));

  const discovered = discoverLocalStdioMcps(codexHome).sort();
  assert.deepEqual(discovered, ['agent_hub', 'inline_stdio', 'rea', 'top_inline', 'weird]name']);

  const defaultArgs = buildAppServerArgs(
    { role: 'manager' },
    { codexHome, hubContext: { url: 'http://127.0.0.1:18800', token: 't', callerId: 'c', runId: 'r', role: 'manager' } }
  );
  assert.ok(defaultArgs.includes('mcp_servers.rea.enabled=false'));
  assert.ok(defaultArgs.includes('mcp_servers.top_inline.enabled=false'));
  assert.ok(defaultArgs.includes('mcp_servers.inline_stdio.enabled=false'));
  assert.ok(defaultArgs.some(a => a.includes('"weird]name"={enabled=false')));
  assert.ok(!defaultArgs.includes('mcp_servers.agent_hub.enabled=false'));
  assert.ok(defaultArgs.includes('mcp_servers.agent_hub.enabled=true'));
  assert.ok(!defaultArgs.some(a => a.includes('openaiDeveloperDocs')));
  assert.ok(!defaultArgs.some(a => a.includes('already_off')));

  const allowArgs = buildAppServerArgs({ role: 'manager', extra_config_json: JSON.stringify({ allowedMcps: ['rea'] }) }, { codexHome });
  assert.ok(!allowArgs.some(a => a.includes('mcp_servers.rea')));
});

test('resolveCodexNativeBinary resolves native exe via module resolution when present and falls back safely when absent', t => {
  if (process.platform !== 'win32') return;
  const root = scratch(t);
  const script = join(root, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  mkdirSync(join(root, 'node_modules', '@openai', 'codex', 'bin'), { recursive: true });
  writeFileSync(script, '// stub');
  assert.equal(resolveCodexNativeBinary(script), null);

  const pkg = process.arch === 'arm64' ? 'codex-win32-arm64' : 'codex-win32-x64';
  const triple = process.arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc';
  const pkgRoot = join(root, 'node_modules', '@openai', 'codex', 'node_modules', '@openai', pkg);
  const nativeBin = join(pkgRoot, 'vendor', triple, 'bin', 'codex.exe');
  mkdirSync(join(pkgRoot, 'vendor', triple, 'bin'), { recursive: true });
  writeFileSync(join(pkgRoot, 'package.json'), JSON.stringify({ name: '@openai/' + pkg, version: '1.0.0' }));
  writeFileSync(nativeBin, 'MZ');

  const resolved = resolveCodexNativeBinary(script);
  assert.equal(resolved.command, nativeBin);
  assert.equal(resolved.envOverrides.CODEX_MANAGED_BY_NPM, '1');
  assert.ok(resolved.envOverrides.CODEX_MANAGED_PACKAGE_ROOT);
});

test('probeCodexRateLimits reuses live session reader before spawning a cold process', async () => {
  let called = 0;
  const result = await probeCodexRateLimits({
    command: 'non-existent-codex-binary-should-not-run',
    readFromLiveSession: async () => {
      called++;
      return {
        rateLimits: {
          planType: 'plus',
          primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 3600 },
        },
      };
    },
  });
  assert.equal(called, 1);
  assert.equal(result.ok, true);
  assert.equal(result.planType, 'plus');
  assert.equal(result.windows[0].usedPercent, 25);
});

test('scheduler releases activeRuns and reconciles DB status even if terminal transaction throws', async t => {
  const hub = await testHub(t, { enableCron: false, enableFeishu: false, enableRemoteTunnel: false });
  const agent = await apiJson(hub, '/agents', 'POST', { name: 'FaultyFinish', role: 'worker', engine: 'codex', cwd: hub.cwd });
  const run = await apiJson(hub, `/agents/${agent.id}/send`, 'POST', { prompt: 'work' });
  await until(() => hub.turns.get(agent.id));

  const origTx = hub.db.transaction.bind(hub.db);
  hub.db.transaction = () => { throw new Error('simulated disk full'); };
  try {
    hub.finish(agent.id, { text: 'ok' });
    await until(() => !hub.scheduler.activeRuns.has(agent.id));
    assert.equal(hub.scheduler.activeRuns.has(agent.id), false);
    assert.equal(hub.db.getRun(run.id).status, 'failed');
    assert.equal(hub.db.getAgent(agent.id).status, 'error');
  } finally {
    hub.db.transaction = origTx;
  }
});
