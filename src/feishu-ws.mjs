import { gunzipSync } from 'node:zlib';

const feishuOrigin = 'https://open.feishu.cn';

/* ---------- Minimal Zero-Dependency Protobuf Codec for Feishu pbbp2.Frame ---------- */
function encodeVarint(value) {
  let v = BigInt.asUintN(64, BigInt(value ?? 0));
  const out = [];
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
  return Buffer.from(out);
}

function decodeVarint(buf, offset) {
  let result = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < buf.length) {
    const byte = buf[pos++];
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value: result, offset: pos };
    shift += 7n;
    if (shift > 64n) throw new Error('Protobuf varint overflow');
  }
  throw new Error('Unexpected EOF while decoding varint');
}

function encodeFieldBytes(fieldNum, bytes) {
  if (!bytes || !bytes.length) return Buffer.alloc(0);
  return Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(bytes.length), bytes]);
}

function encodeFieldString(fieldNum, str) {
  if (!str) return Buffer.alloc(0);
  return encodeFieldBytes(fieldNum, Buffer.from(str, 'utf8'));
}

function encodeFieldVarint(fieldNum, val) {
  const n = BigInt(val ?? 0);
  if (n === 0n) return Buffer.alloc(0);
  return Buffer.concat([encodeVarint((fieldNum << 3) | 0), encodeVarint(n)]);
}

function encodeHeader(header) {
  return Buffer.concat([
    encodeFieldString(1, header.key ?? ''),
    encodeFieldString(2, header.value ?? ''),
  ]);
}

function decodeHeader(buf) {
  let offset = 0;
  let key = '';
  let value = '';
  while (offset < buf.length) {
    const tag = decodeVarint(buf, offset);
    offset = tag.offset;
    const field = Number(tag.value >> 3n);
    const wire = Number(tag.value & 7n);
    if (wire === 2) {
      const len = decodeVarint(buf, offset);
      offset = len.offset;
      const end = offset + Number(len.value);
      const slice = buf.subarray(offset, end);
      offset = end;
      if (field === 1) key = slice.toString('utf8');
      else if (field === 2) value = slice.toString('utf8');
    } else if (wire === 0) {
      offset = decodeVarint(buf, offset).offset;
    } else if (wire === 1) {
      offset += 8;
    } else if (wire === 5) {
      offset += 4;
    } else {
      throw new Error('Unsupported protobuf wire type: ' + wire);
    }
  }
  return { key, value };
}

export function encodeFrame(frame) {
  const parts = [
    encodeFieldVarint(1, frame.seqId ?? 0n),
    encodeFieldVarint(2, frame.logId ?? 0n),
    encodeFieldVarint(3, frame.service ?? 0),
    encodeFieldVarint(4, frame.method ?? 0),
  ];
  for (const header of frame.headers ?? []) {
    parts.push(encodeFieldBytes(5, encodeHeader(header)));
  }
  if (frame.payloadEncoding) parts.push(encodeFieldString(6, frame.payloadEncoding));
  if (frame.payloadType) parts.push(encodeFieldString(7, frame.payloadType));
  if (frame.payload?.length) parts.push(encodeFieldBytes(8, Buffer.isBuffer(frame.payload) ? frame.payload : Buffer.from(frame.payload)));
  if (frame.logIdNew) parts.push(encodeFieldString(9, frame.logIdNew));
  return Buffer.concat(parts);
}

export function decodeFrame(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  let offset = 0;
  const frame = {
    seqId: 0n, logId: 0n, service: 0, method: 0, headers: [],
    payloadEncoding: '', payloadType: '', payload: Buffer.alloc(0), logIdNew: '',
  };
  while (offset < buf.length) {
    const tag = decodeVarint(buf, offset);
    offset = tag.offset;
    const field = Number(tag.value >> 3n);
    const wire = Number(tag.value & 7n);
    if (wire === 0) {
      const val = decodeVarint(buf, offset);
      offset = val.offset;
      if (field === 1) frame.seqId = val.value;
      else if (field === 2) frame.logId = val.value;
      else if (field === 3) frame.service = Number(val.value);
      else if (field === 4) frame.method = Number(val.value);
    } else if (wire === 2) {
      const len = decodeVarint(buf, offset);
      offset = len.offset;
      const end = offset + Number(len.value);
      const slice = buf.subarray(offset, end);
      offset = end;
      if (field === 5) frame.headers.push(decodeHeader(slice));
      else if (field === 6) frame.payloadEncoding = slice.toString('utf8');
      else if (field === 7) frame.payloadType = slice.toString('utf8');
      else if (field === 8) frame.payload = Buffer.from(slice);
      else if (field === 9) frame.logIdNew = slice.toString('utf8');
    } else if (wire === 1) {
      offset += 8;
    } else if (wire === 5) {
      offset += 4;
    } else {
      throw new Error('Unsupported protobuf wire type: ' + wire);
    }
  }
  return frame;
}

