import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { killProcessTree, readNdjson, spawnPiped } from './adapters/process-utils.mjs';

const execFileAsync = promisify(execFile);
const defaultTimeoutMs = 8000;
const defaultCacheTtlMs = 60 * 1000;
export const defaultUsageMonitorScript = () =>
  process.env.ORGDECK_USAGE_MONITOR_SCRIPT ||
  join(homedir(), '.gemini', 'config', 'plugins', 'usage-monitor', 'sidecars', 'panel', 'cli-statusline.mjs');

export function formatWindowLabel(minutes) {
  if (!Number.isFinite(minutes) || minutes <= 0) return '周期额度';
  if (minutes % 1440 === 0) return (minutes / 1440) + ' 天窗口';
  if (minutes % 60 === 0) return (minutes / 60) + ' 小时窗口';
  return minutes + ' 分钟窗口';
}

function normalizeWindow(key, bucket) {
  if (!bucket || typeof bucket !== 'object') return null;
  const usedPercent = Number.isFinite(bucket.usedPercent) ? Math.max(0, Math.min(100, Math.round(bucket.usedPercent))) : null;
  const windowDurationMins = Number.isFinite(bucket.windowDurationMins) ? bucket.windowDurationMins : null;
  const resetsAt = Number.isFinite(bucket.resetsAt) && bucket.resetsAt > 0
    ? new Date(bucket.resetsAt * 1000).toISOString()
    : null;
  return { key, label: formatWindowLabel(windowDurationMins), usedPercent, windowDurationMins, resetsAt };
}

export function normalizeCodexRateLimits(raw) {
  const main = raw?.rateLimits ?? null;
  const windows = [
    normalizeWindow('primary', main?.primary),
    normalizeWindow('secondary', main?.secondary),
  ].filter(Boolean);

  const extraBuckets = [];
  if (raw?.rateLimitsByLimitId && typeof raw.rateLimitsByLimitId === 'object') {
    for (const [id, item] of Object.entries(raw.rateLimitsByLimitId)) {
      if (id === (main?.limitId ?? 'codex') || !item || typeof item !== 'object') continue;
      const itemWindows = [
        normalizeWindow('primary', item.primary),
        normalizeWindow('secondary', item.secondary),
      ].filter(Boolean);
      if (itemWindows.length) {
        extraBuckets.push({ id, name: item.limitName || id, windows: itemWindows });
      }
    }
  }

  const rawCredits = main?.credits;
  const balanceNum = rawCredits?.balance != null ? Number(rawCredits.balance) : null;
  const credits = rawCredits ? {
    hasCredits: Boolean(rawCredits.hasCredits),
    unlimited: Boolean(rawCredits.unlimited),
    balance: Number.isFinite(balanceNum) ? balanceNum : null,
  } : null;

  return {
    engine: 'codex',
    supported: true,
    ok: true,
    planType: main?.planType ?? null,
    ordinaryUsageAllowed: raw?.ordinaryUsageAllowed ?? true,
    spendControlReached: Boolean(main?.spendControlReached),
    rateLimitReachedType: main?.rateLimitReachedType ?? null,
    windows,
    extraBuckets,
    credits,
    resetCreditsAvailable: Number.isFinite(raw?.rateLimitResetCredits?.availableCount)
      ? raw.rateLimitResetCredits.availableCount : 0,
    error: null,
  };
}

export async function probeCodexRateLimits({ command = 'codex', env = process.env, timeoutMs = defaultTimeoutMs } = {}) {
  const child = spawnPiped(command, ['app-server', '--stdio'], { env });
  let stderr = '';
  let timer;
  let stopping;
  const cleanup = () => {
    clearTimeout(timer);
    if (!stopping && child.pid) {
      stopping = killProcessTree(child.pid).catch(() => child.kill());
    }
    return stopping;
  };

  try {
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-800); });
    const waitResult = new Promise((resolve, reject) => {
      child.once('error', reject);
      timer = setTimeout(() => {
        void cleanup();
        reject(new Error('查询 Codex 配额超时'));
      }, timeoutMs);

      (async () => {
        try {
          for await (const { value } of readNdjson(child.stdout)) {
            if (!value || value.id !== 2) continue;
            if (value.error) reject(new Error(value.error.message || 'Codex 返回配额查询错误'));
            else resolve(value.result);
            return;
          }
          reject(new Error(stderr.trim() || 'Codex app-server 未返回配额数据'));
        } catch (error) {
          reject(error);
        }
      })();

      const messages = [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'orgdeck', version: '1.0.0' }, capabilities: { experimentalApi: true } } },
        { jsonrpc: '2.0', method: 'initialized' },
        { jsonrpc: '2.0', id: 2, method: 'account/rateLimits/read', params: {} },
      ];
      for (const msg of messages) child.stdin.write(JSON.stringify(msg) + '\n');
    });

    const result = await waitResult;
    return normalizeCodexRateLimits(result);
  } catch (error) {
    return {
      engine: 'codex',
      supported: true,
      ok: false,
      planType: null,
      ordinaryUsageAllowed: null,
      spendControlReached: false,
      rateLimitReachedType: null,
      windows: [],
      extraBuckets: [],
      credits: null,
      resetCreditsAvailable: 0,
      error: error.message,
    };
  } finally {
    try { child.stdin.end(); } catch { /* ignore */ }
    await cleanup();
  }
}

const unsupportedEngines = [
  { engine: 'claude', supported: false, note: '官方无头 CLI 暂未开放云端剩余配额接口，下方按本地消耗统计' },
  { engine: 'opencode', supported: false, note: '按外部 API 计费，无固定订阅窗口，下方按本地消耗统计' },
];

