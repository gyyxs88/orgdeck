import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { isUnsafeForAutoApprove, matchApprovalRule, validateApprovalRuleInput } from '../src/approval-policy.mjs';
import { buildInteractionResponse } from '../src/adapters/codex-app-server.mjs';
import { HubDatabase } from '../src/db.mjs';
import { buildTurnTimeline, formatToolOutput } from '../src/public/trace-utils.js';
import { testHub, until } from './fixtures/hub.mjs';

const mcpServerPath = fileURLToPath(new URL('../src/mcp-server.mjs', import.meta.url));
const snapshotScriptPath = fileURLToPath(new URL('../scripts/snapshot-db.mjs', import.meta.url));

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'orgdeck-p3-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function apiJson(hub, path, method = 'GET', body, expectedStatus = null, extraHeaders = {}) {
  const headers = {
    ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    ...extraHeaders,
  };
  const res = await fetch(`${hub.url}/api${path}`, {
    method,
    headers: Object.keys(headers).length ? headers : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (expectedStatus !== null) assert.equal(res.status, expectedStatus, text);
  else assert.ok(res.ok, `${method} ${path} failed (${res.status}): ${text}`);
  return text ? JSON.parse(text) : null;
}

async function queryMcpHandshake(extraArgs = []) {
  const child = spawn(process.execPath, [mcpServerPath, ...extraArgs], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const rl = createInterface({ input: child.stdout });
  const replies = {};
  const done = new Promise(resolve => {
    rl.on('line', line => {
      const parsed = JSON.parse(line);
      replies[parsed.id] = { raw: line, msg: parsed };
      if (replies[1] && replies[2]) resolve();
    });
  });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } }) + '\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
  await done;
  child.kill();
  return {
    init: replies[1].msg.result,
    tools: replies[2].msg.result.tools,
    totalBytes: Buffer.byteLength(replies[1].raw) + Buffer.byteLength(replies[2].raw),
  };
}

test('MCP --approval scope exposes only the 5 approval/read tools and shrinks payload >80%', async () => {
  const full = await queryMcpHandshake([]);
  const approval = await queryMcpHandshake(['--approval']);
  assert.equal(full.tools.length, 31);
  assert.deepEqual(
    approval.tools.map(t => t.name).sort(),
    ['decide_approval', 'escalate_approval', 'list_pending_approvals', 'read_agent', 'read_run']
  );
  assert.ok(approval.totalBytes < full.totalBytes * 0.25, `expected >75% reduction, got ${approval.totalBytes}/${full.totalBytes}`);
});

