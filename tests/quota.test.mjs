import assert from 'node:assert/strict';
import test from 'node:test';
import { createQuotaService, formatWindowLabel, normalizeCodexRateLimits } from '../src/quota.mjs';
import { testHub } from './fixtures/hub.mjs';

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