function headerValue(headers, key) {
  return headers.find(item => item.key === key)?.value ?? '';
}

/* ---------- Feishu OpenAPI REST Client ---------- */
export class FeishuApiClient {
  #appId;
  #appSecret;
  #fetch;
  #origin;
  #token = null;
  #tokenExpiresAt = 0;
  #tokenPending = null;

  constructor({ appId, appSecret, fetchImpl = fetch, origin = feishuOrigin }) {
    this.#appId = appId;
    this.#appSecret = appSecret;
    this.#fetch = fetchImpl;
    this.#origin = origin.replace(/\/+$/, '');
  }

  async getTenantAccessToken(forceRefresh = false) {
    if (!forceRefresh && this.#token && Date.now() < this.#tokenExpiresAt - 120000) return this.#token;
    if (this.#tokenPending) return this.#tokenPending;
    this.#tokenPending = (async () => {
      const res = await this.#fetch(`${this.#origin}/open-apis/auth/v3/tenant_access_token/internal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ app_id: this.#appId, app_secret: this.#appSecret }),
        signal: AbortSignal.timeout(15000),
      });
      const data = await res.json();
      if (!res.ok || data.code !== 0 || !data.tenant_access_token) {
        throw new Error(`获取飞书 tenant_access_token 失败 (${data.code ?? res.status}): ${data.msg ?? 'unknown'}`);
      }
      this.#token = data.tenant_access_token;
      this.#tokenExpiresAt = Date.now() + Number(data.expire ?? 7200) * 1000;
      return this.#token;
    })();
    try {
      return await this.#tokenPending;
    } finally {
      this.#tokenPending = null;
    }
  }

  async request(path, { method = 'GET', body, retryAuth = true } = {}) {
    const token = await this.getTenantAccessToken();
    const res = await this.#fetch(`${this.#origin}${path}`, {
      method,
      headers: {
        Authorization: 'Bearer ' + token,
        ...(body !== undefined && { 'Content-Type': 'application/json; charset=utf-8' }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(20000),
    });
    const data = await res.json();
    if (retryAuth && (data.code === 99991663 || data.code === 99991664 || res.status === 401)) {
      await this.getTenantAccessToken(true);
      return this.request(path, { method, body, retryAuth: false });
    }
    if (!res.ok || data.code !== 0) {
      throw new Error(`飞书 API 错误 (${data.code ?? res.status}): ${data.msg ?? 'request failed'}`);
    }
    return data.data;
  }

  sendMessage({ receiveId, receiveIdType = 'open_id', msgType, content }) {
    return this.request(`/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(receiveIdType)}`, {
      method: 'POST',
      body: {
        receive_id: receiveId,
        msg_type: msgType,
        content: typeof content === 'string' ? content : JSON.stringify(content),
      },
    });
  }

  sendText(openId, text) {
    return this.sendMessage({ receiveId: openId, msgType: 'text', content: { text } });
  }

  sendCard(openId, card) {
    return this.sendMessage({ receiveId: openId, msgType: 'interactive', content: card });
  }

  replyText(messageId, text) {
    return this.request(`/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reply`, {
      method: 'POST',
      body: { msg_type: 'text', content: JSON.stringify({ text }) },
    });
  }

  async downloadMessageResource(messageId, fileKey, type = 'file') {
    const token = await this.getTenantAccessToken();
    const url = `${this.#origin}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(fileKey)}?type=${encodeURIComponent(type)}`;
    const res = await this.#fetch(url, {
      headers: { Authorization: 'Bearer ' + token },
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) throw new Error(`下载飞书附件失败 (HTTP ${res.status})`);
    const buffer = Buffer.from(await res.arrayBuffer());
    const contentType = res.headers.get('content-type') || '';
    return { buffer, contentType };
  }

  async fetchWsEndpoint() {
    const res = await this.#fetch(`${this.#origin}/callback/ws/endpoint`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8', locale: 'zh' },
      body: JSON.stringify({ AppID: this.#appId, AppSecret: this.#appSecret }),
      signal: AbortSignal.timeout(15000),
    });
    const data = await res.json();
    if (!res.ok || data.code !== 0 || !data.data?.URL) {
      throw new Error(`获取飞书长连接地址失败 (${data.code ?? res.status}): ${data.msg ?? 'unknown'}`);
    }
    return data.data;
  }
}

