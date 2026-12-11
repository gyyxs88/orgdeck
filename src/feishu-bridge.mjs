import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { FeishuApiClient, FeishuWsClient } from './feishu-ws.mjs';
import { HubError } from './hub-error.mjs';
import { saveUpload } from './uploads.mjs';

const maskSecret = secret => secret ? '****' + (secret.length > 4 ? secret.slice(-4) : '') : '';
const truncate = (text, max = 3500) => {
  const clean = String(text ?? '').trim();
  return clean.length > max ? clean.slice(0, max) + '\n\n…（内容较长，完整详情请回 OrgDeck 查看）' : clean;
};

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  return sec % 60 ? `${min}m ${sec % 60}s` : `${min}m`;
}

function formatTokens(n) {
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(2) + 'M tok';
  if (n >= 1000) return (n / 1000).toFixed(1) + 'k tok';
  return `${n} tok`;
}

function buildCard({ title, template = 'blue', markdown, buttons = [], note = '' }) {
  const elements = [];
  if (markdown) elements.push({ tag: 'markdown', content: markdown });
  if (buttons.length) {
    for (let i = 0; i < buttons.length; i += 4) {
      elements.push({
        tag: 'action',
        actions: buttons.slice(i, i + 4).map(btn => ({
          tag: 'button',
          text: { tag: 'plain_text', content: btn.label },
          type: btn.type ?? 'default',
          value: btn.value,
        })),
      });
    }
  }
  if (note) {
    elements.push({
      tag: 'note',
      elements: [{ tag: 'plain_text', content: note }],
    });
  }
  return {
    config: { wide_screen_mode: true },
    header: {
      template,
      title: { tag: 'plain_text', content: title },
    },
    elements,
  };
}

function parsePostText(parsed) {
  const lang = parsed?.zh_cn ?? parsed?.en_us ?? Object.values(parsed ?? {})[0];
  if (!lang) return '';
  const lines = [];
  if (lang.title) lines.push(lang.title);
  for (const para of lang.content ?? []) {
    if (!Array.isArray(para)) continue;
    const line = para.map(node => node?.text ?? node?.href ?? '').join('');
    if (line.trim()) lines.push(line);
  }
  return lines.join('\n').trim();
}

function extractImageKeysFromPost(parsed) {
  const lang = parsed?.zh_cn ?? parsed?.en_us ?? Object.values(parsed ?? {})[0];
  const keys = [];
  for (const para of lang?.content ?? []) {
    if (!Array.isArray(para)) continue;
    for (const node of para) {
      if (node?.tag === 'img' && node.image_key) keys.push(node.image_key);
    }
  }
  return keys;
}

const mimeToExt = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

export class FeishuBridge {
  #configPath;
  #db;
  #scheduler;
  #coordinator;
  #decisions;
  #uploadDir;
  #fetch;
  #wsFactory;
  #config;
  #api = null;
  #ws = null;
  #unsubEvents = null;
  #unsubFinished = null;
  #seenEvents = new Set();
  #feishuInitiatedRuns = new Set();
  #sentChainLimitAlerts = new Map();
  #targetAgentId = null;
  #pairingCode = randomBytes(3).toString('hex').toUpperCase();

  constructor({ dataDir, uploadDir, db, scheduler, coordinator, decisions = null, fetchImpl = fetch, wsFactory }) {
    this.#configPath = join(dataDir, 'feishu.json');
    this.#uploadDir = uploadDir;
    this.#db = db;
    this.#scheduler = scheduler;
    this.#coordinator = coordinator;
    this.#decisions = decisions;
    this.#fetch = fetchImpl;
    this.#wsFactory = wsFactory;
    this.#config = this.#loadConfig();
  }