test('L0 approval policy restricts to mcp_elicitation only, requires explicit scope, and binds exact params', () => {
  // Explicit agent_id, allow_global, and exact tool_params required
  assert.throws(() => validateApprovalRuleInput({
    kind: 'mcp_elicitation', match: { server: 'codex_apps', tool_name: 'todoist.list_tasks', tool_params: {} }, response: { action: 'accept' },
  }), /agent_id/);
  assert.throws(() => validateApprovalRuleInput({
    agent_id: '*', kind: 'mcp_elicitation', match: { server: 'codex_apps', tool_name: 'todoist.list_tasks', tool_params: {} }, response: { action: 'accept' },
  }), /allow_global/);
  assert.throws(() => validateApprovalRuleInput({
    agent_id: 'a1', kind: 'mcp_elicitation', match: { server: 'codex_apps', tool_name: 'todoist.list_tasks' }, response: { action: 'accept' },
  }), /tool_params/);

  // Non-MCP kinds are strictly blocked (Plan A)
  assert.throws(() => validateApprovalRuleInput({
    agent_id: 'a1', kind: 'command_approval', match: { command_prefix: 'git status' }, response: { decision: 'accept' },
  }), /仅允许 mcp_elicitation/);
  assert.throws(() => validateApprovalRuleInput({
    agent_id: 'a1', kind: 'file_approval', match: { path_prefix: 'd:/x' }, response: { decision: 'accept' },
  }), /仅允许 mcp_elicitation/);
  assert.throws(() => validateApprovalRuleInput({
    agent_id: 'a1', kind: 'claude_permission', match: { tool_name: 'Read' }, response: { decision: 'accept' },
  }), /仅允许 mcp_elicitation/);

  // Dangerous tools, non-accept decisions, and persist are rejected
  assert.throws(() => validateApprovalRuleInput({
    agent_id: 'a1', kind: 'mcp_elicitation', match: { server: 'codex_apps', tool_name: 'gmail.send_email', tool_params: {} }, response: { action: 'accept' },
  }), /高危/);
  assert.throws(() => validateApprovalRuleInput({
    agent_id: 'a1', kind: 'mcp_elicitation', match: { server: 'codex_apps', tool_name: 'todoist.list_tasks', tool_params: {} }, response: { action: 'decline' },
  }), /仅允许单次批准/);
  assert.throws(() => validateApprovalRuleInput({
    agent_id: 'a1', kind: 'mcp_elicitation', match: { server: 'codex_apps', tool_name: 'todoist.list_tasks', tool_params: {} },
    response: { action: 'accept', _meta: { persist: 'session' } },
  }), /persist/);

  // Hard redlines at match time
  assert.equal(isUnsafeForAutoApprove('mcp_elicitation', { url: 'https://auth.example.com' }), 'external_url');
  assert.equal(isUnsafeForAutoApprove('mcp_elicitation', { requestedSchema: { properties: { secret: { type: 'string' } } } }), 'form_input_required');
  assert.equal(isUnsafeForAutoApprove('command_approval', { command: 'echo hi' }), 'unsupported_kind');
  assert.equal(isUnsafeForAutoApprove('mcp_elicitation', { serverName: 'codex_apps', _meta: { tool_name: 'stripe.create_refund', tool_params: {} } }), 'dangerous_tool');
  assert.equal(isUnsafeForAutoApprove('mcp_elicitation', { serverName: 'codex_apps', _meta: { tool_name: 'todoist.list_tasks' } }), 'non_canonical_tool_params');

  // Exact tool_params binding prevents widening to other arguments
  const rule = {
    id: 'r1', enabled: true, agent_id: 'a1', kind: 'mcp_elicitation',
    match: { server: 'codex_apps', tool_name: 'todoist.list_tasks', tool_params: { project: 'A' } },
    response: { action: 'accept' },
  };
  assert.ok(matchApprovalRule([rule], { id: 'a1' }, 'mcp_elicitation', {
    serverName: 'codex_apps', _meta: { tool_name: 'todoist.list_tasks', tool_params: { project: 'A' } },
  }));
  assert.equal(matchApprovalRule([rule], { id: 'a1' }, 'mcp_elicitation', {
    serverName: 'codex_apps', _meta: { tool_name: 'todoist.list_tasks', tool_params: { project: 'B' } },
  }), null);
});

