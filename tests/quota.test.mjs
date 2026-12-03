import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  createQuotaService, extractLatestClaudeRateLimitFromLog, formatWindowLabel,
  normalizeAgyUsageMonitorQuota, normalizeClaudeRateLimit, normalizeCodexRateLimits,
  probeAgyQuota, probeClaudeQuota,
} from '../src/quota.mjs';
import { testHub } from './fixtures/hub.mjs';
import { client, turn } from './fixtures/mcp.mjs';

test('normalizeCodexRateLimits parses primary, secondary, extra buckets, credits and reset credits', () => {
  assert.equal(formatWindowLabel(10080), '7 天窗口');
  assert.equal(formatWindowLabel(300), '5 小时窗口');
  assert.equal(formatWindowLabel(45), '45 分钟窗口');

  const parsed = normalizeCodexRateLimits({
    ordinaryUsageAllowed: true,
    rateLimits: {
      limitId: 'codex',
      planType: 'pro',
      primary: { usedPercent: 18.4, windowDurationMins: 300, resetsAt: 1796472167 },
      secondary: { usedPercent: 42, windowDurationMins: 10080, resetsAt: 1796900000 },
      credits: { hasCredits: true, unlimited: false, balance: '48348.38' },
      spendControlReached: false,
      rateLimitReachedType: null,
    },
    rateLimitsByLimitId: {
      codex: { limitId: 'codex', primary: { usedPercent: 18, windowDurationMins: 300 } },
      codex_spark: { limitId: 'codex_spark', limitName: 'Spark', primary: { usedPercent: 60, windowDurationMins: 300 } },
    },
    rateLimitResetCredits: { availableCount: 2 },
  });

  assert.equal(parsed.ok, true);
  assert.equal(parsed.planType, 'pro');
  assert.equal(parsed.windows.length, 2);
  assert.deepEqual(parsed.windows.map(w => [w.label, w.usedPercent]), [['5 小时窗口', 18], ['7 天窗口', 42]]);
  assert.equal(parsed.extraBuckets.length, 1);
  assert.deepEqual([parsed.extraBuckets[0].name, parsed.extraBuckets[0].windows[0].usedPercent], ['Spark', 60]);
  assert.deepEqual(parsed.credits, { hasCredits: true, unlimited: false, balance: 48348.38 });
  assert.equal(parsed.resetCreditsAvailable, 2);
});

test('GET /api/quota caches live probe, supports refresh and aggregates usage by time range and rate-limit errors', async t => {
  let probes = 0;
  const quotaService = createQuotaService({
    cacheTtlMs: 60_000,
    readAgyQuota: async () => normalizeAgyUsageMonitorQuota({
      quotas: {
        pools: [
          { poolKey: 'Gemini', remaining5hPct: 85.7, remainingWeeklyPct: 95.7, reset5h: '2026-12-01T11:21:34Z', resetWeekly: '2026-12-08T06:21:34Z' },
          { poolKey: 'Claude & GPT', remaining5hPct: 100, remainingWeeklyPct: 80, reset5h: null, resetWeekly: '2026-12-03T04:18:47Z' },
        ],
      },
    }),
    readCodexRateLimits: async () => {
      probes++;
      return normalizeCodexRateLimits({
        ordinaryUsageAllowed: true,
        rateLimits: {
          limitId: 'codex',
          planType: 'pro',
          primary: { usedPercent: probes * 5, windowDurationMins: 10080, resetsAt: 1796472167 },
        },
      });
    },
  });

  const hub = await testHub(t, { quotaService, enableCron: false });
  const [gm] = hub.db.listAgents();
  const codexWorker = hub.db.createAgent({
    name: '前端员工', role: 'worker', engine: 'codex', cwd: hub.cwd, parent_agent_id: gm.id,
  });

  // Seed one today run on GM, one 10-day-old run on codexWorker, and one recent rate-limit failure on GM.
  const todayRun = hub.db.createRun({ agent_id: gm.id, prompt: '今日任务', status: 'completed' });
  hub.db.updateRun(todayRun.id, { input_tokens: 1000, output_tokens: 200, total_tokens: 1200 });
  const oldRun = hub.db.createRun({ agent_id: codexWorker.id, prompt: '历史任务', status: 'completed' });
  hub.db.updateRun(oldRun.id, { input_tokens: 5000, output_tokens: 500, total_tokens: 5500 });
  const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString();
  hub.db.sqlite.prepare('UPDATE runs SET created_at = ? WHERE id = ?').run(tenDaysAgo, oldRun.id);

  const rlFail = hub.db.createRun({ agent_id: gm.id, prompt: '触发限流', status: 'failed' });
  hub.db.updateRun(rlFail.id, { error_message: 'HTTP 429 rate limit exceeded', finished_at: new Date().toISOString() });

  const bad = await fetch(hub.url + '/api/quota?range=month');
  assert.equal(bad.status, 400);

  const today = await fetch(hub.url + '/api/quota?range=today').then(r => r.json());
  assert.equal(probes, 1);
  assert.equal(today.engines.find(e => e.engine === 'codex').windows[0].usedPercent, 5);
  assert.equal(today.usage.totals.total_tokens, 1200);
  assert.equal(today.usage.byEngine.length, 1);
  assert.equal(today.usage.recentRateLimitErrors.length, 1);
  assert.equal(today.usage.recentRateLimitErrors[0].engine, 'agy');

  // Cached probe on second request without refresh=1; all range includes the 10-day-old run.
  const all = await fetch(hub.url + '/api/quota?range=all').then(r => r.json());
  assert.equal(probes, 1);
  assert.equal(all.usage.totals.total_tokens, 6700);
  assert.equal(all.usage.byEngine.length, 2);

  // refresh=1 bypasses cache.
  const refreshed = await fetch(hub.url + '/api/quota?range=all&refresh=1').then(r => r.json());
  assert.equal(probes, 2);
  assert.equal(refreshed.engines.find(e => e.engine === 'codex').windows[0].usedPercent, 10);
});