  #loadConfig() {
    const defaults = { enabled: false, appId: '', appSecret: '', allowedOpenId: '', notifyAllAgents: false };
    try {
      const raw = JSON.parse(readFileSync(this.#configPath, 'utf8'));
      return {
        enabled: Boolean(raw?.enabled),
        appId: typeof raw?.appId === 'string' ? raw.appId.trim() : '',
        appSecret: typeof raw?.appSecret === 'string' ? raw.appSecret.trim() : '',
        allowedOpenId: typeof raw?.allowedOpenId === 'string' ? raw.allowedOpenId.trim() : '',
        notifyAllAgents: Boolean(raw?.notifyAllAgents),
      };
    } catch (error) {
      if (error.code !== 'ENOENT') console.error('[FeishuBridge] load config error:', error.message);
      return defaults;
    }
  }

  #persistConfig(next) {
    mkdirSync(dirname(this.#configPath), { recursive: true });
    const tmp = this.#configPath + '.' + randomBytes(6).toString('hex') + '.tmp';
    try {
      writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
      renameSync(tmp, this.#configPath);
    } finally {
      rmSync(tmp, { force: true });
    }
  }

  #defaultTargetAgent() {
    const agents = this.#db.listAgents(false);
    if (this.#targetAgentId) {
      const found = agents.find(a => a.id === this.#targetAgentId);
      if (found) return found;
    }
    const gm = agents.find(a => a.role === 'gm') ?? agents[0] ?? null;
    this.#targetAgentId = gm?.id ?? null;
    return gm;
  }

  getStatus() {
    const target = this.#defaultTargetAgent();
    return {
      enabled: this.#config.enabled,
      appId: this.#config.appId,
      maskedSecret: maskSecret(this.#config.appSecret),
      hasSecret: Boolean(this.#config.appSecret),
      allowedOpenId: this.#config.allowedOpenId,
      notifyAllAgents: this.#config.notifyAllAgents,
      pairingCode: this.#config.allowedOpenId ? null : this.#pairingCode,
      state: this.#ws?.state ?? (this.#config.enabled ? 'disconnected' : 'disabled'),
      lastError: this.#ws?.lastError ?? null,
      connectedAt: this.#ws?.connectedAt ?? null,
      targetAgentId: target?.id ?? null,
      targetAgentName: target?.name ?? null,
    };
  }

  saveConfig(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new HubError(400, 'INVALID_INPUT', '飞书配置格式无效');
    }
    const enabled = patch.enabled !== undefined ? Boolean(patch.enabled) : this.#config.enabled;
    const appId = patch.appId !== undefined ? String(patch.appId).trim() : this.#config.appId;
    let appSecret = this.#config.appSecret;
    if (patch.appSecret !== undefined) {
      const raw = String(patch.appSecret).trim();
      if (raw && raw !== maskSecret(this.#config.appSecret)) appSecret = raw;
      else if (raw === '' && !this.#config.appSecret) appSecret = '';
    }
    const allowedOpenId = patch.allowedOpenId !== undefined ? String(patch.allowedOpenId).trim() : this.#config.allowedOpenId;
    const notifyAllAgents = patch.notifyAllAgents !== undefined ? Boolean(patch.notifyAllAgents) : this.#config.notifyAllAgents;

    if (enabled && (!appId || !appSecret)) {
      throw new HubError(400, 'INVALID_INPUT', '启用飞书机器人前请填写 App ID 与 App Secret');
    }
    if (appId && !/^[a-zA-Z0-9_-]{4,64}$/.test(appId)) {
      throw new HubError(400, 'INVALID_INPUT', 'App ID 格式无效');
    }
    if (allowedOpenId && !/^ou_[a-zA-Z0-9_-]{6,80}$/.test(allowedOpenId)) {
      throw new HubError(400, 'INVALID_INPUT', 'OpenID 格式无效（应以 ou_ 开头）');
    }

    const next = { enabled, appId, appSecret, allowedOpenId, notifyAllAgents };
    const connectionChanged = next.enabled !== this.#config.enabled ||
      next.appId !== this.#config.appId || next.appSecret !== this.#config.appSecret;
    this.#persistConfig(next);
    this.#config = next;
    if (connectionChanged) this.#reconnect();
    return this.getStatus();
  }

  start() {
    this.#unsubEvents ??= this.#scheduler.subscribe(event => {
      void this.#onHubEvent(event).catch(err => console.error('[FeishuBridge] hub event error:', err.message));
    });
    this.#unsubFinished ??= this.#scheduler.onRunFinished(run => {
      void this.#onRunFinished(run).catch(err => console.error('[FeishuBridge] run finished error:', err.message));
    }, { includeStopAll: true });
    this.#reconnect();
  }

  close() {
    this.#unsubEvents?.();
    this.#unsubEvents = null;
    this.#unsubFinished?.();
    this.#unsubFinished = null;
    this.#stopWs();
  }

  #stopWs() {
    this.#ws?.stop();
    this.#ws = null;
    this.#api = null;
  }

  #reconnect() {
    this.#stopWs();
    if (!this.#config.enabled || !this.#config.appId || !this.#config.appSecret) return;
    this.#api = new FeishuApiClient({
      appId: this.#config.appId,
      appSecret: this.#config.appSecret,
      fetchImpl: this.#fetch,
    });
    this.#ws = new FeishuWsClient({
      api: this.#api,
      wsFactory: this.#wsFactory,
      onEvent: data => this.#handleFeishuEvent(data),
      onCardAction: data => this.#handleCardAction(data),
    });
    this.#ws.start();
  }

  async sendTestNotification() {
    if (!this.#config.enabled || !this.#api) {
      throw new HubError(400, 'FEISHU_DISABLED', '请先启用并保存飞书机器人配置');
    }
    if (!this.#config.allowedOpenId) {
      throw new HubError(400, 'FEISHU_UNBOUND', `请先在飞书中私聊机器人发送「/bind ${this.#pairingCode}」完成绑定，或手动填写你的 OpenID`);
    }
    const agents = this.#db.listAgents(false);
    const running = agents.filter(a => ['running', 'stopping'].includes(a.status)).length;
    await this.#api.sendCard(this.#config.allowedOpenId, buildCard({
      title: 'OrgDeck 飞书连接测试成功',
      template: 'green',
      markdown: `已与本机 OrgDeck 建立双向连接。\n- 在岗角色：**${agents.length}** 个（运行中 **${running}** 个）\n- 直接回复消息默认发送给 **${this.#defaultTargetAgent()?.name ?? '总经理'}**\n- 发送 \`/help\` 查看全部快捷指令`,
      note: 'OrgDeck 多智能体指挥中心',
    }));
    return { ok: true };
  }

  canSendLoginCode() {
    return Boolean(this.#config.enabled && this.#config.allowedOpenId && this.#api);
  }

  async sendLoginCode(code, { ip = '', device = '' } = {}) {
    if (!this.canSendLoginCode()) {
      throw new HubError(400, 'FEISHU_UNAVAILABLE', '飞书机器人未启用或尚未绑定老板账号，请改用备用密码登录');
    }
    const details = [
      `你的 OrgDeck 远程网页登录验证码为：\n\n**\`${code}\`**`,
      '',
      '- 有效期：**5 分钟**（单次使用，验证后立即失效）',
      ...(ip ? [`- 来源 IP：\`${ip}\``] : []),
      ...(device ? [`- 设备：${device}`] : []),
      '',
      '如果这不是你本人操作，请直接忽略此消息。',
    ].join('\n');
    await this.#api.sendCard(this.#config.allowedOpenId, buildCard({
      title: '🔐 OrgDeck 远程登录验证码',
      template: 'indigo',
      markdown: details,
      note: 'OrgDeck 安全门禁',
    }));
    return { ok: true };
  }

  #markSeen(id) {
    if (!id) return true;
    if (this.#seenEvents.has(id)) return false;
    this.#seenEvents.add(id);
    if (this.#seenEvents.size > 500) {
      this.#seenEvents.delete(this.#seenEvents.values().next().value);
    }
    return true;
  }

  async #handleFeishuEvent(payload) {
    const eventId = payload?.header?.event_id;
    const eventType = payload?.header?.event_type;
    if (eventType !== 'im.message.receive_v1') return;
    const message = payload?.event?.message;
    const sender = payload?.event?.sender;
    if (!message || !sender) return;
    if (!this.#markSeen(eventId) || !this.#markSeen(message.message_id)) return;
    if (sender.sender_type !== 'user') return;
    if (message.chat_type !== 'p2p') return;

    const openId = sender.sender_id?.open_id;
    if (!openId) return;

    const { text, attachmentIds, warnings } = await this.#extractMessageInput(message);
    const trimmed = text.trim();

    if (!this.#config.allowedOpenId) {
      const match = trimmed.match(/^\/bind\s+([a-zA-Z0-9]+)$/i);
      if (match && match[1].toUpperCase() === this.#pairingCode) {
        this.saveConfig({ allowedOpenId: openId });
        await this.#api?.sendCard(openId, buildCard({
          title: '✅ 已绑定为 OrgDeck 专属老板账号',
          template: 'green',
          markdown: `你的 OpenID (\`${openId}\`) 已写入白名单，其他人无法操作此机器人。\n\n直接发文字、截图或文件默认发给 **${this.#defaultTargetAgent()?.name ?? '总经理'}**；发送 \`/help\` 查看快捷指令。`,
        }));
      } else {
        await this.#api?.replyText(message.message_id,
          `OrgDeck 尚未绑定老板账号。\n请发「/bind ${this.#pairingCode}」完成一次性安全绑定（或到 OrgDeck 平台设置 → 飞书机器人中填入 OpenID：${openId}）。`);
      }
      return;
    }

    if (openId !== this.#config.allowedOpenId) return;

    if (!trimmed && !attachmentIds.length) {
      const hint = warnings.length ? warnings.join('；') : '暂不支持此消息类型，请发送文字、图片或文件。';
      await this.#api?.replyText(message.message_id, hint);
      return;
    }

    if (trimmed && !attachmentIds.length && await this.#tryHandleCommand(trimmed, openId, message.message_id)) {
      return;
    }

    let target = this.#defaultTargetAgent();
    let dispatchPrompt = trimmed;
    const directMatch = trimmed.match(/^(?:\/to|@)\s*(\S+)(?:\s+([\s\S]+))?$/i);
    if (directMatch) {
      const found = this.#findAgentByName(directMatch[1]);
      if (!found) {
        await this.#api?.replyText(message.message_id, `未找到名称匹配「${directMatch[1]}」的在岗角色，发送 /agents 查看列表。`);
        return;
      }
      target = found;
      dispatchPrompt = (directMatch[2] ?? '').trim();
      if (!dispatchPrompt && !attachmentIds.length) {
        this.#targetAgentId = target.id;
        await this.#api?.replyText(message.message_id, `已将默认对话对象切换为「${target.name}」。发 /gm 可随时切回总经理。`);
        return;
      }
    }

    if (!target) {
      await this.#api?.replyText(message.message_id, '当前没有可用角色，请先在 OrgDeck 画布创建角色。');
      return;
    }
    if (!dispatchPrompt && attachmentIds.length) {
      dispatchPrompt = '请查看并处理我通过飞书发送的附件。';
    }

    try {
      const { run } = this.#scheduler.sendTask(target.id, dispatchPrompt, {
        source: 'user',
        queue: true,
        priority: 5,
        attachmentIds,
      });
      this.#feishuInitiatedRuns.add(run.id);
      if (this.#feishuInitiatedRuns.size > 300) {
        this.#feishuInitiatedRuns.delete(this.#feishuInitiatedRuns.values().next().value);
      }
      const warnSuffix = warnings.length ? `\n（提示：${warnings.join('；')}）` : '';
      const ack = run.status === 'queued'
        ? `⏳「${target.name}」正在忙，已优先排入下一轮执行。${warnSuffix}`
        : `✅ 已转交「${target.name}」处理中，完成后自动推送结果。${warnSuffix}`;
      await this.#api?.replyText(message.message_id, ack);
    } catch (error) {
      await this.#api?.replyText(message.message_id, `发送给「${target.name}」失败：${error.message}`);
    }
  }

  async #extractMessageInput(message) {
    const msgType = message.message_type;
    let parsed = {};
    try { parsed = JSON.parse(message.content || '{}'); } catch { parsed = {}; }
    let text = '';
    const attachmentIds = [];
    const warnings = [];

    if (msgType === 'text') {
      text = String(parsed.text ?? '');
    } else if (msgType === 'post') {
      text = parsePostText(parsed);
      for (const imgKey of extractImageKeysFromPost(parsed)) {
        try {
          const uploaded = await this.#downloadAndSave(message.message_id, imgKey, 'image', 'feishu-image.png');
          attachmentIds.push(uploaded.id);
        } catch (err) { warnings.push(err.message); }
      }
    } else if (msgType === 'image' && parsed.image_key) {
      try {
        const uploaded = await this.#downloadAndSave(message.message_id, parsed.image_key, 'image', 'feishu-image.png');
        attachmentIds.push(uploaded.id);
      } catch (err) { warnings.push(err.message); }
    } else if (msgType === 'file' && parsed.file_key) {
      try {
        const uploaded = await this.#downloadAndSave(message.message_id, parsed.file_key, 'file', parsed.file_name || 'feishu-file.txt');
        attachmentIds.push(uploaded.id);
      } catch (err) { warnings.push(err.message); }
    } else if (msgType === 'audio') {
      warnings.push('飞书语音消息请使用输入法语音转文字后发送');
    }
    return { text, attachmentIds, warnings };
  }

  async #downloadAndSave(messageId, fileKey, type, fallbackName) {
    const { buffer, contentType } = await this.#api.downloadMessageResource(messageId, fileKey, type);
    const mime = contentType.split(';')[0].trim().toLowerCase();
    let name = fallbackName;
    if (type === 'image' && mimeToExt[mime]) {
      name = `feishu-${Date.now()}.${mimeToExt[mime]}`;
    }
    return saveUpload(this.#uploadDir, {
      name,
      mime: type === 'image' ? (mime || 'image/png') : (mime || ''),
      dataBase64: buffer.toString('base64'),
    });
  }

  #findAgentByName(query) {
    const q = query.trim().toLowerCase();
    const agents = this.#db.listAgents(false);
    return agents.find(a => a.name.toLowerCase() === q) ??
      agents.find(a => a.name.toLowerCase().includes(q)) ?? null;
  }

  async #tryHandleCommand(text, openId, messageId) {
    const lower = text.toLowerCase();
    if (lower === '/help' || text === '帮助') {
      await this.#api?.sendCard(openId, buildCard({
        title: 'OrgDeck 飞书指令手册',
        template: 'indigo',
        markdown: [
          '- **直接发文字 / 图片 / 文件**：发给当前默认角色（当前：**' + (this.#defaultTargetAgent()?.name ?? '总经理') + '**）',
          '- `/status` 或 `状态`：查看全公司运行与待审批概览',
          '- `/agents` 或 `角色`：列出全部在岗角色',
          '- `/to 角色名` 或 `/to 角色名 消息`：切换默认对象或单次指定派活',
          '- `/gm`：切回默认与总经理对话',
          '- `/compact [角色名]`：原地触发 CLI 原生上下文压缩（Agy/Codex/Claude）',
          '- `/steer 补充指令`：向运行中的 Codex 角色实时插话纠偏',
          '- `/stop [角色名]`：停止指定或当前角色',
          '- `/stopall`：全局急停所有运行中与排队任务',
        ].join('\n'),
      }));
      return true;
    }

    if (lower === '/status' || text === '状态') {
      const agents = this.#db.listAgents(false);
      const running = agents.filter(a => ['running', 'stopping'].includes(a.status));
      const queued = agents.reduce((sum, a) => sum + (a.queued_runs ?? 0), 0);
      const pendingApprovals = this.#db.listApprovals().filter(r => !r.approval_assignee_id).length +
        this.#scheduler.listPendingInteractions(null, { onlyHuman: true }).length;
      const errors = agents.filter(a => a.status === 'error');
      const lines = [
        `在岗 **${agents.length}** 人 · 运行中 **${running.length}** · 排队 **${queued}** · 待你审批 **${pendingApprovals}** · 异常 **${errors.length}**`,
        '',
      ];
      if (running.length) {
        lines.push('**运行中**：' + running.map(a => `\`${a.name}\``).join('、'));
      }
      if (errors.length) {
        lines.push('**异常**：' + errors.map(a => `\`${a.name}\` (${a.last_error || 'error'})`).join('、'));
      }
      if (!running.length && !errors.length) {
        lines.push('当前全员空闲待命中。');
      }
      lines.push(`\n默认对话对象：**${this.#defaultTargetAgent()?.name ?? '无'}**`);
      await this.#api?.sendCard(openId, buildCard({
        title: 'OrgDeck 全公司运行状态',
        template: errors.length ? 'red' : (pendingApprovals ? 'orange' : 'blue'),
        markdown: lines.join('\n'),
      }));
      return true;
    }

    if (lower === '/agents' || text === '角色') {
      const agents = this.#db.listAgents(false);
      const target = this.#defaultTargetAgent();
      const lines = agents.map(a => {
        const mark = a.id === target?.id ? ' 👉' : '';
        const st = a.status === 'running' ? '🟢运行中' : a.status === 'error' ? '🔴异常' : '⚪空闲';
        return `- **${a.name}** (${a.engine}) ${st}${mark}`;
      });
      await this.#api?.sendCard(openId, buildCard({
        title: `在岗角色（${agents.length}）`,
        template: 'blue',
        markdown: lines.join('\n') || '暂无在岗角色',
        note: '发送「/to 角色名 消息」可直接对话',
      }));
      return true;
    }

    if (lower === '/gm') {
      const gm = this.#db.listAgents(false).find(a => a.role === 'gm');
      if (!gm) {
        await this.#api?.replyText(messageId, '未找到总经理角色。');
        return true;
      }
      this.#targetAgentId = gm.id;
      await this.#api?.replyText(messageId, `已切回默认与「${gm.name}」对话。`);
      return true;
    }

    const compactMatch = text.match(/^\/compact(?:\s+(.+))?$/i);
    if (compactMatch) {
      const target = compactMatch[1] ? this.#findAgentByName(compactMatch[1]) : this.#defaultTargetAgent();
      if (!target) {
        await this.#api?.replyText(messageId, `未找到要压缩的角色：${compactMatch[1] ?? ''}`);
        return true;
      }
      try {
        const { run } = this.#scheduler.compactAgent(target.id);
        this.#feishuInitiatedRuns.add(run.id);
        await this.#api?.replyText(messageId, `🗜️ 已为「${target.name}」启动原生上下文压缩（保留当前会话），完成后自动通知。`);
      } catch (error) {
        await this.#api?.replyText(messageId, `压缩「${target.name}」失败：${error.message}`);
      }
      return true;
    }

    const steerMatch = text.match(/^\/steer\s+([\s\S]+)$/i);
    if (steerMatch) {
      const target = this.#defaultTargetAgent();
      if (!target) return true;
      try {
        await this.#scheduler.steerAgent(target.id, steerMatch[1].trim());
        await this.#api?.replyText(messageId, `⚡ 已向「${target.name}」发送实时插话纠偏。`);
      } catch (error) {
        await this.#api?.replyText(messageId, `插话失败：${error.message}`);
      }
      return true;
    }

    if (lower === '/stopall') {
      const res = await this.#scheduler.stopAll({ includeQueued: true });
      await this.#api?.replyText(messageId, `🛑 已执行全局急停：终止 ${res.stoppedRunning} 个运行中任务，取消 ${res.cancelledQueued} 个排队任务。`);
      return true;
    }

    const stopMatch = text.match(/^\/stop(?:\s+(.+))?$/i);
    if (stopMatch) {
      const target = stopMatch[1] ? this.#findAgentByName(stopMatch[1]) : this.#defaultTargetAgent();
      if (!target) {
        await this.#api?.replyText(messageId, `未找到要停止的角色：${stopMatch[1] ?? ''}`);
        return true;
      }
      try {
        await this.#scheduler.stopAgent(target.id);
        await this.#api?.replyText(messageId, `⏹ 已停止「${target.name}」。`);
      } catch (error) {
        await this.#api?.replyText(messageId, `停止「${target.name}」失败：${error.message}`);
      }
      return true;
    }

    return false;
  }

  async #onHubEvent(event) {
    if (!this.#config.enabled || !this.#config.allowedOpenId || !this.#api) return;
    const payload = event.payload ?? {};

    if (event.type === 'approval_required' && payload.assignee_type !== 'agent') {
      await this.#pushDispatchApprovalCard({
        runId: payload.runId,
        agentName: payload.agentName,
        promptSummary: payload.promptSummary,
        trail: payload.escalation_trail ?? [],
      });
    } else if (event.type === 'interaction_required' && payload.assignee_type !== 'agent') {
      await this.#pushInteractionCard(payload);
    } else if (event.type === 'approval_escalated' && payload.toHuman) {
      if (payload.targetType === 'dispatch') {
        const run = this.#db.getRun(payload.id);
        await this.#pushDispatchApprovalCard({
          runId: payload.id,
          agentName: payload.agentName,
          promptSummary: run?.prompt?.slice(0, 400) ?? '',
          trail: payload.escalation_trail ?? [],
        });
      } else if (payload.targetType === 'interaction') {
        const entry = this.#scheduler.getPendingInteraction(payload.id);
        if (entry) await this.#pushInteractionCard(entry.info);
      }
    } else if (event.type === 'decision_created' && payload.decision) {
      await this.#pushDecisionCard(payload.decision);
    } else if (event.type === 'error' && payload.code === 'CHAIN_DEPTH_EXCEEDED') {
      await this.#pushChainDepthCard(event, payload);
    }
  }

  async #pushChainDepthCard(event, payload) {
    const now = Date.now();
    const dedupKey = event.run_id ? `run:${event.run_id}` : `agent:${event.agent_id ?? 'unknown'}`;
    const prev = this.#sentChainLimitAlerts.get(dedupKey);
    if (prev && (event.run_id || now - prev < 15_000)) return;
    this.#sentChainLimitAlerts.set(dedupKey, now);
    if (this.#sentChainLimitAlerts.size > 200) {
      const oldest = this.#sentChainLimitAlerts.keys().next().value;
      this.#sentChainLimitAlerts.delete(oldest);
    }
    const agent = event.agent_id ? this.#db.getAgent(event.agent_id) : null;
    const agentLabel = agent ? `${agent.name} (${agent.engine})` : '角色';
    const hint = agent?.role === 'gm'
      ? '总经理已触及自动调度链深上限，请人工介入或调大平台上限。'
      : '平台已自动通知其直属上级做成果收尾（若上级执行失败会自动继续向上升级），如需恢复长流水线请人工介入或调大上限。';
    await this.#api.sendCard(this.#config.allowedOpenId, buildCard({
      title: `⚠️ 自动调度链深熔断 · ${agent?.name || '角色'}`,
      template: 'orange',
      markdown: `**触发角色**：${agentLabel}\n**告警详情**：${truncate(payload.message || '自动调度链深度超过上限', 800)}\n\n> ${hint}`,
      note: 'OrgDeck 链深熔断告警',
    }));
  }

  async #pushDecisionCard(decision) {
    const isHigh = decision.urgency === 'high';
    const options = Array.isArray(decision.options) ? decision.options : [];
    const lines = [
      `**请示角色**：${decision.agent_name || '总经理'}`,
      `**背景与影响**：\n${truncate(decision.summary || '（无摘要）', 1200)}`,
    ];
    if (decision.recommendation) {
      lines.push('', `**推荐理由**：${truncate(decision.recommendation, 500)}`);
    }
    if (options.length) {
      lines.push('', `**可选方案**${decision.multi_select ? '（支持多选）' : ''}：`);
      options.forEach((opt, idx) => {
        const rec = opt.recommended ? ' **[推荐]**' : '';
        const desc = opt.description ? ` — ${opt.description}` : '';
        lines.push(`${idx + 1}. **${opt.label}**${rec}${desc}`);
      });
    }

    const buttons = [];
    if (decision.multi_select) {
      lines.push('', '> 本事项支持多选或需补充详细指示，请回 OrgDeck 侧边抽屉「待审批」看板勾选拍板。');
      buttons.push({
        label: '忽略关闭',
        type: 'default',
        value: { orgdeckAction: 'cancel_decision', id: decision.id },
      });
    } else {
      for (const opt of options) {
        buttons.push({
          label: truncate((opt.recommended ? '★ ' : '') + opt.label, 28),
          type: opt.recommended ? 'primary' : 'default',
          value: { orgdeckAction: 'decide_decision', id: decision.id, choice: opt.label },
        });
      }
      buttons.push({
        label: '忽略',
        type: 'default',
        value: { orgdeckAction: 'cancel_decision', id: decision.id },
      });
    }

    await this.#api.sendCard(this.#config.allowedOpenId, buildCard({
      title: `${isHigh ? '🚨 紧急拍板' : '🔔 待你拍板'} · ${truncate(decision.title, 44)}`,
      template: isHigh ? 'red' : 'orange',
      markdown: lines.join('\n'),
      buttons,
      note: '点击按钮立即生效（连续拍板多条时会自动合并进队列）· 如需自定义指示请回 OrgDeck 看板',
    }));
  }

  async #pushDispatchApprovalCard({ runId, agentName, promptSummary, trail = [] }) {
    const lines = [
      `**目标角色**：${agentName || '角色'}`,
      `**派发内容**：\n${truncate(promptSummary || '（无摘要）', 800)}`,
    ];
    if (trail.length) {
      lines.push('', '**各级主管意见**：');
      for (const step of trail) {
        lines.push(`- ${step.from_name || '主管'}：${step.note}`);
      }
    }
    await this.#api.sendCard(this.#config.allowedOpenId, buildCard({
      title: `🔔 待你批准派发 · ${agentName || '角色'}`,
      template: 'orange',
      markdown: lines.join('\n'),
      buttons: [
        { label: '✓ 批准放行', type: 'primary', value: { orgdeckAction: 'approve_run', id: runId } },
        { label: '✕ 驳回', type: 'danger', value: { orgdeckAction: 'reject_run', id: runId } },
      ],
      note: '点击按钮立即生效 · OrgDeck',
    }));
  }

  async #pushInteractionCard(info) {
    const params = info.params ?? {};
    const detailText = params.command
      ? `\`${params.command}\``
      : (params.message || params.reason || JSON.stringify(params).slice(0, 600));
    const lines = [
      `**发起角色**：${info.agent_name || '角色'} (${info.agent_engine || ''})`,
      `**请求类型**：\`${info.kind}\``,
      `**详情**：${truncate(detailText, 800)}`,
    ];
    if (Array.isArray(info.escalation_trail) && info.escalation_trail.length) {
      lines.push('', '**上级升级意见**：');
      for (const step of info.escalation_trail) {
        lines.push(`- ${step.from_name || '上级'}：${step.note}`);
      }
    }

    const buttons = [];
    if (info.kind === 'command_approval' || info.kind === 'file_approval') {
      buttons.push(
        { label: '✓ 允许本次', type: 'primary', value: { orgdeckAction: 'respond_interaction', id: info.id, response: { decision: 'accept' } } },
        { label: '✓ 本会话放行', type: 'default', value: { orgdeckAction: 'respond_interaction', id: info.id, response: { decision: 'acceptForSession' } } },
        { label: '✕ 拒绝', type: 'danger', value: { orgdeckAction: 'respond_interaction', id: info.id, response: { decision: 'decline' } } },
      );
    } else if (info.kind === 'permissions_approval') {
      buttons.push(
        { label: '✓ 允许本会话', type: 'primary', value: { orgdeckAction: 'respond_interaction', id: info.id, response: { accept: true, scope: 'session' } } },
        { label: '✕ 拒绝', type: 'danger', value: { orgdeckAction: 'respond_interaction', id: info.id, response: { accept: false, scope: 'turn' } } },
      );
    } else if (info.kind === 'mcp_elicitation' && !params.url && !params.requestedSchema?.properties) {
      buttons.push(
        { label: '✓ 确认继续', type: 'primary', value: { orgdeckAction: 'respond_interaction', id: info.id, response: { action: 'accept', content: null } } },
      );
      if (Array.isArray(params._meta?.persist) && params._meta.persist.includes('session')) {
        buttons.push(
          { label: '✓ 本会话放行', type: 'default', value: { orgdeckAction: 'respond_interaction', id: info.id, response: { action: 'accept', content: null, _meta: { persist: 'session' } } } },
        );
      }
      buttons.push(
        { label: '✕ 拒绝', type: 'danger', value: { orgdeckAction: 'respond_interaction', id: info.id, response: { action: 'decline' } } },
      );
    } else {
      lines.push('\n> 此请求需要填写自定义内容或授权链接，请回 OrgDeck 控制台处理。');
    }

    await this.#api.sendCard(this.#config.allowedOpenId, buildCard({
      title: `🔔 待你确认 · ${info.agent_name || '角色'}`,
      template: 'orange',
      markdown: lines.join('\n'),
      buttons,
      note: '点击按钮立即生效 · OrgDeck',
    }));
  }

  async #handleCardAction(payload) {
    const operatorOpenId = payload?.event?.operator?.open_id ?? payload?.operator?.open_id;
    if (!this.#config.allowedOpenId || operatorOpenId !== this.#config.allowedOpenId) {
      return { toast: { type: 'error', content: '无权操作此 OrgDeck 卡片' } };
    }
    const value = payload?.event?.action?.value ?? payload?.action?.value;
    if (!value || typeof value !== 'object') {
      return { toast: { type: 'error', content: '无效的卡片操作参数' } };
    }

    const { orgdeckAction, id, response } = value;
    try {
      let summary = '';
      if (orgdeckAction === 'approve_run') {
        this.#scheduler.approveRun(id, '老板通过飞书卡片批准');
        summary = '已批准放行';
      } else if (orgdeckAction === 'reject_run') {
        this.#coordinator.reject(id, '老板通过飞书卡片驳回');
        summary = '已驳回';
      } else if (orgdeckAction === 'respond_interaction') {
        this.#scheduler.respondInteraction(id, response);
        const declined = response?.decision === 'decline' || response?.action === 'decline' || response?.accept === false;
        summary = declined ? '已拒绝请求' : '已放行继续执行';
      } else if (orgdeckAction === 'decide_decision') {
        if (!this.#decisions?.decide) throw new Error('当前实例未启用拍板服务');
        const choice = typeof value.choice === 'string' ? value.choice.trim() : '';
        if (!choice) throw new Error('缺少拍板选项');
        const res = this.#decisions.decide(id, { choice, note: '老板通过飞书卡片拍板' });
        const queueSuffix = res.merged ? '（已自动合并进排队任务）' : (res.queued ? '（已排入总经理队列）' : '');
        summary = `已拍板：${choice}${queueSuffix}`;
      } else if (orgdeckAction === 'cancel_decision') {
        if (!this.#decisions?.cancel) throw new Error('当前实例未启用拍板服务');
        this.#decisions.cancel(id, { reason: '老板通过飞书卡片忽略关闭' });
        summary = '已忽略关闭该拍板事项';
      } else {
        return { toast: { type: 'error', content: '不支持的操作类型' } };
      }
      return {
        toast: { type: 'success', content: summary },
        card: {
          type: 'raw',
          data: buildCard({
            title: `✅ ${summary}`,
            template: 'green',
            markdown: `处理完成（${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}）。`,
            note: 'OrgDeck 飞书审批回执',
          }),
        },
      };
    } catch (error) {
      return { toast: { type: 'error', content: error.message || '处理失败（可能已在网页端处理）' } };
    }
  }

  async #onRunFinished(run) {
    if (!this.#config.enabled || !this.#config.allowedOpenId || !this.#api) return;
    if (run.source === 'approval' || run.source === 'handoff') return;
    const wasFeishu = this.#feishuInitiatedRuns.delete(run.id);
    const agent = this.#db.getAgent(run.agent_id);
    if (!agent) return;

    const dur = run.started_at && run.finished_at
      ? formatDuration(Date.parse(run.finished_at) - Date.parse(run.started_at))
      : '';
    const tok = formatTokens(run.total_tokens);
    const metaLine = [agent.engine, dur, tok].filter(Boolean).join(' · ');

    if (run.status === 'failed') {
      await this.#api.sendCard(this.#config.allowedOpenId, buildCard({
        title: `🚨 执行异常 · ${agent.name}`,
        template: 'red',
        markdown: `**错误信息**：\n\`\`\`\n${truncate(run.error_message || '未知错误', 1200)}\n\`\`\``,
        note: metaLine || 'OrgDeck 异常告警',
      }));
      return;
    }

    if (run.status !== 'completed') return;
    if (run.source === 'compact' && !wasFeishu) return;
    const shouldNotify = agent.role === 'gm' || wasFeishu || this.#config.notifyAllAgents;
    if (!shouldNotify) return;

    await this.#api.sendCard(this.#config.allowedOpenId, buildCard({
      title: `💬 ${agent.name} · 回复完成`,
      template: agent.role === 'gm' ? 'blue' : 'wathet',
      markdown: truncate(run.final_text || '（本轮已完成，无文本输出）', 3500),
      note: metaLine || 'OrgDeck',
    }));
  }
}