test('L0 approval endpoints enforce admin credentials (blocking loopback agents) and pre-validate rememberRule', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'orgdeck-p3-l0-'));
  const { createHubServer } = await import('../src/server.mjs');
  const { once } = await import('node:events');
  const turns = new Map();
  const interactiveAdapter = {
    interactive: true,
    runTurn(agent, prompt, { onEvent, onInteraction }) {
      const done = Promise.withResolvers();
      turns.set(agent.id, { prompt, onEvent, onInteraction, finish: (text = 'ok') => done.resolve({ exitCode: 0, final: { text } }) });
      return { done: done.promise, interrupt: async () => done.resolve({ exitCode: 0, interrupted: true }) };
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
  const ctx = { url };
  const adminHeaders = { 'X-OrgDeck-Admin-Token': hub.approvalAdminToken };

  const [gm] = hub.db.listAgents();
  const worker = await apiJson(ctx, '/agents', 'POST', { name: '规则员工', role: 'worker', engine: 'codex', cwd: dir, parent_agent_id: gm.id });

  // Unauthenticated loopback agent CANNOT create approval rules (403)
  await apiJson(ctx, '/approval-rules', 'POST', {
    agent_id: worker.id, kind: 'mcp_elicitation',
    match: { server: 'codex_apps', tool_name: 'todoist.list_tasks', tool_params: {} },
    response: { action: 'accept' },
  }, 403);

  // Even a loopback agent that configures a remote password and logs in for a session cookie STILL cannot create rules (403)
  await apiJson(ctx, '/remote-access', 'PUT', { password: 'LoopbackBypassPassword123!' });
  const loginRes = await fetch(`${url}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'LoopbackBypassPassword123!' }),
  });
  assert.equal(loginRes.status, 200);
  const sessionCookie = loginRes.headers.get('set-cookie')?.split(';')[0];
  assert.ok(sessionCookie);
  await apiJson(ctx, '/approval-rules', 'POST', {
    agent_id: worker.id, kind: 'mcp_elicitation',
    match: { server: 'codex_apps', tool_name: 'todoist.list_tasks', tool_params: {} },
    response: { action: 'accept' },
  }, 403, { Cookie: sessionCookie });

  // Request carrying internal MCP headers is also blocked (403)
  await apiJson(ctx, '/approval-rules', 'POST', {
    agent_id: worker.id, kind: 'mcp_elicitation',
    match: { server: 'codex_apps', tool_name: 'todoist.list_tasks', tool_params: {} },
    response: { action: 'accept' },
  }, 403, { 'x-hub-token': '0'.repeat(64) });

  // First interaction without rule goes through normal approval path
  const run1 = await apiJson(ctx, `/agents/${worker.id}/send`, 'POST', { prompt: 'step 1' });
  await until(() => turns.get(worker.id));
  const elicitation = {
    kind: 'mcp_elicitation',
    method: 'mcpServer/elicitation/request',
    params: {
      serverName: 'codex_apps',
      message: 'Allow Todoist to list tasks',
      _meta: { tool_name: 'todoist.list_tasks', connector_id: 'conn-todoist', tool_params: { project: 'inbox' } },
    },
  };
  const pendingPromise = turns.get(worker.id).onInteraction(elicitation, {
    validateResponse: r => buildInteractionResponse(elicitation.method, elicitation.params, r),
  });
  await until(() => hub.scheduler.listPendingInteractions(worker.id).length === 1);
  const [pending] = hub.scheduler.listPendingInteractions(worker.id);

  // Loopback caller without admin token cannot use rememberRule, and pending interaction stays pending!
  await apiJson(ctx, `/interactions/${pending.id}/respond`, 'POST', {
    action: 'accept', rememberRule: { scope: 'agent' },
  }, 403);
  assert.equal(hub.scheduler.listPendingInteractions(worker.id).length, 1);

  // Invalid rememberRule option fails BEFORE resolving pending interaction
  await apiJson(ctx, `/interactions/${pending.id}/respond`, 'POST', {
    action: 'accept', rememberRule: { scope: 'global' },
  }, 400, adminHeaders);
  assert.equal(hub.scheduler.listPendingInteractions(worker.id).length, 1);

  // Valid admin token + rememberRule succeeds and records verified actor
  const resp = await apiJson(ctx, `/interactions/${pending.id}/respond`, 'POST', {
    action: 'accept',
    rememberRule: { scope: 'agent', note: '允许查看 Todoist 任务' },
  }, 200, adminHeaders);
  assert.ok(resp.rule?.id);
  assert.equal(resp.rule.created_by, 'human:admin-token');
  assert.deepEqual(await pendingPromise, { action: 'accept' });

  // Identical interaction hits L0 fast-path
  const t0 = performance.now();
  const autoResp = await turns.get(worker.id).onInteraction(elicitation, {
    validateResponse: r => buildInteractionResponse(elicitation.method, elicitation.params, r),
  });
  assert.deepEqual(autoResp, { action: 'accept' });
  assert.ok(performance.now() - t0 < 100);
  assert.equal(hub.scheduler.listPendingInteractions(worker.id).length, 0);

  // Different tool_params does NOT match the remembered rule!
  const differentParams = {
    ...elicitation,
    params: {
      ...elicitation.params,
      _meta: { ...elicitation.params._meta, tool_params: { project: 'other' } },
    },
  };
  const diffPromise = turns.get(worker.id).onInteraction(differentParams, {
    validateResponse: r => buildInteractionResponse(differentParams.method, differentParams.params, r),
  });
  await until(() => hub.scheduler.listPendingInteractions(worker.id).length === 1);
  const [pendingDiff] = hub.scheduler.listPendingInteractions(worker.id);
  await apiJson(ctx, `/interactions/${pendingDiff.id}/respond`, 'POST', { action: 'decline' });
  assert.deepEqual(await diffPromise, { action: 'decline' });

  const auditEvent = hub.db.listEvents(run1.id).find(e => e.type === 'interaction_auto_approved');
  assert.ok(auditEvent);
  assert.equal(JSON.parse(auditEvent.payload_json).rule_id, resp.rule.id);

  // Unauthenticated DELETE is blocked (403); admin token DELETE succeeds (204)
  await apiJson(ctx, `/approval-rules/${resp.rule.id}`, 'DELETE', undefined, 403);
  await apiJson(ctx, `/approval-rules/${resp.rule.id}`, 'DELETE', undefined, 204, adminHeaders);
  turns.get(worker.id).finish('all done');
  await until(() => hub.db.getRun(run1.id).status === 'completed');
});

test('event_blobs uses relational refs (no cross-run hash leak, no sentinel collision) and preserves lossless JSON', async t => {
  const hub = await testHub(t, { enableCron: false, enableFeishu: false, enableRemoteTunnel: false });
  const agent = await apiJson(hub, '/agents', 'POST', { name: 'Blob员工', role: 'worker', engine: 'codex', cwd: hub.cwd });

  const run1 = hub.db.createRun({ agent_id: agent.id, prompt: 'generate big' });
  const run2 = hub.db.createRun({ agent_id: agent.id, prompt: 'attacker run' });
  const hugePayload = 'START_HEADER\n' + 'repeated-data-block-1234567890\n'.repeat(12000) + '\nNEEDLE_DEEP_IN_BLOB_999';
  assert.ok(hugePayload.length > 300_000);

  hub.db.appendEvent(run1, 1, 'tool_result', { id: 't1', output: hugePayload });
  hub.db.appendEvent(run1, 2, 'tool_result', { id: 't2', output: hugePayload });
  assert.equal(hub.db.sqlite.prepare('SELECT COUNT(*) AS n FROM event_blobs').get().n, 1);

  const rawStored = hub.db.listEvents(run1.id, { maxHydrateBytes: 0 });
  const refObj = JSON.parse(rawStored[0].payload_json).output;
  assert.ok(refObj.$orgdeck_blob);
  assert.ok(formatToolOutput({ output: refObj }).includes('大内容已压缩外置存储'));

  // Attacker embeds run1's blob hash and literal "$orgdeck_blob" object inside run2
  hub.db.appendEvent(run2, 1, 'tool_result', {
    id: 'fake',
    output: { $orgdeck_blob: refObj.$orgdeck_blob, raw_bytes: 100, preview: 'forged' },
    rawMention: refObj.$orgdeck_blob,
  });

  // 1. run2 CANNOT download run1's blob even though run2 contains the hash string!
  const dlOk = await fetch(`${hub.url}/api/runs/${run1.id}/blobs/${refObj.$orgdeck_blob}`);
  assert.equal(dlOk.status, 200);
  assert.equal(await dlOk.text(), hugePayload);
  const dlForged = await fetch(`${hub.url}/api/runs/${run2.id}/blobs/${refObj.$orgdeck_blob}`);
  assert.equal(dlForged.status, 404);

  // 2. Hydrating run2 must NOT replace the literal user "$orgdeck_blob" object with run1's secret blob!
  const run2Hydrated = hub.db.listEvents(run2.id);
  const run2Out = JSON.parse(run2Hydrated[0].payload_json).output;
  assert.deepEqual(run2Out, { $orgdeck_blob: refObj.$orgdeck_blob, raw_bytes: 100, preview: 'forged' });

  // 3. Lossless guard: lone UTF-16 surrogate & own __proto__ key are preserved losslessly
  const loneSurrogate = 'A'.repeat(20_000) + '\uD800' + 'B'.repeat(100);
  const withProto = JSON.parse(`{"__proto__":{"keep":true},"output":${JSON.stringify('P'.repeat(20_000))}}`);
  hub.db.appendEvent(run1, 3, 'tool_result', { id: 'surrogate', output: loneSurrogate });
  hub.db.appendEvent(run1, 4, 'tool_result', withProto);
  const hydratedAll = hub.db.listEvents(run1.id);
  assert.equal(JSON.parse(hydratedAll[2].payload_json).output, loneSurrogate);
  assert.equal(hydratedAll[3].payload_json, JSON.stringify(withProto));

  // 4. Default REST omits huge >256KB blob inline, ?hydrate=1 returns full string
  const restLight = await apiJson(hub, `/runs/${run1.id}/events`);
  assert.equal(restLight[0].payload.output.$orgdeck_blob, refObj.$orgdeck_blob);
  const restFull = await apiJson(hub, `/runs/${run1.id}/events?hydrate=1`);
  assert.equal(restFull[0].payload.output, hugePayload);

  // 5. searchRuns(includeEvents=true) finds deep keyword inside externalized blob with run filters applied
  const found = hub.db.searchRuns({ agentIds: [agent.id], query: 'NEEDLE_DEEP_IN_BLOB_999', includeEvents: true });
  assert.equal(found.total, 1);
  assert.equal(found.items[0].runId, run1.id);
  assert.ok(found.items[0].matchedSnippet.includes('NEEDLE_DEEP_IN_BLOB_999'));
});

test('long text and final events (>20KB) are never externalized and render safely over SSE and timeline', async t => {
  const hub = await testHub(t, { enableCron: false, enableFeishu: false, enableRemoteTunnel: false });
  const agent = await apiJson(hub, '/agents', 'POST', { name: '长回复员工', role: 'worker', engine: 'codex', cwd: hub.cwd });

  const sseEvents = [];
  const abort = new AbortController();
  const sseRes = await fetch(`${hub.url}/api/events?agentId=${agent.id}`, { signal: abort.signal });
  const reader = (async () => {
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

  const longReply = '长报告段落内容。\n'.repeat(2500);
  assert.ok(longReply.length > 20_000);
  const run = await apiJson(hub, `/agents/${agent.id}/send`, 'POST', { prompt: 'write long' });
  await until(() => hub.turns.get(agent.id));
  hub.turns.get(agent.id).child.stdout.write(JSON.stringify({ type: 'text', payload: { text: longReply } }) + '\n');
  hub.finish(agent.id, { text: longReply });
  await until(() => hub.db.getRun(run.id).status === 'completed');
  await until(() => sseEvents.some(e => e.type === 'final'));
  abort.abort();
  await reader;

  const textEv = sseEvents.find(e => e.type === 'text');
  const finalEv = sseEvents.find(e => e.type === 'final');
  assert.equal(typeof textEv.payload.text, 'string');
  assert.equal(textEv.payload.text, longReply);
  assert.equal(typeof finalEv.payload.text, 'string');
  assert.equal(finalEv.payload.text, longReply);

  // buildTurnTimeline must not throw on 20KB+ text/final events
  const timeline = buildTurnTimeline(sseEvents, { finalText: longReply, status: 'completed' });
  assert.ok(timeline.blocks.some(b => b.kind === 'text' && b.text === longReply));
  assert.equal(hub.db.sqlite.prepare('SELECT COUNT(*) AS n FROM event_blob_refs').get().n, 0);
});

test('compactLargeEvents compacts only tool events with pre-commit verify and pruneOrphanBlobs cleans unused blobs', t => {
  const dir = scratch(t);
  const db = new HubDatabase(join(dir, 'compact.sqlite'));
  try {
    const agent = db.createAgent({ name: 'LegacyBig', role: 'worker', engine: 'codex', cwd: dir });
    const run = db.createRun({ agent_id: agent.id, prompt: 'old' });
    const big = 'LEGACY_BIG_TEXT_'.repeat(3000);
    db.sqlite.prepare(
      'INSERT INTO events (run_id, agent_id, seq, type, payload_json, created_at) VALUES (?, ?, 1, ?, ?, ?)'
    ).run(run.id, agent.id, 'tool_result', JSON.stringify({ output: big }), new Date().toISOString());
    db.sqlite.prepare(
      'INSERT INTO events (run_id, agent_id, seq, type, payload_json, created_at) VALUES (?, ?, 2, ?, ?, ?)'
    ).run(run.id, agent.id, 'text', JSON.stringify({ text: big }), new Date().toISOString());

    const stats = db.compactLargeEvents({ verify: true });
    assert.equal(stats.compacted, 1);
    assert.ok(stats.rawBytesAfter < stats.rawBytesBefore * 0.1);
    assert.equal(JSON.parse(db.listEvents(run.id)[0].payload_json).output, big);
    // text event stayed uncompacted
    assert.equal(JSON.parse(db.listEvents(run.id, { maxHydrateBytes: 0 })[1].payload_json).text, big);

    // Deleting run cascades event_blob_refs and pruneOrphanBlobs reclaims the blob atomically
    db.sqlite.prepare('DELETE FROM runs WHERE id = ?').run(run.id);
    assert.equal(db.pruneOrphanBlobs(), 1);
    assert.equal(db.sqlite.prepare('SELECT COUNT(*) AS n FROM event_blobs').get().n, 0);
  } finally {
    db.close();
  }
});

test('async log writer flushes completely BEFORE run reaches completed terminal status', async t => {
  const hub = await testHub(t, { enableCron: false, enableFeishu: false, enableRemoteTunnel: false });
  const agent = await apiJson(hub, '/agents', 'POST', { name: '日志员工', role: 'worker', engine: 'claude', cwd: hub.cwd });
  const run = await apiJson(hub, `/agents/${agent.id}/send`, 'POST', { prompt: 'log check' });
  await until(() => hub.turns.get(agent.id));
  hub.turns.get(agent.id).child.stdout.write(JSON.stringify({ type: 'text', payload: { text: 'hello log' } }) + '\n');
  hub.finish(agent.id, { text: 'done' });
  await until(() => hub.db.getRun(run.id).status === 'completed');
  // Must be readable immediately upon completed status without polling!
  const saved = hub.db.getRun(run.id);
  assert.ok(readFileSync(saved.log_path, 'utf8').includes('hello log'));
});

test('snapshot-db.mjs safely snapshots paths with spaces, Chinese characters, and single quotes, and refuses self-overwrite', t => {
  const base = scratch(t);
  const trickyDir = join(base, "orgdeck 备份 'quote' 目录");
  mkdirSync(trickyDir, { recursive: true });
  const srcPath = join(trickyDir, 'hub.sqlite');
  const dstPath = join(trickyDir, "hub 'snap' 副本.sqlite");
  const db = new HubDatabase(srcPath);
  db.createAgent({ name: '快照测试', role: 'gm', engine: 'codex', cwd: base });
  db.close();

  // Refuses overwriting source DB without deleting it
  assert.throws(() => execFileSync(process.execPath, [snapshotScriptPath, srcPath, srcPath], { stdio: 'pipe' }));
  assert.ok(readFileSync(srcPath).length > 0);

  execFileSync(process.execPath, [snapshotScriptPath, srcPath, dstPath], { stdio: 'pipe' });

  const check = new DatabaseSync(dstPath, { readOnly: true });
  try {
    assert.equal(Object.values(check.prepare('PRAGMA quick_check').get())[0], 'ok');
    assert.equal(check.prepare('SELECT COUNT(*) AS n FROM agents').get().n, 1);
  } finally {
    check.close();
  }
});

test('HubDatabase.transaction recovers cleanly if BEGIN IMMEDIATE throws transiently', t => {
  const dir = scratch(t);
  const db = new HubDatabase(join(dir, 'tx-retry.sqlite'));
  try {
    const origExec = db.sqlite.exec.bind(db.sqlite);
    let failOnce = true;
    db.sqlite.exec = sql => {
      if (failOnce && sql === 'BEGIN IMMEDIATE') {
        failOnce = false;
        throw new Error('SQLITE_BUSY: database is locked');
      }
      return origExec(sql);
    };
    assert.throws(() => db.transaction(() => 'nope'), /SQLITE_BUSY/);
    // Subsequent call must start a fresh BEGIN IMMEDIATE (not SAVEPOINT sp_1!)
    const ok = db.transaction(() => {
      db.createAgent({ name: '重试成功', role: 'gm', engine: 'codex', cwd: dir });
      return 'ok';
    });
    assert.equal(ok, 'ok');
    assert.equal(db.listAgents(true).length, 1);
  } finally {
    db.close();
  }
});