test('transient quota probe failure is not cached and historical usage keeps engine_used after engine switch', async t => {
  let attempts = 0;
  const quotaService = createQuotaService({
    cacheTtlMs: 60_000,
    readAgyQuota: async () => normalizeAgyUsageMonitorQuota({
      quotas: {
        pools: [
          { poolKey: 'Gemini', remaining5hPct: 85.7, remainingWeeklyPct: 95.7, reset5h: '2026-12-01T11:21:34Z', resetWeekly: '2026-12-08T06:21:34Z' },
          { poolKey: 'Claude & GPT', remaining5hPct: 100, remainingWeeklyPct: 80, reset5h: null, resetWeekly: '2026-12-03T04:18:47Z' },
        ],
      },
    }),
    readCodexRateLimits: async () => {
      attempts++;
      if (attempts === 1) return { engine: 'codex', supported: true, ok: false, windows: [], extraBuckets: [], error: 'timeout' };
      return normalizeCodexRateLimits({
        ordinaryUsageAllowed: true,
        rateLimits: { limitId: 'codex', planType: 'pro', primary: { usedPercent: 7, windowDurationMins: 10080 } },
      });
    },
  });

  const hub = await testHub(t, { quotaService, enableCron: false });
  const [gm] = hub.db.listAgents();
  const worker = hub.db.createAgent({ name: '研发', role: 'worker', engine: 'codex', cwd: hub.cwd, parent_agent_id: gm.id });

  // First probe fails; second immediately recovers without waiting for TTL.
  const first = await fetch(hub.url + '/api/quota?range=all').then(r => r.json());
  assert.equal(first.engines[0].ok, false);
  const second = await fetch(hub.url + '/api/quota?range=all').then(r => r.json());
  assert.equal(second.engines[0].ok, true);
  assert.equal(attempts, 2);

  // Run completed under codex stays attributed to codex even after switching worker engine to agy.
  const run = hub.db.createRun({ agent_id: worker.id, prompt: '旧引擎任务', status: 'completed' });
  hub.db.updateRun(run.id, { engine_used: 'codex', input_tokens: 800, output_tokens: 200, total_tokens: 1000 });
  hub.db.updateAgent(worker.id, { engine: 'agy' });
  const usage = (await fetch(hub.url + '/api/quota?range=all').then(r => r.json())).usage;
  assert.equal(usage.byEngine.find(e => e.engine === 'codex')?.total_tokens, 1000);
  assert.equal(usage.byEngine.find(e => e.engine === 'agy'), undefined);

  // Runs limit pagination & retry idempotency & stale runId stop guard.
  const r2 = hub.db.createRun({ agent_id: worker.id, prompt: '任务2', status: 'failed' });
  const r3 = hub.db.createRun({ agent_id: worker.id, prompt: '任务3', status: 'completed' });
  const limited = await fetch(hub.url + `/api/agents/${worker.id}/runs?limit=2`).then(r => r.json());
  assert.deepEqual(limited.map(r => r.id), [r2.id, r3.id]);

  const activeRun = hub.scheduler.sendTask(worker.id, '运行中').run;
  const staleStop = await fetch(hub.url + `/api/agents/${worker.id}/stop`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ runId: 'old-run-id' }),
  });
  assert.equal(staleStop.status, 409);
  assert.equal((await staleStop.json()).error, 'TURN_CHANGED');
  assert.equal(hub.db.getRun(activeRun.id).status, 'running');
  hub.finish(worker.id);
});

