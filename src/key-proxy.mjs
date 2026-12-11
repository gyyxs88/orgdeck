import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { HubError } from './hub-error.mjs';

const defaultProviders = {
  'opencode-go': {
    upstreamBaseUrl: 'https://opencode.ai/inference/go/openai/v1', cooldownMs: 3600000, keys: [],
  },
};
const bodyLimit = 32 * 1024 * 1024;
const hopHeaders = [
  'connection', 'content-length', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade',
];
export const isKeyProxyProvider = name => typeof name === 'string' && /^[a-zA-Z0-9._-]+$/.test(name);
export const isKeyProxyKeyId = value => typeof value === 'string' && value.trim().length > 0 && value.trim().length <= 80 && !/[\0\r\n]/.test(value);
export const keyProxyProtocols = ['openai-compatible', 'anthropic', 'openai'];
const validModelId = /^[\w./:@+-]+$/;
const isObject = value => value && typeof value === 'object' && !Array.isArray(value);
const maskKey = apiKey => '****' + (apiKey.length > 4 ? apiKey.slice(-4) : '');
const newStats = () => ({ cooldownUntil: null, requests: 0, rateLimits: 0, lastUsedAt: null, lastError: null });
const remainingCooldown = (stats, now) => Math.max(0, (stats.cooldownUntil ?? now) - now);
const defaultUpstreamTimeoutMs = 180_000;
function parseTimeoutMs(value, fallback) {
  const ms = Number(value);
  return Number.isFinite(ms) && ms > 0 ? ms : fallback;
}

function invalid(field) {
  throw new HubError(400, 'INVALID_INPUT', '无效的代理配置字段：' + field);
}

