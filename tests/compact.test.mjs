import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createHubServer } from '../src/server.mjs';
import { until } from './fixtures/hub.mjs';

test('Native /compact preserves session_id, updates token usage, rejects unsupported engines, and suppresses superior callbacks', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'orgdeck-compact-test-'));
  const recorded = [];

  const fakeAdapter = {
    interactive: true,
    runTurn(agent, prompt, { compact, onEvent }) {
      recorded.push({ agentId: agent.id, engine: agent.engine, prompt, compact: Boolean(compact), sessionId: agent.session_id });
      const { promise, resolve } = Promise.withResolvers();
      queueMicrotask(() => {
        const sid = agent.session_id ?? 'sess-' + agent.engine + '-1';
        if (!agent.session_id) onEvent?.({ type: 'session', payload: { sessionId: sid } });
        if (compact) {
          onEvent?.({ type: 'usage', payload: { usage: { input_tokens: 1500, output_tokens: 200, total_tokens: 1700, context_tokens: 12000, context_window: 1000000 } } });
          resolve({
            exitCode: 0,
            sessionId: sid,
            final: {
              text: '✅ 原生上下文压缩已完成（保留当前会话）。',
              usage: { input_tokens: 1500, output_tokens: 200, total_tokens: 1700, context_tokens: 12000, context_window: 1000000 },
            },
          });
        } else {
          onEvent?.({ type: 'usage', payload: { usage: { input_tokens: 400000, output_tokens: 1000, total_tokens: 401000, context_tokens: 400000, context_window: 1000000 } } });
          resolve({
            exitCode: 0,
            sessionId: sid,
            final: {
              text: '普通回复完成',
              usage: { input_tokens: 400000, output_tokens: 1000, total_tokens: 401000, context_tokens: 400000, context_window: 1000000 },
            },
          });
        }
      });
      return { done: promise, interrupt: async () => {} };
    },
  };

  const hub = createHubServer({
    dataDir,
    defaultCwd: dataDir,
    getAdapter: () => fakeAdapter,
    gmSystemPrompt: null,
    enableCron: false,
    enableFeishu: false,
    enableRemoteTunnel: false,
  });
  hub.server.listen(0, '127.0.0.1');
  await once(hub.server, 'listening');
  const base = 'http://127.0.0.1:' + hub.server.address().port;

  t.after(async () => {
    await hub.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  const gm = hub.db.listAgents(false).find(a => a.role === 'gm');
  const mgr = hub.db.createAgent({
    name: '测试主管', role: 'manager', engine: 'codex', cwd: dataDir,
    parent_agent_id: gm.id, auto_report_to: gm.id,
  });
  const oc = hub.db.createAgent({
    name: 'OC执行员', role: 'worker', engine: 'opencode', cwd: dataDir,
    parent_agent_id: mgr.id, session_id: 'oc-sess-1',
  });

  // 1. Compact before any session exists -> 409 NO_ACTIVE_SESSION
  const rNoSess = await fetch(`${base}/api/agents/${mgr.id}/compact`, { method: 'POST' });
  assert.equal(rNoSess.status, 409);

  // 2. Unsupported engine (opencode) -> 400 COMPACT_UNSUPPORTED
  const rUnsup = await fetch(`${base}/api/agents/${oc.id}/compact`, { method: 'POST' });
  assert.equal(rUnsup.status, 400);
  const unsupBody = await rUnsup.json();
  assert.equal(unsupBody.error, 'COMPACT_UNSUPPORTED');

  // 3. Establish an active session on GM (agy) and manager (codex)
  await fetch(`${base}/api/agents/${gm.id}/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: '第一轮建立会话' }),
  });
  await until(() => hub.db.getAgent(gm.id).session_input_tokens === 400000);
  const gmSid = hub.db.getAgent(gm.id).session_id;
  assert.ok(gmSid);

  // 4. Typing "/compact 保留关键目标" into /send intercepts and triggers native compact
  const rSlash = await fetch(`${base}/api/agents/${gm.id}/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: '/compact 保留关键目标' }),
  });
  assert.equal(rSlash.status, 202);
  const slashRun = await rSlash.json();
  assert.equal(slashRun.source, 'compact');
  await until(() => hub.db.getRun(slashRun.id).status === 'completed');

  const compactCall = recorded.find(r => r.agentId === gm.id && r.compact);
  assert.ok(compactCall);
  assert.equal(compactCall.prompt, '/compact 保留关键目标');
  assert.equal(hub.db.getAgent(gm.id).session_id, gmSid);
  assert.equal(hub.db.getAgent(gm.id).session_input_tokens, 12000);
  assert.equal(hub.db.getAgent(gm.id).session_turns, 1);

  // 5. Manager compact via /compact endpoint must NOT trigger an auto-callback to GM
  await fetch(`${base}/api/agents/${mgr.id}/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: '建立主管会话' }),
  });
  await until(() => hub.db.getAgent(mgr.id).session_id && hub.db.listRuns(gm.id).some(r => r.source === 'callback'));
  await until(() => hub.db.getAgent(gm.id).status === 'idle');
  const gmRunsBefore = hub.db.listRuns(gm.id).length;

  const rMgrCompact = await fetch(`${base}/api/agents/${mgr.id}/compact`, { method: 'POST' });
  assert.equal(rMgrCompact.status, 202);
  const mgrCompactRun = await rMgrCompact.json();
  await until(() => hub.db.getRun(mgrCompactRun.id).status === 'completed');
  await new Promise(r => setTimeout(r, 50));
  assert.equal(hub.db.listRuns(gm.id).length, gmRunsBefore);
});