test('normalizeAgyUsageMonitorQuota and probeAgyQuota parse pools and degrade gracefully when missing', async t => {
  const parsed = normalizeAgyUsageMonitorQuota({
    quotas: {
      pools: [
        { poolKey: 'Gemini', remaining5hPct: 85.7, remainingWeeklyPct: 95.7, reset5h: '2026-12-01T11:21:34Z', resetWeekly: '2026-12-08T06:21:34Z' },
        { poolKey: 'Claude & GPT', remaining5hPct: 100, remainingWeeklyPct: 75, reset5h: null, resetWeekly: '2026-12-03T04:18:47Z' },
      ],
    },
  });
  assert.equal(parsed.engine, 'agy');
  assert.equal(parsed.supported, true);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.ordinaryUsageAllowed, true);
  assert.deepEqual(parsed.windows.map(w => [w.label, w.usedPercent]), [['Gemini · 5 小时窗口', 14], ['Gemini · 7 天窗口', 4]]);
  assert.equal(parsed.extraBuckets.length, 1);
  assert.deepEqual(parsed.extraBuckets[0].windows.map(w => [w.label, w.usedPercent]), [['5 小时窗口', 0], ['7 天窗口', 25]]);

  const exhausted = normalizeAgyUsageMonitorQuota({
    quotas: { pools: [{ poolKey: 'Gemini', remaining5hPct: 0, remainingWeeklyPct: 50 }] },
  });
  assert.equal(exhausted.ordinaryUsageAllowed, false);
  assert.equal(exhausted.rateLimitReachedType, 'quota_exhausted');

  const dir = mkdtempSync(join(tmpdir(), 'hub-agy-quota-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const missing = await probeAgyQuota({ scriptPath: join(dir, 'nope.mjs') });
  assert.equal(missing.supported, false);

  const mockScript = join(dir, 'mock-statusline.mjs');
  writeFileSync(mockScript, `console.log(JSON.stringify({ quotas: { pools: [{ poolKey: 'Gemini', remaining5hPct: 60, remainingWeeklyPct: 90 }] } }));`);
  const live = await probeAgyQuota({ scriptPath: mockScript });
  assert.equal(live.ok, true);
  assert.deepEqual(live.windows.map(w => w.usedPercent), [40, 10]);
});

test('MCP get_quota_status lets GM inspect remaining quotas across engines and blocks non-GM callers', async t => {
  let probes = 0;
  const quotaService = createQuotaService({
    cacheTtlMs: 60_000,
    readAgyQuota: async () => normalizeAgyUsageMonitorQuota({
      quotas: {
        pools: [
          { poolKey: 'Gemini', remaining5hPct: 92, remainingWeeklyPct: 79 },
          { poolKey: 'Claude & GPT', remaining5hPct: 100, remainingWeeklyPct: 95 },
        ],
      },
    }),
    readCodexRateLimits: async () => {
      probes++;
      return normalizeCodexRateLimits({
        ordinaryUsageAllowed: true,
        rateLimits: {
          limitId: 'codex',
          planType: 'pro',
          primary: { usedPercent: 16, windowDurationMins: 10080, resetsAt: 1796472167 },
          credits: { hasCredits: true, unlimited: false, balance: '48348.39' },
        },
      });
    },
  });

  const hub = await testHub(t, { quotaService, enableCron: false });
  const [gm] = hub.db.listAgents();
  const manager = hub.db.createAgent({
    name: '研发主管', role: 'manager', engine: 'codex', cwd: hub.cwd, parent_agent_id: gm.id,
  });

  const gmTurn = await turn(hub, gm);
  const mgrTurn = await turn(hub, manager);
  const gmMcp = client(t, gmTurn.context);
  const mgrMcp = client(t, mgrTurn.context);

  const denied = await mgrMcp.tool('get_quota_status', {});
  assert.equal(denied.isError, true);
  assert.equal(denied.value.status, 403);

  const res = await gmMcp.tool('get_quota_status', { range: 'today' });
  assert.equal(res.isError, false);
  const codex = res.value.engines.find(e => e.engine === 'codex');
  const agy = res.value.engines.find(e => e.engine === 'agy');
  assert.equal(codex.windows[0].usedPercent, 16);
  assert.equal(codex.windows[0].remainingPercent, 84);
  assert.equal(codex.credits.balance, 48348.39);
  assert.equal(agy.windows[0].remainingPercent, 92);
  assert.equal(agy.extraBuckets[0].windows[1].remainingPercent, 95);
  assert.equal(res.value.usage.byAgent, undefined);

  const detailed = await gmMcp.tool('get_quota_status', { range: 'all', refresh: true, includeAgents: true });
  assert.equal(detailed.isError, false);
  assert.equal(probes, 2);
  assert.ok(Array.isArray(detailed.value.usage.byAgent));
});

test('normalizeClaudeRateLimit and probeClaudeQuota track 5h/7d windows, handle resets, and fall back to logs', t => {
  const nowSec = Math.floor(Date.now() / 1000);
  const active = normalizeClaudeRateLimit({
    status: 'allowed_warning',
    rateLimitType: 'five_hour',
    unifiedWindows: {
      five_hour: { utilization: 0.88, resetsAt: nowSec + 3600, status: 'allowed_warning' },
      seven_day: { utilization: 0.15, resetsAt: nowSec + 86400 * 3, status: 'allowed' },
    },
  }, { planType: 'pro', nowMs: nowSec * 1000 });
  assert.equal(active.ok, true);
  assert.equal(active.planType, 'pro');
  assert.equal(active.ordinaryUsageAllowed, true);
  assert.deepEqual(active.windows.map(w => [w.label, w.usedPercent]), [['5 小时窗口', 88], ['7 天窗口', 15]]);

  // Once five_hour resetsAt passes, it resets to 0% and clears rejected state while keeping active 7d window.
  const reset = normalizeClaudeRateLimit({
    status: 'rejected',
    rateLimitType: 'five_hour',
    unifiedWindows: {
      five_hour: { utilization: 1.01, resetsAt: nowSec - 60, status: 'rejected' },
      seven_day: { utilization: 0.15, resetsAt: nowSec + 86400 * 3, status: 'allowed' },
    },
  }, { planType: 'pro', nowMs: nowSec * 1000 });
  assert.equal(reset.ordinaryUsageAllowed, true);
  assert.equal(reset.rateLimitReachedType, null);
  assert.deepEqual(reset.windows.map(w => [w.label, w.usedPercent, w.resetsAt === null]), [
    ['5 小时窗口', 0, true],
    ['7 天窗口', 15, false],
  ]);

  const dir = mkdtempSync(join(tmpdir(), 'hub-claude-quota-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const logPath = join(dir, 'run.jsonl');
  const credsPath = join(dir, 'creds.json');
  writeFileSync(credsPath, JSON.stringify({ claudeAiOauth: { subscriptionType: 'pro', accessToken: 'secret-never-read' } }));
  writeFileSync(logPath, [
    JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { unifiedWindows: { five_hour: { utilization: 0.4, resetsAt: nowSec + 1800, status: 'allowed' } } } }),
    JSON.stringify({ type: 'rate_limit_event', written_at: '2026-12-03T01:00:00Z', rate_limit_info: { unifiedWindows: { five_hour: { utilization: 0.65, resetsAt: nowSec + 1800, status: 'allowed' }, seven_day: { utilization: 0.2, resetsAt: nowSec + 86400, status: 'allowed' } } } }),
  ].join('\n'));
  const extracted = extractLatestClaudeRateLimitFromLog(logPath);
  assert.equal(extracted.info.unifiedWindows.five_hour.utilization, 0.65);

  const probed = probeClaudeQuota({
    credentialsPath: credsPath,
    findLatestClaudeLog: () => logPath,
    nowMs: nowSec * 1000,
  });
  assert.equal(probed.ok, true);
  assert.equal(probed.planType, 'pro');
  assert.deepEqual(probed.windows.map(w => w.usedPercent), [65, 20]);
});