function agyWindowFromRemaining(key, label, remainingPct, resetsAt, windowDurationMins) {
  if (!Number.isFinite(remainingPct)) return null;
  const clampedRem = Math.max(0, Math.min(100, remainingPct));
  const usedPercent = Math.max(0, Math.min(100, Math.round(100 - clampedRem)));
  const parsedReset = typeof resetsAt === 'string' && !Number.isNaN(Date.parse(resetsAt))
    ? new Date(resetsAt).toISOString()
    : null;
  return { key, label, usedPercent, windowDurationMins, resetsAt: parsedReset };
}

export function normalizeAgyUsageMonitorQuota(raw) {
  const pools = Array.isArray(raw?.quotas?.pools) ? raw.quotas.pools.filter(p => p && typeof p === 'object') : [];
  if (!pools.length) {
    return {
      engine: 'agy',
      supported: true,
      ok: false,
      planType: null,
      ordinaryUsageAllowed: null,
      spendControlReached: false,
      rateLimitReachedType: null,
      windows: [],
      extraBuckets: [],
      credits: null,
      resetCreditsAvailable: 0,
      error: 'usage-monitor 未返回实时配额池数据（请确认 Antigravity 已登录运行）',
    };
  }
  const primaryIdx = pools.findIndex(p => /^gemini$/i.test(String(p.poolKey ?? '').trim()));
  const mainPool = pools[primaryIdx >= 0 ? primaryIdx : 0];
  const mainPrefix = mainPool.poolKey ? `${mainPool.poolKey} · ` : '';
  const toWindows = (pool, prefix = '') => [
    agyWindowFromRemaining('primary', `${prefix}5 小时窗口`, pool.remaining5hPct, pool.reset5h, 300),
    agyWindowFromRemaining('secondary', `${prefix}7 天窗口`, pool.remainingWeeklyPct, pool.resetWeekly, 10080),
  ].filter(Boolean);

  const windows = toWindows(mainPool, mainPrefix);
  const extraBuckets = [];
  for (const pool of pools) {
    if (pool === mainPool) continue;
    const itemWindows = toWindows(pool);
    if (itemWindows.length) {
      extraBuckets.push({ id: String(pool.poolKey || 'pool'), name: String(pool.poolKey || '附加池'), windows: itemWindows });
    }
  }
  const limited = windows.some(w => w.usedPercent >= 100);
  return {
    engine: 'agy',
    supported: true,
    ok: true,
    planType: null,
    ordinaryUsageAllowed: !limited,
    spendControlReached: false,
    rateLimitReachedType: limited ? 'quota_exhausted' : null,
    windows,
    extraBuckets,
    credits: null,
    resetCreditsAvailable: 0,
    error: null,
  };
}

export async function probeAgyQuota({
  scriptPath = defaultUsageMonitorScript(),
  execPath = process.execPath,
  env = process.env,
  timeoutMs = defaultTimeoutMs,
} = {}) {
  if (!scriptPath || !existsSync(scriptPath)) {
    return { engine: 'agy', supported: false, note: '未检测到 usage-monitor 插件，下方按本地消耗统计' };
  }
  try {
    const { stdout } = await execFileAsync(execPath, [scriptPath, '--json'], {
      timeout: timeoutMs, env, windowsHide: true, maxBuffer: 2 * 1024 * 1024,
    });
    const lines = String(stdout ?? '').trim().split(/\r?\n/).filter(Boolean);
    let parsed = null;
    for (let i = lines.length - 1; i >= 0; i--) {
      try { parsed = JSON.parse(lines[i]); break; } catch { /* ignore non-json diagnostic line */ }
    }
    if (!parsed || typeof parsed !== 'object') throw new Error('usage-monitor 未返回有效 JSON 快照');
    return normalizeAgyUsageMonitorQuota(parsed);
  } catch (error) {
    return {
      engine: 'agy',
      supported: true,
      ok: false,
      planType: null,
      ordinaryUsageAllowed: null,
      spendControlReached: false,
      rateLimitReachedType: null,
      windows: [],
      extraBuckets: [],
      credits: null,
      resetCreditsAvailable: 0,
      error: error.message || '查询 Agy 配额失败',
    };
  }
}

export function createQuotaService({
  readCodexRateLimits = probeCodexRateLimits,
  readAgyQuota = probeAgyQuota,
  cacheTtlMs = defaultCacheTtlMs,
} = {}) {
  function cachedProbe(engine, reader) {
    let cached = null;
    let expiresAt = 0;
    let pending = null;
    return async (refresh = false) => {
      if (!refresh && cached && Date.now() < expiresAt) return cached;
      pending ??= Promise.resolve().then(() => reader()).then(result => {
        const entry = { ...result, fetchedAt: new Date().toISOString() };
        if (entry.ok || entry.supported === false) {
          cached = entry;
          expiresAt = Date.now() + cacheTtlMs;
        }
        return entry;
      }).catch(error => ({
        engine, supported: true, ok: false, windows: [], extraBuckets: [],
        credits: null, resetCreditsAvailable: 0, error: error.message, fetchedAt: new Date().toISOString(),
      })).finally(() => { pending = null; });
      return pending;
    };
  }

  const getCodexQuota = cachedProbe('codex', readCodexRateLimits);
  const getAgyQuota = cachedProbe('agy', readAgyQuota);

  async function getEnginesQuota({ refresh = false } = {}) {
    const [codex, agy] = await Promise.all([getCodexQuota(refresh), getAgyQuota(refresh)]);
    return [codex, agy, ...unsupportedEngines];
  }

  return { getEnginesQuota };
}