function validateProviders(providers, previous = {}) {
  if (!isObject(providers)) invalid('providers');
  return Object.fromEntries(Object.entries(providers).map(([name, provider]) => {
    if (!isKeyProxyProvider(name) || !isObject(provider)) invalid('providers.' + name);
    const { upstreamBaseUrl, cooldownMs, keys, displayName, protocol, models } = provider;
    const url = typeof upstreamBaseUrl === 'string' && URL.parse(upstreamBaseUrl);
    if (!url || !/^https?:\/\//i.test(upstreamBaseUrl) || url.username || url.password) invalid('upstreamBaseUrl');
    if (!Number.isSafeInteger(cooldownMs) || cooldownMs <= 0) invalid('cooldownMs');
    if (!Array.isArray(keys)) invalid('keys');
    let cleanDisplayName;
    if (displayName !== undefined) {
      if (typeof displayName !== 'string' || /[\0\r\n]/.test(displayName) || displayName.trim().length > 80) {
        invalid('displayName');
      }
      cleanDisplayName = displayName.trim();
    }
    let cleanProtocol;
    if (protocol !== undefined) {
      if (typeof protocol !== 'string' || !keyProxyProtocols.includes(protocol)) invalid('protocol');
      cleanProtocol = protocol;
    }
    let cleanModels;
    if (models !== undefined) {
      if (!Array.isArray(models) || models.length > 200) invalid('models');
      const seenModels = new Set();
      cleanModels = models.map(item => {
        if (!isObject(item)) invalid('models');
        const id = typeof item.id === 'string' ? item.id.trim() : '';
        if (!id || !validModelId.test(id) || seenModels.has(id)) invalid('models.id');
        seenModels.add(id);
        let label;
        if (item.label !== undefined) {
          if (typeof item.label !== 'string' || /[\0\r\n]/.test(item.label) || item.label.trim().length > 120) {
            invalid('models.label');
          }
          label = item.label.trim();
        }
        return label && label !== id ? { id, label } : { id };
      });
    }
    const oldKeys = new Map(previous[name]?.keys?.map(key => [key.id, key.apiKey]));
    const ids = new Set();
    const normalizedKeys = keys.map(key => {
      if (!isObject(key)) invalid('keys');
      const { id, label, enabled } = key;
      let { apiKey } = key;
      if (typeof id !== 'string' || !id.trim() || ids.has(id)) invalid('keys.id');
      if (typeof label !== 'string') invalid('keys.label');
      if (typeof enabled !== 'boolean') invalid('keys.enabled');
      const oldKey = oldKeys.get(id);
      if (oldKey && (apiKey === undefined || apiKey === maskKey(oldKey))) apiKey = oldKey;
      if (typeof apiKey !== 'string' || !apiKey.trim() || /[\0\r\n]/.test(apiKey)) invalid('keys.apiKey');
      ids.add(id);
      return { id, label, apiKey, enabled };
    });
    const entry = { upstreamBaseUrl, cooldownMs, keys: normalizedKeys };
    if (cleanDisplayName) entry.displayName = cleanDisplayName;
    if (cleanProtocol) entry.protocol = cleanProtocol;
    if (cleanModels?.length) entry.models = cleanModels;
    return [name, entry];
  }));
}

function filteredHeaders(headers, extra = []) {
  const exclusions = new Set([...hopHeaders, ...extra,
    ...(headers.get('connection') ?? '').toLowerCase().split(',').map(value => value.trim()),
  ]);
  return Object.fromEntries([...headers].filter(([name]) => !exclusions.has(name)));
}

function upstreamUrl(base, path, query) {
  const url = new URL(base);
  if (path) url.pathname = url.pathname.replace(/\/+$/, '') + path;
  if (query) url.search += (url.search ? '&' : '?') + query.slice(1);
  url.hash = '';
  return url.href;
}

function cooldownUntil(retryAfter, now, fallback) {
  if (retryAfter && /^\d+(?:\.\d+)?$/.test(retryAfter)) {
    const delay = Math.ceil(Number(retryAfter) * 1000);
    if (Number.isSafeInteger(now + delay)) return now + delay;
  } else if (retryAfter && /^[a-z]{3}.*:/i.test(retryAfter)) {
    const time = Date.parse(retryAfter);
    if (Number.isFinite(time)) return Math.max(now, time);
  }
  return now + fallback;
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > bodyLimit) {
      req.resume();
      throw new HubError(413, 'TOO_LARGE', '请求超过 32 MiB');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

export class LocalKeyProxy {
  #providers;
  #stats = new Map();
  #tokens = new Map();
  #server;
  #starting;
  #closing;

  constructor({
    dataDir, fetchImpl = fetch, now = () => Date.now(),
    upstreamHeaderTimeoutMs = parseTimeoutMs(process.env.AGENT_HUB_KEY_PROXY_HEADER_TIMEOUT_MS, defaultUpstreamTimeoutMs),
    upstreamIdleTimeoutMs = parseTimeoutMs(process.env.AGENT_HUB_KEY_PROXY_IDLE_TIMEOUT_MS, defaultUpstreamTimeoutMs),
  }) {
    this.configPath = join(dataDir, 'key-proxy.json');
    this.fetch = fetchImpl;
    this.now = now;
    this.upstreamHeaderTimeoutMs = parseTimeoutMs(upstreamHeaderTimeoutMs, defaultUpstreamTimeoutMs);
    this.upstreamIdleTimeoutMs = parseTimeoutMs(upstreamIdleTimeoutMs, defaultUpstreamTimeoutMs);
    try {
      this.#setProviders(validateProviders(JSON.parse(readFileSync(this.configPath, 'utf8')).providers));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      this.#setProviders(structuredClone(defaultProviders));
    }
  }

  #setProviders(providers) {
    this.#stats = new Map(Object.entries(providers).map(([name, { keys }]) => {
      const previous = new Map(this.#providers?.[name]?.keys?.map(key => [key.id, key.apiKey]));
      return [name, new Map(keys.map(({ id, apiKey }) =>
        [id, previous.get(id) === apiKey ? this.#stats.get(name).get(id) : newStats()]))];
    }));
    this.#providers = providers;
  }

  getConfig() {
    return { providers: structuredClone(this.#providers) };
  }

  saveProviders(providers) {
    providers = validateProviders(providers, this.#providers);
    mkdirSync(dirname(this.configPath), { recursive: true });
    const tmp = this.configPath + '.' + randomBytes(8).toString('hex') + '.tmp';
    try {
      writeFileSync(tmp, JSON.stringify({ providers }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
      renameSync(tmp, this.configPath);
    } finally {
      rmSync(tmp, { force: true });
    }
    this.#setProviders(providers);
  }

  manageKeys({ provider, action, keyId, keyIds, enabled, enable = true } = {}) {
    if (!isKeyProxyProvider(provider) || !Object.hasOwn(this.#providers, provider)) {
      throw new HubError(404, 'NOT_FOUND', '未找到密钥代理服务商：' + String(provider ?? ''));
    }
    const allowedActions = ['prioritize', 'reorder', 'set_enabled', 'clear_cooldown'];
    if (!allowedActions.includes(action)) invalid('action');

    const current = this.#providers[provider];
    const findKeyIndex = id => {
      if (typeof id !== 'string' || !id.trim()) invalid('keyId');
      const idx = current.keys.findIndex(k => k.id === id.trim());
      if (idx < 0) throw new HubError(404, 'NOT_FOUND', `服务商 ${provider} 下未找到密钥：${id}`);
      return idx;
    };

    if (action === 'clear_cooldown') {
      const statsMap = this.#stats.get(provider);
      if (keyId !== undefined && keyId !== null) {
        const idx = findKeyIndex(keyId);
        const st = statsMap?.get(current.keys[idx].id);
        if (st) st.cooldownUntil = null;
      } else {
        for (const st of statsMap?.values() ?? []) st.cooldownUntil = null;
      }
      const status = this.getStatus().providers[provider];
      return { ok: true, provider, action, status };
    }

    const nextProviders = structuredClone(this.#providers);
    const targetProvider = nextProviders[provider];
    if (action === 'prioritize') {
      if (enable !== undefined && typeof enable !== 'boolean') invalid('enable');
      const idx = findKeyIndex(keyId);
      const [picked] = targetProvider.keys.splice(idx, 1);
      if (enable !== false) picked.enabled = true;
      targetProvider.keys.unshift(picked);
    } else if (action === 'reorder') {
      if (!Array.isArray(keyIds) || keyIds.length !== targetProvider.keys.length) invalid('keyIds');
      const byId = new Map(targetProvider.keys.map(k => [k.id, k]));
      const seen = new Set();
      const reordered = [];
      for (const rawId of keyIds) {
        if (typeof rawId !== 'string' || !byId.has(rawId) || seen.has(rawId)) invalid('keyIds');
        seen.add(rawId);
        reordered.push(byId.get(rawId));
      }
      targetProvider.keys = reordered;
    } else if (action === 'set_enabled') {
      if (typeof enabled !== 'boolean') invalid('enabled');
      const idx = findKeyIndex(keyId);
      targetProvider.keys[idx].enabled = enabled;
    }

    this.saveProviders(nextProviders);
    const status = this.getStatus().providers[provider];
    const hasEnabled = status.keys.some(k => k.enabled);
    return {
      ok: true,
      provider,
      action,
      status,
      ...(!hasEnabled ? { warning: `服务商 ${provider} 当前已无启用的密钥，请及时启用至少一把密钥` } : {}),
    };
  }

  get port() {
    return this.#server?.address()?.port ?? null;
  }

  async ensureStarted() {
    if (this.#closing) await this.#closing;
    if (this.#starting) return this.#starting;
    if (this.port) return this.port;
    const server = this.#server = createServer((req, res) => {
      this.#forward(req, res).catch(error => {
        if (res.destroyed) return;
        if (res.headersSent) return res.destroy();
        const failure = error instanceof HubError ? error : new HubError(502, 'UPSTREAM_ERROR', '代理上游请求失败');
        res.writeHead(failure.status, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: failure.code, message: failure.message }));
      });
    });
    this.#starting = new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolve(this.port);
      });
    }).finally(() => { this.#starting = null; });
    return this.#starting;
  }

  async close() {
    if (this.#closing) return this.#closing;
    this.#tokens.clear();
    this.#closing = (async () => {
      await this.#starting?.catch(() => {});
      const server = this.#server;
      this.#server = null;
      if (!server?.listening) return;
      await new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
    })().finally(() => { this.#closing = null; });
    return this.#closing;
  }

  getStatus() {
    const now = this.now();
    const providers = Object.fromEntries(Object.entries(this.#providers).map(([name, provider]) => [
      name, {
        ...provider,
        displayName: provider.displayName ?? '',
        protocol: provider.protocol ?? 'openai-compatible',
        models: structuredClone(provider.models ?? []),
        keys: provider.keys.map(({ id, label, apiKey, enabled }) => {
          const stats = this.#stats.get(name).get(id);
          const cooldownRemainingMs = remainingCooldown(stats, now);
          const status = !enabled ? 'disabled' : cooldownRemainingMs ? 'cooldown' : 'active';
          return { id, label, maskedKey: maskKey(apiKey), enabled, status, ...stats, cooldownRemainingMs };
        }),
      },
    ]));
    return { running: this.port !== null, port: this.port, activeTunnels: this.#tokens.size, providers };
  }

  hasProvider(provider) {
    return Boolean(isKeyProxyProvider(provider) && Object.hasOwn(this.#providers, provider));
  }

  getProviderConfig(provider) {
    if (!this.hasProvider(provider)) return null;
    const cfg = this.#providers[provider];
    return {
      name: provider,
      displayName: cfg.displayName ?? '',
      protocol: cfg.protocol ?? 'openai-compatible',
      upstreamBaseUrl: cfg.upstreamBaseUrl,
      models: structuredClone(cfg.models ?? []),
      hasUsableKeys: this.hasUsableKeys(provider),
    };
  }

  getCustomModels() {
    const result = [];
    for (const [name, cfg] of Object.entries(this.#providers)) {
      if (!cfg.models?.length) continue;
      const prefix = cfg.displayName || name;
      for (const model of cfg.models) {
        result.push({
          id: `${name}/${model.id}`,
          label: `[${prefix}] ${model.label || model.id}`,
          provider: name,
          modelId: model.id,
        });
      }
    }
    return result;
  }

  async fetchUpstreamModels({ provider, upstreamBaseUrl, protocol = 'openai-compatible', apiKey } = {}) {
    const urlObj = typeof upstreamBaseUrl === 'string' && URL.parse(upstreamBaseUrl);
    if (!urlObj || !/^https?:\/\//i.test(upstreamBaseUrl) || urlObj.username || urlObj.password) {
      invalid('upstreamBaseUrl');
    }
    if (typeof protocol !== 'string' || !keyProxyProtocols.includes(protocol)) invalid('protocol');
    let resolvedKey = typeof apiKey === 'string' ? apiKey.trim() : '';
    if (!resolvedKey || /^\*{4}/.test(resolvedKey)) {
      const saved = this.hasProvider(provider) ? this.#providers[provider].keys : [];
      resolvedKey = saved.find(k => k.enabled && k.apiKey)?.apiKey
        ?? saved.find(k => k.apiKey)?.apiKey
        ?? '';
    }
    if (!resolvedKey || /[\0\r\n]/.test(resolvedKey)) {
      throw new HubError(400, 'INVALID_INPUT', '请先填写或保存至少一个可用 API Key 再拉取模型');
    }
    const targetUrl = upstreamUrl(upstreamBaseUrl, '/models', '');
    const headers = { accept: 'application/json' };
    if (protocol === 'anthropic') {
      headers['x-api-key'] = resolvedKey;
      headers['anthropic-version'] = '2023-06-01';
    } else {
      headers.authorization = 'Bearer ' + resolvedKey;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    let response;
    try {
      response = await this.fetch(targetUrl, { method: 'GET', headers, redirect: 'follow', signal: controller.signal });
    } catch (error) {
      if (error?.name === 'AbortError') {
        throw new HubError(504, 'UPSTREAM_TIMEOUT', '拉取模型列表超时（15 秒），请检查网络或代理设置');
      }
      throw new HubError(502, 'UPSTREAM_ERROR', '无法连接上游地址：' + (error?.message || '网络错误'));
    } finally {
      clearTimeout(timer);
    }
    if (!response.ok) {
      let detail = '';
      try {
        const text = (await response.text()).trim();
        detail = text ? '：' + text.slice(0, 180) : '';
      } catch { /* ignore */ }
      throw new HubError(502, 'UPSTREAM_ERROR', `上游返回 HTTP ${response.status}${detail}`);
    }
    let payload;
    try {
      payload = await response.json();
    } catch {
      throw new HubError(502, 'UPSTREAM_ERROR', '上游 /models 返回了非 JSON 内容，请确认 Base URL 是否正确');
    }
    const rawList = Array.isArray(payload) ? payload
      : Array.isArray(payload?.data) ? payload.data
      : Array.isArray(payload?.models) ? payload.models
      : [];
    const seen = new Set();
    const models = [];
    for (const item of rawList) {
      const id = typeof item === 'string' ? item.trim() : String(item?.id ?? item?.name ?? '').trim();
      if (!id || !validModelId.test(id) || seen.has(id)) continue;
      seen.add(id);
      const labelRaw = typeof item === 'object' ? (item?.display_name ?? item?.name) : '';
      const label = typeof labelRaw === 'string' ? labelRaw.trim() : '';
      models.push(label && label !== id ? { id, label } : { id });
    }
    models.sort((a, b) => a.id.localeCompare(b.id));
    return { ok: true, count: models.length, models };
  }

  hasUsableKeys(provider = 'opencode-go') {
    return Boolean(isKeyProxyProvider(provider) && Object.hasOwn(this.#providers, provider) &&
      this.#providers[provider].keys.some(key => key.enabled && key.apiKey));
  }

  issueToken({ agentId, runId, provider = 'opencode-go', preferredKeyId = null }) {
    if (!this.hasUsableKeys(provider)) {
      throw new HubError(400, 'KEY_PROXY_NOT_CONFIGURED', '代理服务商未配置可用密钥');
    }
    const port = this.port;
    if (!port || this.#closing) throw new HubError(503, 'KEY_PROXY_NOT_RUNNING', '本机密钥代理尚未启动');
    const cleanPreferredKeyId = isKeyProxyKeyId(preferredKeyId) ? preferredKeyId.trim() : null;
    const bytes = randomBytes(32);
    const token = bytes.toString('hex');
    this.#tokens.set(token, { bytes, agentId, runId, provider, preferredKeyId: cleanPreferredKeyId });
    return { token, provider, port, preferredKeyId: cleanPreferredKeyId, revoke: () => { this.#tokens.delete(token); } };
  }

  async #forward(req, res) {
    const route = req.url.match(/^\/proxy\/([a-zA-Z0-9._-]+)(\/[^?]*)?(\?.*)?$/);
    if (!route) throw new HubError(404, 'NOT_FOUND', '代理路径不存在');
    const [, name, path, query] = route;
    const bearer = req.headers.authorization?.match(/^Bearer ([0-9a-f]{64})$/i)?.[1];
    const xApiKey = typeof req.headers['x-api-key'] === 'string'
      ? req.headers['x-api-key'].trim().match(/^([0-9a-f]{64})$/i)?.[1]
      : null;
    const incomingToken = bearer || xApiKey;
    let matchedEntry = null;
    if (incomingToken) {
      const bytes = Buffer.from(incomingToken, 'hex');
      for (const entry of this.#tokens.values()) {
        if (timingSafeEqual(entry.bytes, bytes) && entry.provider === name) matchedEntry = entry;
      }
    }
    if (!matchedEntry) throw new HubError(401, 'UNAUTHORIZED', '代理凭证无效');
    const body = await readBody(req);
    if (res.destroyed) return;
    const provider = Object.hasOwn(this.#providers, name) && this.#providers[name];
    const now = this.now();
    const preferredKeyId = matchedEntry.preferredKeyId ?? null;
    const candidates = (provider?.keys ?? []).filter(key => key.enabled && key.apiKey)
      .map((key, idx) => ({ key, idx, stats: this.#stats.get(name).get(key.id) }))
      .sort((a, b) => {
        const cdDiff = remainingCooldown(a.stats, now) - remainingCooldown(b.stats, now);
        if (cdDiff !== 0) return cdDiff;
        if (preferredKeyId) {
          const aPref = a.key.id === preferredKeyId ? 0 : 1;
          const bPref = b.key.id === preferredKeyId ? 0 : 1;
          if (aPref !== bPref) return aPref - bPref;
        }
        return a.idx - b.idx;
      });
    if (!candidates.length) throw new HubError(400, 'KEY_PROXY_NOT_CONFIGURED', '代理服务商未配置可用密钥');

    const headers = filteredHeaders(new Headers(req.headers), ['host', 'authorization', 'x-api-key']);
    const isAnthropic = provider.protocol === 'anthropic';
    const controller = new AbortController();
    let clientClosed = false;
    res.once('close', () => {
      if (!res.writableEnded) {
        clientClosed = true;
        controller.abort();
      }
    });
    const url = upstreamUrl(provider.upstreamBaseUrl, path, query);
    const init = { method: req.method, redirect: 'manual', signal: controller.signal };
    if (body.length && !['GET', 'HEAD'].includes(req.method)) init.body = body;
    for (let index = 0; index < candidates.length;) {
      const { key, stats } = candidates[index];
      stats.requests++;
      stats.lastUsedAt = this.now();
      let response;
      let headerTimedOut = false;
      let headerTimer;
      const authHeaders = isAnthropic
        ? { 'x-api-key': key.apiKey }
        : { authorization: 'Bearer ' + key.apiKey };
      const fetchPromise = this.fetch(url, { ...init, headers: { ...headers, ...authHeaders } });
      fetchPromise.then(resObj => {
        if (headerTimedOut) void resObj?.body?.cancel?.().catch(() => {});
      }, () => {});
      try {
        response = await Promise.race([
          fetchPromise,
          new Promise((_, reject) => {
            headerTimer = setTimeout(() => {
              headerTimedOut = true;
              controller.abort();
              reject(new HubError(504, 'UPSTREAM_TIMEOUT', '代理上游响应超时'));
            }, this.upstreamHeaderTimeoutMs);
          }),
        ]);
      } catch (error) {
        if (headerTimedOut) {
          stats.lastError = 'Upstream timeout (headers)';
          throw new HubError(504, 'UPSTREAM_TIMEOUT', '代理上游响应超时');
        }
        if (!clientClosed) stats.lastError = 'Upstream request failed';
        throw error;
      } finally {
        clearTimeout(headerTimer);
      }
      stats.lastError = response.status >= 400 ? 'HTTP ' + response.status : null;
      if (response.status === 429) {
        stats.rateLimits++;
        stats.cooldownUntil = cooldownUntil(response.headers.get('retry-after'), this.now(), provider.cooldownMs);
        const retryAt = this.now();
        const retry = candidates.findIndex((candidate, next) => next > index && !remainingCooldown(candidate.stats, retryAt));
        if (retry !== -1) {
          await response.body?.cancel();
          index = retry;
          continue;
        }
      }
      const outgoing = filteredHeaders(response.headers, ['host']);
      // Node fetch decodes supported compressed bodies while retaining the upstream headers.
      if (response.body && /^(?:gzip|x-gzip|deflate|br)(?:\s*,\s*(?:gzip|x-gzip|deflate|br))*$/i.test(outgoing['content-encoding'])) {
        delete outgoing['content-encoding'];
      }
      if (outgoing['set-cookie']) outgoing['set-cookie'] = response.headers.getSetCookie();
      res.writeHead(response.status, outgoing);
      if (response.body) {
        res.flushHeaders();
        let streamTimedOut = false;
        const idleTimeoutMs = this.upstreamIdleTimeoutMs;
        const watchIdle = async function* (stream) {
          const iterator = stream[Symbol.asyncIterator]();
          while (true) {
            let timer;
            const nextPromise = iterator.next();
            nextPromise.catch(() => {});
            let next;
            try {
              next = await Promise.race([
                nextPromise,
                new Promise((_, reject) => {
                  timer = setTimeout(() => {
                    streamTimedOut = true;
                    stats.lastError = 'Upstream stream idle timeout';
                    controller.abort();
                    reject(new HubError(504, 'UPSTREAM_TIMEOUT', '代理上游流式响应超时'));
                  }, idleTimeoutMs);
                }),
              ]);
            } catch (error) {
              clearTimeout(timer);
              void iterator.return?.().catch(() => {});
              throw error;
            } finally {
              clearTimeout(timer);
            }
            if (next.done) return;
            yield next.value;
          }
        };
        try {
          await pipeline(watchIdle(Readable.fromWeb(response.body)), res);
        } catch (error) {
          if (!streamTimedOut && !clientClosed) stats.lastError = 'Upstream stream failed';
          throw error;
        }
      } else res.end();
      return;
    }
  }
}