/* ---------- Feishu WebSocket Long-Connection Client ---------- */
export class FeishuWsClient {
  #api;
  #wsFactory;
  #onEvent;
  #onCardAction;
  #onStateChange;
  #ws = null;
  #closed = false;
  #serviceId = 0;
  #pingIntervalMs = 120000;
  #reconnectIntervalMs = 30000;
  #pingTimer = null;
  #reconnectTimer = null;
  #reconnectAttempt = 0;
  #fragments = new Map();
  state = 'disconnected';
  lastError = null;
  connectedAt = null;

  constructor({ api, onEvent, onCardAction, onStateChange, wsFactory = url => new WebSocket(url) }) {
    this.#api = api;
    this.#onEvent = onEvent;
    this.#onCardAction = onCardAction;
    this.#onStateChange = onStateChange;
    this.#wsFactory = wsFactory;
  }

  #setState(next, error = null) {
    this.state = next;
    this.lastError = error;
    if (next === 'connected') this.connectedAt = new Date().toISOString();
    this.#onStateChange?.({ state: next, error, connectedAt: this.connectedAt });
  }

  start() {
    this.#closed = false;
    void this.#connect();
  }

  stop() {
    this.#closed = true;
    clearInterval(this.#pingTimer);
    clearTimeout(this.#reconnectTimer);
    this.#pingTimer = null;
    this.#reconnectTimer = null;
    this.#fragments.clear();
    const ws = this.#ws;
    this.#ws = null;
    if (ws) {
      try { ws.close(); } catch { /* ignore */ }
    }
    this.#setState('disconnected', null);
  }

  async #connect() {
    if (this.#closed) return;
    clearInterval(this.#pingTimer);
    clearTimeout(this.#reconnectTimer);
    this.#setState('connecting', this.lastError);
    try {
      const endpoint = await this.#api.fetchWsEndpoint();
      if (this.#closed) return;
      const wsUrl = endpoint.URL;
      const parsed = new URL(wsUrl);
      this.#serviceId = Number(parsed.searchParams.get('service_id') ?? 0);
      this.#applyClientConfig(endpoint.ClientConfig);

      const ws = this.#ws = this.#wsFactory(wsUrl);
      ws.binaryType = 'arraybuffer';

      ws.addEventListener('open', () => {
        if (this.#closed || this.#ws !== ws) return;
        this.#reconnectAttempt = 0;
        this.#setState('connected', null);
        this.#startPing();
      });

      ws.addEventListener('message', event => {
        if (this.#closed || this.#ws !== ws) return;
        void this.#handleRawMessage(event.data).catch(err => console.error('[FeishuWS] message error:', err));
      });

      ws.addEventListener('error', () => {
        if (this.#closed || this.#ws !== ws) return;
        this.lastError = 'WebSocket 连接异常';
      });

      ws.addEventListener('close', event => {
        if (this.#ws === ws) this.#ws = null;
        clearInterval(this.#pingTimer);
        this.#pingTimer = null;
        if (this.#closed) return;
        const reason = event?.reason || `连接关闭 (${event?.code ?? 'unknown'})`;
        this.#scheduleReconnect(reason);
      });
    } catch (error) {
      if (this.#closed) return;
      this.#scheduleReconnect(error.message);
    }
  }

  #applyClientConfig(cfg) {
    if (!cfg || typeof cfg !== 'object') return;
    if (Number.isFinite(cfg.PingInterval) && cfg.PingInterval >= 5) {
      this.#pingIntervalMs = Math.min(cfg.PingInterval, 300) * 1000;
    }
    if (Number.isFinite(cfg.ReconnectInterval) && cfg.ReconnectInterval >= 5) {
      this.#reconnectIntervalMs = Math.min(cfg.ReconnectInterval, 180) * 1000;
    }
  }

  #startPing() {
    clearInterval(this.#pingTimer);
    this.#sendPing();
    this.#pingTimer = setInterval(() => this.#sendPing(), this.#pingIntervalMs).unref();
  }

  #sendPing() {
    if (!this.#ws || this.#ws.readyState !== 1) return;
    const frame = encodeFrame({
      seqId: 0n,
      logId: 0n,
      service: this.#serviceId,
      method: 0,
      headers: [{ key: 'type', value: 'ping' }],
    });
    try { this.#ws.send(frame); } catch { /* reconnect handled by close */ }
  }

  #scheduleReconnect(reason) {
    this.#setState('reconnecting', reason);
    const delay = Math.min(this.#reconnectIntervalMs, 2000 * Math.pow(2, Math.min(this.#reconnectAttempt++, 5)));
    const jitter = Math.floor(Math.random() * 1500);
    clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = setTimeout(() => void this.#connect(), delay + jitter).unref();
  }

  async #handleRawMessage(raw) {
    const buf = raw instanceof ArrayBuffer ? Buffer.from(raw)
      : Buffer.isBuffer(raw) ? raw
        : raw instanceof Blob ? Buffer.from(await raw.arrayBuffer())
          : Buffer.from(raw);
    const frame = decodeFrame(buf);

    if (frame.method === 0) {
      if (headerValue(frame.headers, 'type') === 'pong' && frame.payload.length) {
        try { this.#applyClientConfig(JSON.parse(frame.payload.toString('utf8'))); } catch { /* ignore */ }
      }
      return;
    }
    if (frame.method !== 1) return;

    const type = headerValue(frame.headers, 'type');
    const msgId = headerValue(frame.headers, 'message_id');
    const sum = Number(headerValue(frame.headers, 'sum') || 1);
    const seq = Number(headerValue(frame.headers, 'seq') || 0);

    let payloadBuf = frame.payload;
    if (sum > 1 && msgId) {
      let entry = this.#fragments.get(msgId);
      if (!entry) {
        entry = { parts: new Array(sum), received: 0, timer: setTimeout(() => this.#fragments.delete(msgId), 10000).unref() };
        this.#fragments.set(msgId, entry);
      }
      if (!entry.parts[seq]) entry.received++;
      entry.parts[seq] = payloadBuf;
      if (entry.received < sum) return;
      clearTimeout(entry.timer);
      this.#fragments.delete(msgId);
      payloadBuf = Buffer.concat(entry.parts);
    }

    if (frame.payloadEncoding === 'gzip' && payloadBuf.length) {
      payloadBuf = gunzipSync(payloadBuf);
    }

    const startedAt = Date.now();
    let parsed = null;
    try {
      parsed = payloadBuf.length ? JSON.parse(payloadBuf.toString('utf8')) : null;
    } catch {
      parsed = null;
    }

    let respCode = 200;
    let respData = null;
    try {
      if (type === 'card' || parsed?.header?.event_type === 'card.action.trigger') {
        const cardResp = await this.#onCardAction?.(parsed);
        if (cardResp !== undefined && cardResp !== null) {
          respData = Buffer.from(JSON.stringify(cardResp), 'utf8').toString('base64');
        }
      } else {
        // Acknowledge quickly; run event handler asynchronously so slow handlers never miss Feishu's 3s ACK window.
        Promise.resolve(this.#onEvent?.(parsed)).catch(err => console.error('[FeishuWS] event handler error:', err));
      }
    } catch (error) {
      console.error('[FeishuWS] callback error:', error);
      respCode = 500;
    }

    const ackPayload = Buffer.from(JSON.stringify({
      code: respCode,
      headers: {},
      ...(respData ? { data: respData } : {}),
    }), 'utf8');
    const ackHeaders = [
      ...frame.headers,
      { key: 'biz_rt', value: String(Date.now() - startedAt) },
    ];
    const ackFrame = encodeFrame({ ...frame, headers: ackHeaders, payload: ackPayload });
    if (this.#ws && this.#ws.readyState === 1) {
      try { this.#ws.send(ackFrame); } catch { /* ignore */ }
    }
  }
}
