import { FlowCanvas, formatElapsed, formatTokens } from './canvas.js';
import { extractLocalFileLinks, renderMarkdown } from './markdown.js';
import { buildTurnTimeline, extractRunDiagnostics, findBlobRefs, formatShortDuration, formatTabStatus, formatToolInput, formatToolOutput, isCommandTool, isTerminalRunStatus, resolveRunStatus, summarizeToolStatus, summarizeToolTitle } from './trace-utils.js';

const $ = id => document.getElementById(id);
const fields = ['model', 'effort', 'service_tier', 'permission_mode'];
const defaultEfforts = ['low', 'medium', 'high', 'xhigh', 'max'];
const imageTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const maxImageSize = 15 * 1024 * 1024;
const roleNames = { gm: '总经理', manager: '项目主管', worker: '员工' };
const roleShort = { gm: '总', manager: '管', worker: '工' };
const agentStates = { idle: '空闲', running: '运行中', stopping: '停止中', error: '异常' };
const runStates = {
  queued: '排队中', running: '运行中', completed: '已完成', failed: '失败', stopped: '已停止',
  pending_approval: '待审批', rejected: '已驳回',
};
const runSources = { user: '人工', gm: '总经理派发', manager: '主管派发', callback: '自动汇报', cron: '定时任务', approval: '逐级审批', handoff: '压缩换班', compact: '原生压缩', system: '系统' };
const nativeCompactEngines = new Set(['agy', 'codex', 'claude']);
const sessionModeLabels = { ephemeral: '独立临时', fresh: '全新会话', handoff: '换班交接', continue: '沿用会话' };

let allAgents = [];
let agents = [];
let activeChatId = null;
let listing = 0;
let historyVersion = 0;
let historyFrame;
const CHAT_PAGE_SIZE = 15;
const AUTO_TRACE_RECENT_COUNT = 4;
let runs = new Map();
let events = new Map();
let runEventRevs = new Map();
let historyHasMore = false;
let historyLoadingMore = false;
let historyScrollPreserve = null;
let loadedEventsRuns = new Set();
let loadingEventsRuns = new Set();
let autoOpenTraceRuns = new Set();
let chatSourceFilter = 'all';
let chatTopics = [];
let activeTopicId = null;
let showResolvedTopics = false;
let editing;
let sending = false;
let pendingMessage;
let replyTarget = null;
let engineOptions = {};
let sshHosts = [];
let draftImages = [];
let activityTab = 'all';
let activityItems = [];
let activityHasMore = false;
let activityLoadingMore = false;
const activityPageSize = 20;
const activityLoadedTabs = new Set();
let approvalItems = [];
let interactionItems = [];
let decisionItems = [];
let scheduleItems = [];
let quotaData = null;
let quotaRange = 'today';
let quotaLoading = false;
let quotaError = null;
let quotaVersion = 0;
let editingScheduleId = null;
let handoffAgentId = null;
let savingAgent = false;
let savingSchedule = false;
const retryingRuns = new Map();
const expandedApprovals = new Set();
const liveRunProgress = new Map(); // Map<agentId, Map<runId, { runId, stepCount, note }>>
const renderedTurnCache = new Map(); // Map<runId, { sig, node }>
let agentsRefreshTimer = null;
let chatStream = null;
let chatStreamAgentId = null;

function generateId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') crypto.getRandomValues(bytes);
  else for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
let platformSettings = null;
let platformRuntime = null;
let engineVersions = [];
let upgradeLogs = new Map();
let settingsTab = 'engines';
let keyProxyData = null;
let keyProxyDraft = null;
let keyProxyProvider = 'opencode-go';
let keyProxyDirty = false;
let keyProxyFetchedModels = [];
let keyProxySelectedFetched = new Set();

const keyProxyPresets = [
  { id: 'openrouter', displayName: 'OpenRouter', protocol: 'openai-compatible', upstreamBaseUrl: 'https://openrouter.ai/api/v1' },
  {
    id: 'deepseek', displayName: 'DeepSeek 官方', protocol: 'openai-compatible', upstreamBaseUrl: 'https://api.deepseek.com/v1',
    models: [{ id: 'deepseek-chat', label: 'DeepSeek Chat' }, { id: 'deepseek-reasoner', label: 'DeepSeek Reasoner' }],
  },
  { id: 'siliconflow', displayName: '硅基流动', protocol: 'openai-compatible', upstreamBaseUrl: 'https://api.siliconflow.cn/v1' },
  { id: 'volcengine', displayName: '火山方舟', protocol: 'openai-compatible', upstreamBaseUrl: 'https://ark.cn-beijing.volces.com/api/v3' },
  { id: 'dashscope', displayName: '阿里百炼', protocol: 'openai-compatible', upstreamBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' },
  { id: 'claude-relay', displayName: 'Anthropic 中转站', protocol: 'anthropic', upstreamBaseUrl: 'https://your-relay.example.com/v1' },
  { id: 'openai-relay', displayName: 'OpenAI 中转站', protocol: 'openai-compatible', upstreamBaseUrl: 'https://your-relay.example.com/v1' },
];
let feishuData = null;
let feishuDirty = false;
let feishuPollTimer = null;
let remoteData = null;
let remoteDirty = false;
let remotePollTimer = null;
let mobileMode = 'team'; // 'team' | 'canvas'
let activeDirInput = null;
let activityVersion = 0;
let settingsFormDirty = false;
let historyDeferred = false;
const draftApprovalReasons = new Map();
const draftInteractionValues = new Map();
const draftDecisionNotes = new Map();
const draftDecisionChoices = new Map();
const liveSessionIds = new Map();
const expandedPrompts = new Set();

const interactionLabels = {
  command_approval: '命令执行审批',
  file_approval: '文件修改审批',
  permissions_approval: '权限提升申请',
  mcp_elicitation: '外部连接器 / MCP 确认',
  user_input: 'Agent 提问待回复',
  acp_permission: 'Agy 工具权限审批',
  claude_permission: 'Claude 工具权限审批',
};

let dialogEngine;
let dialogDrafts;
let dialogExtra;
let directoryVersion = 0;
let directoryListing;
let nativeRequest;

async function api(path, method = 'GET', body, signal) {
  const res = await fetch('/api' + path, {
    method, signal,
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  if (res.status === 204) return;
  const data = await res.json();
  if (res.status === 401) {
    location.replace('/login');
    throw new Error(data.message || '登录状态已失效，请重新验证');
  }
  if (!res.ok) throw new Error(data.message);
  return data;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function report(error, area = 'notice', tone = 'error') {
  const box = $(area);
  if (!box) return;
  box.textContent = error?.message ?? '';
  box.dataset.tone = tone;
}

function notifyGlobal(message, tone = 'error') {
  const toast = $('global-notice');
  toast.textContent = message;
  toast.dataset.tone = tone;
  clearTimeout(notifyGlobal.timer);
  try {
    if (toast.matches(':popover-open')) toast.hidePopover?.();
    if (message) toast.showPopover?.();
  } catch { /* ignore if popover API unavailable */ }
  notifyGlobal.timer = setTimeout(() => {
    toast.textContent = '';
    try { if (toast.matches(':popover-open')) toast.hidePopover?.(); } catch { /* ignore */ }
  }, 5500);
}

function captureFocusState(container) {
  const active = document.activeElement;
  if (!active || !container.contains(active) || !active.dataset?.draftKey) return null;
  return {
    key: active.dataset.draftKey,
    start: typeof active.selectionStart === 'number' ? active.selectionStart : null,
    end: typeof active.selectionEnd === 'number' ? active.selectionEnd : null,
  };
}

function restoreFocusState(container, state) {
  if (!state?.key) return;
  const escaped = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(state.key) : state.key.replace(/"/g, '\\"');
  const next = container.querySelector(`[data-draft-key="${escaped}"]`);
  if (!next) return;
  next.focus({ preventScroll: true });
  if (state.start !== null && state.end !== null && typeof next.setSelectionRange === 'function') {
    try { next.setSelectionRange(state.start, state.end); } catch { /* ignore */ }
  }
}

function bindDraftInput(input, draftMap, key, defaultValue = '') {
  input.dataset.draftKey = key;
  input.value = draftMap.has(key) ? draftMap.get(key) : defaultValue;
  input.addEventListener('input', () => draftMap.set(key, input.value));
}

function clearInteractionDrafts(interactionId) {
  const prefix = interactionId + ':';
  for (const key of draftInteractionValues.keys()) {
    if (key.startsWith(prefix)) draftInteractionValues.delete(key);
  }
}

function parseTrail(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch { return []; }
}

function buildEscalationTrail(trail) {
  if (!trail?.length) return null;
  const box = el('div', 'escalation-trail');
  box.append(el('div', 'escalation-trail-title', '逐级审批意见链'));
  for (const step of trail) {
    const row = el('div', 'escalation-step');
    const who = step.from_name || roleNames[step.from_role] || '上级';
    row.append(el('strong', '', '↳ ' + who + '：'));
    if (step.auto) row.append(el('span', 'escalation-auto-tag', '自动升级'));
    row.append(el('span', '', step.note || step.reason || '已向上升级'));
    box.append(row);
  }
  return box;
}

const uploadMetaCache = new Map();
const imageIdPattern = /\.(png|jpg|webp|gif)$/i;

function formatFileSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes >= 1048576) return (bytes / 1048576).toFixed(1) + ' MB';
  if (bytes >= 1024) return Math.max(1, Math.round(bytes / 1024)) + ' KB';
  return bytes + ' B';
}

function fileExtBadge(nameOrId) {
  const m = String(nameOrId || '').match(/\.([a-z0-9]{1,8})$/i);
  return (m ? m[1] : 'FILE').toUpperCase();
}

function buildImageThumbs(ids) {
  const imgRow = el('div', 'images sent-images');
  ids.forEach((id, index) => {
    const url = '/api/uploads/' + encodeURIComponent(id);
    if (imageIdPattern.test(id)) {
      const btn = el('button', 'thumb-btn');
      btn.type = 'button';
      btn.title = '点击查看大图';
      btn.onclick = () => openLightbox(url);
      const img = el('img');
      img.src = url;
      img.alt = '附图 ' + (index + 1);
      btn.append(img);
      imgRow.append(btn);
      return;
    }

    const link = el('a', 'file-chip');
    link.href = url;
    link.download = '';
    const extEl = el('span', 'file-chip-ext', fileExtBadge(id));
    const info = el('span', 'file-chip-info');
    const cached = uploadMetaCache.get(id);
    const nameEl = el('span', 'file-chip-name', cached?.name || id);
    const sizeEl = el('span', 'file-chip-size', cached ? formatFileSize(cached.size) : '点击下载');
    link.title = (cached?.name || id) + '（点击下载）';
    info.append(nameEl, sizeEl);
    link.append(extEl, info);
    imgRow.append(link);

    if (!cached) {
      api('/uploads/' + encodeURIComponent(id) + '?meta=1').then(meta => {
        if (!meta?.name) return;
        uploadMetaCache.set(id, meta);
        extEl.textContent = fileExtBadge(meta.name);
        nameEl.textContent = meta.name;
        sizeEl.textContent = formatFileSize(meta.size);
        link.title = `${meta.name} (${formatFileSize(meta.size)}) · 点击下载`;
      }).catch(() => {});
    }
  });
  return imgRow;
}

function currentAgent() {
  return allAgents.find(a => a.id === activeChatId);
}

/* ---------- Flow Canvas Instance ---------- */
const canvas = new FlowCanvas($('canvas-viewport'), {
  onOpenChat: agentId => openChatModal(agentId),
  onEditAgent: agent => showDialog(agent),
  onAddSubordinate: parent => showDialog(null, parent),
  onOpenApprovals: () => openActivityDrawer('approvals'),
  onOpenSchedules: () => openActivityDrawer('schedules'),
  onReparent: async (child, boss) => {
    const syncReport = Boolean(child.auto_report_to && child.auto_report_to === child.parent_agent_id);
    const patch = { parent_agent_id: boss.id, ...(syncReport ? { auto_report_to: boss.id } : {}) };
    try {
      await api('/agents/' + child.id, 'PATCH', patch);
      await loadAgents();
      canvas.triggerSignal(boss.id, child.id, 'dispatch');
      notifyGlobal(`已将「${child.name}」改挂到「${boss.name}」${syncReport ? '（并同步自动汇报对象）' : ''}`, 'success');
    } catch (error) {
      notifyGlobal(error.message);
    }
  },
  onStopAgent: async agent => {
    try { await api('/agents/' + agent.id + '/stop', 'POST'); }
    catch (error) { notifyGlobal(error.message); }
  },
  onClearError: agent => clearAgentError(agent),
});

async function clearAgentError(agent) {
  if (!agent) return;
  try {
    await api('/agents/' + agent.id, 'PATCH', { clearError: true });
    await loadAgents();
    notifyGlobal(`已将「${agent.name}」复位为空闲`, 'info');
  } catch (error) {
    notifyGlobal(error.message);
  }
}

$('zoom-in').onclick = () => canvas.zoomBy(1.18);
$('zoom-out').onclick = () => canvas.zoomBy(1 / 1.18);
$('fit-view').onclick = () => canvas.fitView(true);
$('auto-layout').onclick = () => canvas.autoLayout();

/* ---------- Engine Options & Smart Agy Effort Coupling ---------- */
function bundledAgyEffort(engine, model) {
  if (engine !== 'agy' || typeof model !== 'string') return null;
  const match = model.trim().match(/-(low|medium|high|xhigh|max)$/i);
  return match ? match[1].toLowerCase() : null;
}

function setChoices(select, options, value = '', empty = '默认') {
  select.replaceChildren(new Option(empty, ''));
  for (const { id, label } of options) select.add(new Option(label, id));
  if (value && !options.some(option => option.id === value)) select.add(new Option(value, value));
  select.value = value;
}

function renderSettings(control, engine, values, force = true, isChatBar = false) {
  const options = engineOptions[engine];
  const { model, effort, service_tier, permission_mode } = values;
  const canEdit = key => force || document.activeElement !== control(key);

  if (canEdit('model')) setChoices(control('model'), options?.models ?? [], model ?? '');

  const activeModel = canEdit('model') ? (model ?? '') : control('model').value;
  const bundledEffort = bundledAgyEffort(engine, activeModel);
  const effortSelect = control('effort');
  effortSelect.disabled = Boolean(bundledEffort);
  if (isChatBar) $('effort-wrap').classList.toggle('disabled-item', Boolean(bundledEffort));

  if (bundledEffort) {
    setChoices(effortSelect, [], '', '随模型 (' + bundledEffort + ')');
  } else if (canEdit('effort')) {
    const efforts = options?.efforts ?? defaultEfforts;
    setChoices(effortSelect, efforts.map(id => ({ id, label: id })), effort ?? '');
  }

  const supportsTier = options?.supportsServiceTier ?? (engine === 'codex');
  const speed = control('service_tier');
  speed.disabled = !supportsTier;
  if (isChatBar) $('speed-wrap').classList.toggle('disabled-item', !supportsTier);

  if (!supportsTier) {
    setChoices(speed, [], '', '仅 Codex 支持');
  } else if (canEdit('service_tier')) {
    const tiers = options?.serviceTiers ?? [{ id: 'fast', label: 'fast' }, { id: 'ultrafast', label: 'ultrafast' }];
    setChoices(speed, tiers, tiers.some(tier => tier.id === service_tier) ? service_tier : '');
  }

  if (canEdit('permission_mode')) control('permission_mode').value = permission_mode ?? 'auto';
}

async function loadEngineOptions(refresh = false) {
  const button = $('refresh-models');
  button.disabled = true;
  button.classList.add('spinning');
  try {
    engineOptions = await api('/engines/options' + (refresh ? '?refresh=1' : ''));
    if (currentAgent() && $('chat-dialog').open) renderSettings($, currentAgent().engine, currentAgent(), true, true);
    if ($('agent-dialog').open) {
      const form = $('agent-form');
      renderSettings(key => form.elements[key], form.elements.engine.value, dialogValues(form));
    }
  } finally {
    button.disabled = false;
    button.classList.remove('spinning');
  }
}

let unseenCompleted = 0;
let lastTabCounts = { pending: 0, errors: 0, running: 0 };
let baseFaviconSvg = null;
let lastTabBadgeColor = undefined;

function applyTabFavicon(badgeColor) {
  if (badgeColor === lastTabBadgeColor) return;
  lastTabBadgeColor = badgeColor;
  const link = document.querySelector('link[rel="icon"]');
  if (!link) return;
  if (!badgeColor) {
    link.href = '/favicon.svg';
    return;
  }
  const renderWithBadge = svg => {
    if (lastTabBadgeColor !== badgeColor) return;
    const dot = `<circle cx="51" cy="13" r="10.5" fill="${badgeColor}" stroke="#0b1020" stroke-width="3.2"/>`;
    link.href = 'data:image/svg+xml,' + encodeURIComponent(svg.replace('</svg>', dot + '</svg>'));
  };
  if (baseFaviconSvg) {
    renderWithBadge(baseFaviconSvg);
  } else {
    fetch('/favicon.svg').then(r => (r.ok ? r.text() : null)).then(svg => {
      if (!svg) return;
      baseFaviconSvg = svg;
      renderWithBadge(svg);
    }).catch(() => {});
  }
}

function updateTabStatus(counts = lastTabCounts) {
  lastTabCounts = counts;
  const { title, badgeColor } = formatTabStatus({ ...counts, unseenCompleted });
  if (document.title !== title) document.title = title;
  applyTabFavicon(badgeColor);
}

function clearUnseenCompletedIfVisible() {
  if (!document.hidden && document.hasFocus() && unseenCompleted > 0) {
    unseenCompleted = 0;
    updateTabStatus();
  }
}
document.addEventListener('visibilitychange', clearUnseenCompletedIfVisible);
window.addEventListener('focus', clearUnseenCompletedIfVisible);

/* ---------- Agents & HUD Rendering ---------- */
function renderOverview() {
  const total = agents.length;
  const running = allAgents.filter(a => ['running', 'stopping'].includes(a.status)).length;
  const queued = allAgents.reduce((sum, a) => sum + (a.queued_runs ?? 0), 0);
  const errors = allAgents.filter(a => a.status === 'error' && !a.archived).length;
  const pending = allAgents.reduce(
    (sum, a) => sum + (a.pending_approvals ?? 0) + (a.pending_interactions ?? 0) + (a.pending_decisions ?? 0),
    0
  );
  updateTabStatus({ pending, errors, running });
  const activeSchedules = allAgents.reduce((sum, a) => sum + (a.active_schedules ?? 0), 0);
  const totalTok = allAgents.reduce((sum, a) => sum + (a.total_tokens ?? 0), 0);
  const inputTok = allAgents.reduce((sum, a) => sum + (a.input_tokens ?? 0), 0);
  const outputTok = allAgents.reduce((sum, a) => sum + (a.output_tokens ?? 0), 0);
  const box = $('overview');

  const totalPill = el('button', 'hud-stat is-clickable');
  totalPill.type = 'button';
  totalPill.title = '查看全部节点列表并定位或打开对话';
  totalPill.append(el('span', '', '节点'), el('strong', '', String(total)));
  totalPill.onclick = () => openSearchDialog('all');

  const runPill = el('button', 'hud-stat is-clickable' + (running ? ' is-running' : ''));
  runPill.type = 'button';
  runPill.title = '查看当前运行中的节点';
  runPill.append(el('span', '', '运行中'), el('strong', '', String(running)));
  runPill.onclick = () => openSearchDialog('running');

  const errPill = el('button', 'hud-stat is-clickable' + (errors ? ' is-error' : ''));
  errPill.type = 'button';
  errPill.title = '查看当前异常节点';
  errPill.append(el('span', '', '异常'), el('strong', '', String(errors)));
  errPill.onclick = () => openSearchDialog('error');

  const items = [totalPill, runPill];
  if (queued > 0) {
    const qPill = el('button', 'hud-stat is-clickable is-queued');
    qPill.type = 'button';
    qPill.title = '查看当前有排队任务的节点';
    qPill.append(el('span', '', '排队'), el('strong', '', String(queued)));
    qPill.onclick = () => openSearchDialog('queued');
    items.push(qPill);
  }
  items.push(errPill);
  if (totalTok > 0) {
    const tokPill = el('span', 'hud-stat is-tokens');
    tokPill.title = `全公司累计 Token：${totalTok.toLocaleString()}（输入 ${inputTok.toLocaleString()} / 输出 ${outputTok.toLocaleString()}）`;
    tokPill.append(el('span', '', 'Token'), el('strong', '', formatTokens(totalTok)));
    items.push(tokPill);
  }
  if (pending > 0) {
    const apprPill = el('button', 'hud-stat is-approval');
    apprPill.type = 'button';
    apprPill.append(el('span', '', '待审批'), el('strong', '', String(pending)));
    apprPill.onclick = () => openActivityDrawer('approvals');
    items.push(apprPill);
  }
  box.replaceChildren(...items);
  syncTimerLoop(running > 0);

  const stopAllBtn = $('stop-all');
  const activeTotal = running + queued;
  stopAllBtn.disabled = activeTotal === 0;
  stopAllBtn.classList.toggle('is-armed', activeTotal > 0);
  stopAllBtn.title = activeTotal > 0
    ? `一键急停（当前 ${running} 个运行中，${queued} 个排队中）`
    : '当前没有运行中或排队中的任务';

  const navBadge = $('activity-badge');
  navBadge.hidden = pending === 0;
  navBadge.textContent = String(pending);
  const mobileBadge = $('mnav-activity-badge');
  if (mobileBadge) {
    mobileBadge.hidden = pending === 0;
    mobileBadge.textContent = String(pending);
  }
  const tabCount = $('drawer-approval-count');
  tabCount.hidden = pending === 0;
  tabCount.textContent = String(pending);

  const schedBadge = $('schedule-badge');
  schedBadge.hidden = activeSchedules === 0;
  schedBadge.textContent = String(activeSchedules);
  const schedTabCount = $('drawer-schedule-count');
  schedTabCount.hidden = activeSchedules === 0;
  schedTabCount.textContent = String(activeSchedules);

  if ($('search-dialog')?.open) {
    renderSearchFilters();
    renderSearchResults();
  }
}

async function loadAgents() {
  const version = ++listing;
  const [result, interactions] = await Promise.all([
    api('/agents?includeArchived=1'),
    api('/interactions').catch(() => []),
  ]);
  if (version !== listing) return;
  allAgents = result;
  interactionItems = Array.isArray(interactions) ? interactions : [];
  agents = $('show-archived').checked ? allAgents : allAgents.filter(a => !a.archived);
  renderOverview();
  canvas.setAgents(agents);
  renderMobileTeamList();
  if (activeChatId && $('chat-dialog').open) {
    if (!currentAgent()) closeChatModal();
    else {
      renderChatHeader(false);
      scheduleHistory();
    }
  }
}

function setChatConfigDrawerOpen(open) {
  const drawer = $('chat-config-drawer');
  const btn = $('toggle-chat-config');
  if (drawer) drawer.hidden = !open;
  if (btn) btn.classList.toggle('is-open', open);
}

function scheduleLoadAgents(delayMs = 120) {
  if (agentsRefreshTimer) return;
  agentsRefreshTimer = setTimeout(() => {
    agentsRefreshTimer = null;
    loadAgents().catch(err => notifyGlobal(err.message));
  }, delayMs);
}

function closeChatStream() {
  if (chatStream) {
    try { chatStream.close(); } catch { /* ignore */ }
    chatStream = null;
    chatStreamAgentId = null;
  }
}

function openChatStream(agentId) {
  if (!agentId) return closeChatStream();
  if (chatStream && chatStreamAgentId === agentId) return;
  closeChatStream();
  chatStreamAgentId = agentId;
  let connectedOnce = false;
  const sub = new EventSource('/api/events?agentId=' + encodeURIComponent(agentId));
  sub.onopen = () => {
    if (chatStream !== sub || agentId !== activeChatId || !$('chat-dialog').open) return;
    if (connectedOnce) loadHistory().catch(report);
    connectedOnce = true;
  };
  sub.onmessage = ({ data }) => {
    if (chatStream !== sub || agentId !== activeChatId || !$('chat-dialog').open) return;
    const event = JSON.parse(data);
    handleChatStreamEvent(event);
  };
  chatStream = sub;
}

/* ---------- Chat Modal ---------- */
function openChatModal(agentId) {
  if (activeChatId !== agentId) {
    $('prompt').value = '';
    autoResizePrompt();
    removeDraftImages(draftImages);
    runs = new Map();
    events = new Map();
    runEventRevs = new Map();
    renderedTurnCache.clear();
    historyHasMore = false;
    historyLoadingMore = false;
    historyScrollPreserve = null;
    loadedEventsRuns = new Set();
    loadingEventsRuns = new Set();
    autoOpenTraceRuns = new Set();
    chatSourceFilter = 'all';
    chatTopics = [];
    activeTopicId = null;
    showResolvedTopics = false;
    setChatConfigDrawerOpen(false);
    closeChatSearch();
    clearReplyTarget();
  }
  activeChatId = agentId;
  report();
  renderChatHeader(true);
  renderChatToolbar();
  renderHistory();
  if (!$('chat-dialog').open) $('chat-dialog').showModal();
  openChatStream(agentId);
  scheduleLoadAgents();
  loadTopics().catch(() => {});
  loadHistory().catch(report);
}

function bindBackdropClose(dialog, onClose = () => dialog.close()) {
  let pressedOnBackdrop = false;
  dialog.addEventListener('pointerdown', event => {
    pressedOnBackdrop = event.target === dialog;
  });
  dialog.addEventListener('click', event => {
    const shouldClose = pressedOnBackdrop && event.target === dialog;
    pressedOnBackdrop = false;
    if (shouldClose) onClose();
  });
}

function closeChatModal() {
  closeChatStream();
  if ($('chat-dialog').open) $('chat-dialog').close();
}

$('chat-dialog').addEventListener('close', closeChatStream);
$('close-chat').onclick = closeChatModal;
bindBackdropClose($('chat-dialog'), closeChatModal);

function renderChatHeader(force = false) {
  const agent = currentAgent();
  if (!agent) return;
  $('agent-name').textContent = agent.name;
  $('agent-directory').textContent = agent.cwd;
  const identity = $('agent-identity');
  if (identity) identity.title = `${agent.name} · ${agent.cwd}`;

  const avatar = $('agent-avatar');
  avatar.dataset.role = agent.role;
  avatar.textContent = roleShort[agent.role] ?? '角';

  const roleBadge = $('agent-role-badge');
  const roleLabel = roleNames[agent.role] ?? agent.role;
  roleBadge.textContent = roleLabel;
  roleBadge.dataset.role = agent.role;
  roleBadge.hidden = agent.name.trim() === roleLabel;

  const engBadge = $('agent-engine-badge');
  engBadge.textContent = agent.engine;
  engBadge.dataset.engine = agent.engine;

  const statusPill = $('agent-status-pill');
  const busy = agent.status === 'running' || agent.status === 'stopping';
  const baseStatus = agentStates[agent.status] ?? agent.status;
  statusPill.textContent = (busy && agent.active_started_at) ? baseStatus + ' · ' + formatElapsed(agent.active_started_at) : baseStatus;
  statusPill.dataset.state = agent.status;
  const clearErrBtn = $('clear-agent-error');
  if (clearErrBtn) clearErrBtn.hidden = agent.status !== 'error';
  $('stop').hidden = !busy;
  $('stop').disabled = agent.status === 'stopping';
  const canSteer = Boolean(agent.can_steer && !agent.archived);
  const steerActive = canSteer && !$('queue').checked;
  const canInterruptSend = Boolean(agent.status === 'running' && !steerActive && !agent.archived);
  const willQueue = busy && !steerActive;
  $('steer').hidden = !steerActive;
  $('steer').disabled = sending;
  const interruptBtn = $('interrupt-send');
  if (interruptBtn) {
    interruptBtn.hidden = !canInterruptSend;
    interruptBtn.disabled = sending;
  }
  $('send').hidden = steerActive;
  $('send').disabled = sending || Boolean(agent.archived);
  const sendLabel = $('send').querySelector('span');
  if (sendLabel) sendLabel.textContent = willQueue ? '加入队列' : '发送';
  $('prompt').placeholder = canSteer
    ? '运行中 · 输入补充指令按 Ctrl+Enter 实时插话纠偏，或勾选「忙时排队」排入下一轮…'
    : (busy
        ? '角色运行中 · 点「加入队列」等待本轮结束，或点「打断并发送」立即中止当前步骤并改派…'
        : '输入指令或消息… 支持 Ctrl+V 粘贴截图、拖拽文件或图片');

  const liveSession = liveSessionIds.get(agent.id);
  const displaySessionId = agent.session_id || (busy ? liveSession?.sessionId : null);
  $('session-id').textContent = displaySessionId || '尚未建立';
  $('session-id').title = displaySessionId || '';
  $('copy-session').disabled = !displaySessionId;
  const compactSupported = nativeCompactEngines.has(agent.engine);
  const compactBtn = $('compact-session');
  if (compactBtn) {
    compactBtn.disabled = !compactSupported || !agent.session_id || busy || Boolean(agent.archived);
    compactBtn.title = compactSupported
      ? `调用 ${agent.engine} 原生上下文压缩（原地折叠历史，保留当前会话）`
      : `当前引擎（${agent.engine}）暂不支持 CLI 原生压缩，请使用「换班」`;
  }
  $('handoff-session').disabled = !agent.session_id || busy || Boolean(agent.archived);
  $('reset-session').disabled = !agent.session_id || busy;

  const healthEl = $('session-health');
  const turns = agent.session_turns ?? 0;
  const inTok = agent.session_input_tokens ?? 0;
  const ctxWin = agent.session_context_window ?? 0;
  if (agent.session_id && (turns > 0 || inTok > 0)) {
    const maxTok = platformSettings?.auto_handoff_tokens ?? 0;
    const maxTurns = platformSettings?.auto_handoff_turns ?? 0;
    const tokRatio = maxTok > 0 ? inTok / maxTok : (ctxWin > 0 ? inTok / ctxWin : 0);
    const turnRatio = maxTurns > 0 ? turns / maxTurns : 0;
    const ratio = Math.max(tokRatio, turnRatio);
    const overAutoLimit = (maxTok > 0 && inTok >= maxTok) || (maxTurns > 0 && turns >= maxTurns);
    const highRatio = maxTok > 0 || maxTurns > 0 ? 1 : 0.85;
    const warnRatio = maxTok > 0 || maxTurns > 0 ? 0.7 : 0.65;
    healthEl.hidden = false;
    healthEl.dataset.level = overAutoLimit || ratio >= highRatio ? 'high' : ratio >= warnRatio ? 'warn' : 'ok';
    const pct = ctxWin > 0 && inTok > 0 ? Math.round((inTok / ctxWin) * 100) : null;
    const tokText = inTok > 0
      ? (ctxWin > 0 ? `${formatTokens(inTok)}/${formatTokens(ctxWin)} (${pct}%)` : formatTokens(inTok))
      : '';
    healthEl.textContent = (tokText ? tokText + ' · ' : '') + turns + '轮';
    const ctxDesc = ctxWin > 0
      ? `${inTok.toLocaleString()} / ${ctxWin.toLocaleString()} tok（${pct ?? 0}%）`
      : `${inTok.toLocaleString()} tok`;
    const limitDesc = maxTok > 0 || maxTurns > 0
      ? `自动换班阈值：${maxTok > 0 ? formatTokens(maxTok) + ' tok' : '不限'} / ${maxTurns > 0 ? maxTurns + '轮' : '不限'}`
      : '自动换班：已关闭（由原生 CLI 自动压缩）';
    healthEl.title = `当前会话上下文占用：${ctxDesc}，已运行 ${turns} 轮（${limitDesc}）`;
  } else {
    healthEl.hidden = true;
  }

  const viewHandoff = $('view-handoff');
  viewHandoff.classList.toggle('has-handoff', Boolean(agent.handoff_summary));
  viewHandoff.textContent = agent.handoff_pending ? '交接单·待注入' : '交接单';
  viewHandoff.title = agent.handoff_summary
    ? '点击查看或编辑工作交接单' + (agent.handoff_pending ? '（下一轮新会话将自动注入）' : '')
    : '点击查看或手动编写工作交接单';

  renderSettings($, agent.engine, agent, force, true);

  const summaryText = $('config-summary-text');
  const summaryDot = $('config-summary-dot');
  if (summaryText) {
    const modelSel = $('model');
    const selectedLabel = modelSel?.selectedOptions?.[0]?.textContent?.trim();
    const rawModel = (selectedLabel && selectedLabel !== '默认') ? selectedLabel : (agent.model || '默认模型');
    const shortModel = rawModel.replace(/^[^/]+\//, '').replace(/\s*\([^)]*\)\s*$/, '');
    const parts = [shortModel];
    if (!healthEl.hidden) {
      const pct = ctxWin > 0 && inTok > 0 ? Math.round((inTok / ctxWin) * 100) : null;
      if (pct != null) parts.push(`${pct}%`);
      if (turns > 0) parts.push(`${turns}轮`);
    }
    summaryText.textContent = parts.join(' · ');
  }
  if (summaryDot) {
    summaryDot.hidden = healthEl.hidden;
    if (!healthEl.hidden) summaryDot.dataset.level = healthEl.dataset.level || 'ok';
  }
}

/* ---------- History & Live Stream ---------- */
function remember(event) {
  if (!events.has(event.run_id)) events.set(event.run_id, new Map());
  events.get(event.run_id).set(event.id, event);
  runEventRevs.set(event.run_id, (runEventRevs.get(event.run_id) ?? 0) + 1);
}

function isFoldableRun(run, status = run.status) {
  return (run.session_mode === 'ephemeral' || run.source === 'approval') &&
    !['running', 'queued', 'pending_approval', 'failed'].includes(status);
}

function selectInitialEventRunIds(pageRows) {
  const ids = new Set();
  for (const run of pageRows) {
    if (run.status === 'running') ids.add(run.id);
  }
  let recentCount = 0;
  for (let i = pageRows.length - 1; i >= 0 && recentCount < AUTO_TRACE_RECENT_COUNT; i--) {
    const run = pageRows[i];
    if (isFoldableRun(run)) continue;
    recentCount++;
    if (!loadedEventsRuns.has(run.id) && (run.has_trace || run.status !== 'completed')) {
      ids.add(run.id);
    }
  }
  return [...ids];
}

function deriveLiveSessionForChat(agentId) {
  let derived = null;
  for (const run of runs.values()) {
    if (run.status !== 'running' || run.session_mode === 'ephemeral') continue;
    const runEvents = events.get(run.id);
    if (!runEvents) continue;
    for (const evt of runEvents.values()) {
      if (evt.type === 'session' && evt.payload?.sessionId) {
        derived = { runId: run.id, sessionId: evt.payload.sessionId };
      }
    }
  }
  if (derived) liveSessionIds.set(agentId, derived);
  else if (!runs.size || ![...runs.values()].some(r => r.status === 'running')) liveSessionIds.delete(agentId);
}

async function fetchRunsEvents(agentId, runIds, version = null) {
  if (!runIds.length) return;
  const results = await Promise.all(runIds.map(async id => ({ id, list: await api('/runs/' + id + '/events') })));
  if (activeChatId !== agentId || (version !== null && version !== historyVersion)) return;
  for (const { id, list } of results) {
    for (const event of list) remember(event);
    const run = runs.get(id);
    if (run && isTerminalRunStatus(run.status)) loadedEventsRuns.add(id);
  }
}

function buildRunsUrl(agentId, { limit, before } = {}) {
  const qs = new URLSearchParams();
  if (limit != null) qs.set('limit', String(limit));
  if (before) qs.set('before', before);
  if (activeTopicId) qs.set('topicId', activeTopicId);
  else if (chatSourceFilter !== 'all') qs.set('sourceGroup', chatSourceFilter);
  return '/agents/' + agentId + '/runs?' + qs.toString();
}

function renderChatToolbar() {
  const filterWrap = $('chat-source-filters');
  if (filterWrap) {
    for (const btn of filterWrap.querySelectorAll('[data-source-filter]')) {
      btn.classList.toggle('is-active', !activeTopicId && btn.dataset.sourceFilter === chatSourceFilter);
    }
  }
  const openTopics = chatTopics.filter(t => t.status === 'open');
  const resolvedTopics = chatTopics.filter(t => t.status === 'resolved');
  const openLabel = $('topic-open-label');
  if (openLabel) {
    openLabel.hidden = !openTopics.length;
    openLabel.textContent = `持续议题 ${openTopics.length}`;
  }
  const resolvedBtn = $('topic-toggle-resolved');
  if (resolvedBtn) {
    resolvedBtn.hidden = !resolvedTopics.length;
    resolvedBtn.textContent = `已结项 (${resolvedTopics.length})`;
    resolvedBtn.classList.toggle('is-active', showResolvedTopics);
  }
  const bar = $('chat-topics-bar');
  const divider = $('chat-topics-divider');
  const visible = showResolvedTopics ? chatTopics : openTopics;
  if (divider) divider.hidden = visible.length === 0;
  if (bar) {
    bar.hidden = visible.length === 0;
    if (!bar.hidden) {
      bar.replaceChildren(...visible.map(topic => {
        const isActive = topic.id === activeTopicId;
        const chip = el('button', 'topic-chip' + (isActive ? ' is-active' : '') + (topic.status === 'resolved' ? ' is-resolved' : '') + (topic.priority === 'high' && topic.status === 'open' ? ' is-high' : ''));
        chip.type = 'button';
        chip.title = [topic.summary, topic.next_question ? '焦点：' + topic.next_question : ''].filter(Boolean).join('\n') || topic.title;
        const dot = el('span', 'topic-chip-dot', topic.status === 'resolved' ? '✓' : '●');
        chip.append(dot, el('span', 'topic-chip-title', topic.title));
        if (topic.run_count > 0) chip.append(el('span', 'topic-chip-count', String(topic.run_count)));
        chip.onclick = () => selectChatTopic(isActive ? null : topic.id);
        return chip;
      }));
    }
  }
  const activeTopic = activeTopicId ? chatTopics.find(t => t.id === activeTopicId) : null;
  const focus = $('chat-topic-focus');
  if (focus) {
    focus.hidden = !activeTopic;
    if (activeTopic) {
      const top = el('div', 'topic-focus-top');
      const left = el('div', 'topic-focus-title-wrap');
      const badge = el('span', 'topic-focus-badge' + (activeTopic.status === 'resolved' ? ' is-resolved' : ''),
        activeTopic.status === 'resolved' ? '总经理已结项' : '持续讨论中');
      left.append(badge, el('strong', 'topic-focus-title', activeTopic.title));
      const exitBtn = el('button', 'btn btn-ghost topic-exit-btn', '返回主对话');
      exitBtn.type = 'button';
      exitBtn.onclick = () => selectChatTopic(null);
      top.append(left, exitBtn);
      const children = [top];
      if (activeTopic.summary) children.push(el('div', 'topic-focus-summary', activeTopic.summary));
      if (activeTopic.status === 'resolved' && activeTopic.resolution) {
        children.push(el('div', 'topic-focus-next is-resolved', '结项结论：' + activeTopic.resolution));
      } else if (activeTopic.next_question) {
        children.push(el('div', 'topic-focus-next', '当前焦点：' + activeTopic.next_question));
      }
      focus.replaceChildren(...children);
    }
  }
  const hint = $('topic-compose-hint');
  if (hint) {
    hint.hidden = !activeTopic;
    if (activeTopic) {
      const exitLink = el('button', 'topic-hint-exit', '切回主对话');
      exitLink.type = 'button';
      exitLink.onclick = () => selectChatTopic(null);
      const text = activeTopic.status === 'resolved'
        ? `当前在已结项议题「${activeTopic.title}」下查看（若继续发消息，总经理可重新开启讨论）`
        : `正在议题「${activeTopic.title}」下续聊 · 发出后自动归入此专题`;
      hint.replaceChildren(el('span', '', text), exitLink);
    }
  }
}

async function loadTopics() {
  const agentId = activeChatId;
  if (!agentId) return;
  const list = await api('/agents/' + agentId + '/topics?status=all');
  if (activeChatId !== agentId) return;
  chatTopics = Array.isArray(list) ? list : [];
  if (activeTopicId && !chatTopics.some(t => t.id === activeTopicId)) activeTopicId = null;
  renderChatToolbar();
}

function selectChatTopic(topicId) {
  if (activeTopicId === topicId) return;
  activeTopicId = topicId;
  runs = new Map();
  historyHasMore = false;
  historyLoadingMore = false;
  renderChatToolbar();
  renderHistory();
  loadHistory().catch(report);
}

function setChatSourceFilter(nextFilter) {
  if (!activeTopicId && chatSourceFilter === nextFilter) return;
  activeTopicId = null;
  chatSourceFilter = nextFilter;
  runs = new Map();
  historyHasMore = false;
  historyLoadingMore = false;
  renderChatToolbar();
  renderHistory();
  loadHistory().catch(report);
}

$('chat-source-filters').onclick = event => {
  const btn = event.target.closest('[data-source-filter]');
  if (!btn) return;
  setChatSourceFilter(btn.dataset.sourceFilter);
};
$('topic-toggle-resolved').onclick = () => {
  showResolvedTopics = !showResolvedTopics;
  renderChatToolbar();
};

async function loadHistory() {
  const agentId = activeChatId;
  if (!agentId) return;
  const version = ++historyVersion;
  const rows = await api(buildRunsUrl(agentId, { limit: CHAT_PAGE_SIZE + 1 }));
  if (activeChatId !== agentId || version !== historyVersion) return;
  const hasMoreLatest = rows.length > CHAT_PAGE_SIZE;
  const latestPage = hasMoreLatest ? rows.slice(rows.length - CHAT_PAGE_SIZE) : rows;
  const wasEmpty = runs.size === 0;
  if (wasEmpty) {
    historyHasMore = hasMoreLatest;
    runs = new Map(latestPage.map(run => [run.id, run]));
  } else {
    if (runs.size <= CHAT_PAGE_SIZE) historyHasMore = hasMoreLatest;
    const latestMap = new Map(latestPage.map(run => [run.id, run]));
    const merged = new Map();
    for (const [id, oldRun] of runs) {
      if (latestMap.has(id)) {
        const nextRun = latestMap.get(id);
        if (oldRun.status !== nextRun.status) loadedEventsRuns.delete(id);
        merged.set(id, nextRun);
        latestMap.delete(id);
      } else {
        merged.set(id, oldRun);
      }
    }
    for (const [id, newRun] of latestMap) merged.set(id, newRun);
    runs = merged;
  }
  scheduleHistory();

  const eventRunIds = selectInitialEventRunIds(latestPage);
  await fetchRunsEvents(agentId, eventRunIds, version);
  if (activeChatId !== agentId || version !== historyVersion) return;
  deriveLiveSessionForChat(agentId);
  renderChatHeader(false);
  scheduleHistory();
}

async function loadOlderHistory() {
  const agentId = activeChatId;
  if (!agentId || !historyHasMore || historyLoadingMore || !runs.size) return;
  const oldestRunId = runs.keys().next().value;
  if (!oldestRunId) return;
  historyLoadingMore = true;
  updateHistoryLoadBar();
  try {
    const rows = await api(buildRunsUrl(agentId, { before: oldestRunId, limit: CHAT_PAGE_SIZE + 1 }));
    if (activeChatId !== agentId) return;
    historyHasMore = rows.length > CHAT_PAGE_SIZE;
    const olderPage = historyHasMore ? rows.slice(rows.length - CHAT_PAGE_SIZE) : rows;
    if (olderPage.length) {
      const merged = new Map();
      for (const run of olderPage) merged.set(run.id, run);
      for (const [id, run] of runs) if (!merged.has(id)) merged.set(id, run);
      runs = merged;
      const historyEl = $('history');
      historyScrollPreserve = { prevScrollHeight: historyEl.scrollHeight, prevScrollTop: historyEl.scrollTop };
      historyLoadingMore = false;
      renderHistory();
      const runningIds = olderPage.filter(r => r.status === 'running').map(r => r.id);
      if (runningIds.length) {
        await fetchRunsEvents(agentId, runningIds);
        if (activeChatId === agentId) scheduleHistory();
      }
    }
  } catch (error) {
    report(error);
  } finally {
    if (historyLoadingMore) {
      historyLoadingMore = false;
      updateHistoryLoadBar();
    }
  }
}

async function loadRunEventsOnDemand(runId, { autoOpen = true } = {}) {
  const agentId = activeChatId;
  if (!agentId || !runId || loadedEventsRuns.has(runId) || loadingEventsRuns.has(runId)) return;
  loadingEventsRuns.add(runId);
  scheduleHistory();
  try {
    const list = await api('/runs/' + runId + '/events');
    if (activeChatId !== agentId) return;
    for (const event of list) remember(event);
    loadedEventsRuns.add(runId);
    if (autoOpen) autoOpenTraceRuns.add(runId);
  } catch (error) {
    report(error);
  } finally {
    loadingEventsRuns.delete(runId);
    if (activeChatId === agentId) scheduleHistory();
  }
}

function updateHistoryLoadBar() {
  const bar = $('history')?.querySelector('.history-load-bar');
  if (!bar) return;
  if (historyLoadingMore) {
    bar.replaceChildren(el('span', 'history-load-status', '正在加载更早对话…'));
  } else if (historyHasMore) {
    const btn = el('button', 'history-load-btn', '↑ 加载更早对话');
    btn.type = 'button';
    btn.onclick = () => loadOlderHistory();
    bar.replaceChildren(btn);
  } else {
    bar.replaceChildren(el('span', 'history-load-status', '已加载全部历史对话'));
  }
}

function maybeLoadOlderHistory() {
  const historyEl = $('history');
  if (!historyEl || !$('chat-dialog')?.open) return;
  if (historyEl.scrollTop < 120 && historyHasMore && !historyLoadingMore && runs.size > 0) {
    loadOlderHistory();
  }
}

function scheduleHistory() {
  if (historyFrame) return;
  historyFrame = requestAnimationFrame(() => {
    historyFrame = undefined;
    renderHistory();
  });
}

function openLightbox(url) {
  $('lightbox-img').src = url;
  $('lightbox-dialog').showModal();
}

function renderEmptyState() {
  const wrap = el('div', 'empty-state');
  const iconWrap = el('div', 'empty-icon');
  iconWrap.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>';
  const agent = currentAgent();
  wrap.append(
    iconWrap,
    el('h3', '', agent ? '向 ' + agent.name + ' 下达指令' : '暂无对话'),
    el('p', '', '输入文字或粘贴/拖拽截图，按 Ctrl+Enter 发送。派发任务后可随时关闭窗口，在无限画布上实时观看各节点流光协同。')
  );
  return wrap;
}

function hasActiveSelectionIn(container) {
  const sel = window.getSelection?.();
  if (!sel || sel.isCollapsed || !sel.anchorNode) return false;
  return container.contains(sel.anchorNode);
}

function flushDeferredHistory() {
  if (!historyDeferred) return;
  const history = $('history');
  if (history && hasActiveSelectionIn(history)) return;
  historyDeferred = false;
  scheduleHistory();
}

document.addEventListener('selectionchange', flushDeferredHistory);
document.addEventListener('mouseup', flushDeferredHistory);

function updateScrollBottomBtn() {
  const history = $('history');
  const btn = $('scroll-bottom-btn');
  if (!history || !btn) return;
  btn.hidden = history.scrollHeight - history.scrollTop - history.clientHeight < 120;
}

function replyFileExtBadge(ext) {
  const clean = (ext || '').replace(/^\./, '').toUpperCase();
  if (!clean) return { label: 'FILE', tone: 'default' };
  if (['DOCX', 'DOC'].includes(clean)) return { label: clean, tone: 'doc' };
  if (clean === 'PDF') return { label: 'PDF', tone: 'pdf' };
  if (['XLSX', 'XLS', 'CSV', 'TSV'].includes(clean)) return { label: clean, tone: 'sheet' };
  if (['PNG', 'JPG', 'JPEG', 'WEBP', 'GIF', 'SVG'].includes(clean)) return { label: clean, tone: 'img' };
  if (['ZIP', '7Z', 'GZ', 'TAR'].includes(clean)) return { label: clean, tone: 'archive' };
  return { label: clean.slice(0, 6), tone: 'default' };
}

function buildLocalFileAttachments(text) {
  const files = extractLocalFileLinks(text);
  if (!files.length) return null;
  const wrap = el('div', 'reply-attachments');
  for (const file of files) {
    const card = el('div', 'reply-file-card');
    const badgeInfo = replyFileExtBadge(file.ext);
    const badge = el('span', 'reply-file-badge', badgeInfo.label);
    badge.dataset.tone = badgeInfo.tone;

    const meta = el('div', 'reply-file-meta');
    const nameEl = el('div', 'reply-file-name', file.name);
    nameEl.title = file.path;
    meta.append(nameEl);
    if (file.folder) meta.append(el('div', 'reply-file-folder', file.folder));

    const actions = el('div', 'reply-file-actions');
    if (file.isImage) {
      const prevBtn = el('button', 'reply-file-btn', '预览');
      prevBtn.type = 'button';
      prevBtn.onclick = () => openLightbox(file.previewUrl);
      actions.append(prevBtn);
    }
    const dlLink = el('a', 'reply-file-btn is-primary', '下载');
    dlLink.href = file.downloadUrl;
    dlLink.download = file.name;
    dlLink.title = '下载文件：' + file.path;
    actions.append(dlLink);

    card.append(badge, meta, actions);
    wrap.append(card);
  }
  return wrap;
}

function buildPromptBubble(run) {
  const text = run.prompt ?? '';
  const isLong = text.split('\n').length > 6 || text.length > 260;
  if (!isLong) return el('div', 'prompt-bubble', text);
  const expanded = expandedPrompts.has(run.id);
  const wrap = el('div', 'prompt-bubble is-collapsible' + (expanded ? '' : ' is-collapsed'));
  const content = el('div', 'prompt-content', text);
  const toggle = el('button', 'prompt-toggle-btn', expanded ? '收起 ▴' : '展开全部 ▾');
  toggle.type = 'button';
  toggle.onclick = () => {
    const nextExpanded = wrap.classList.contains('is-collapsed');
    wrap.classList.toggle('is-collapsed', !nextExpanded);
    toggle.textContent = nextExpanded ? '收起 ▴' : '展开全部 ▾';
    if (nextExpanded) expandedPrompts.add(run.id);
    else expandedPrompts.delete(run.id);
    updateScrollBottomBtn();
  };
  wrap.append(content, toggle);
  return wrap;
}

$('history').addEventListener('scroll', () => {
  updateScrollBottomBtn();
  maybeLoadOlderHistory();
}, { passive: true });
$('scroll-bottom-btn').onclick = () => {
  const history = $('history');
  history.scrollTo({ top: history.scrollHeight, behavior: 'smooth' });
};

function formatChatTimestamp(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const hms = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  if (sameDay) return hms;
  const md = `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return d.getFullYear() === now.getFullYear() ? `${md} ${hms}` : `${d.getFullYear()}-${md} ${hms}`;
}

async function copyTextToClipboard(text) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.append(ta);
  ta.select();
  const ok = document.execCommand('copy');
  ta.remove();
  if (!ok) throw new Error('当前环境不支持自动复制，请手动选中复制');
}

const copyIconSvg = '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
const checkIconSvg = '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>';
const replyIconSvg = '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 14 4 9 9 4"/><path d="M20 20v-7a4 4 0 0 0-4-4H4"/></svg>';

function renderReplyBanner() {
  const banner = $('reply-banner');
  if (!banner) return;
  if (!replyTarget) {
    banner.hidden = true;
    return;
  }
  const srcLabel = runSources[replyTarget.source] ?? replyTarget.source ?? '历史消息';
  const timeLabel = replyTarget.createdAt ? formatChatTimestamp(replyTarget.createdAt) : '';
  $('reply-banner-meta').textContent = ['回复', srcLabel, timeLabel].filter(Boolean).join(' · ');
  $('reply-banner-text').textContent = replyTarget.preview || '（无文字摘要）';
  banner.hidden = false;
}

function setReplyTarget(run, replyText = '') {
  if (!run?.id) return;
  const raw = (typeof replyText === 'string' && replyText.trim())
    ? replyText
    : (run.final_text?.trim() || run.prompt || '');
  const flat = raw.replace(/\s+/g, ' ').trim();
  replyTarget = {
    runId: run.id,
    source: run.source,
    createdAt: run.finished_at ?? run.created_at ?? null,
    preview: flat.length > 140 ? flat.slice(0, 140) + '…' : flat,
  };
  renderReplyBanner();
  const promptEl = $('prompt');
  if (promptEl && !promptEl.disabled) promptEl.focus();
}

function clearReplyTarget() {
  if (!replyTarget) return;
  replyTarget = null;
  renderReplyBanner();
}

function jumpToRunInHistory(runId) {
  if (!runId) return;
  const history = $('history');
  if (!history) return;
  const target = [...history.querySelectorAll('article.turn[data-run-id]')].find(el => el.dataset.runId === runId);
  if (!target) {
    report({ message: '引用的消息在更早历史中，可向上滚动加载或点击顶部搜索查看' }, 'notice', 'info');
    setTimeout(() => { if ($('notice').textContent.includes('引用的消息在更早历史中')) report(); }, 2800);
    return;
  }
  const parentFold = target.closest('details.turn-ephemeral-fold');
  if (parentFold && !parentFold.open) parentFold.open = true;
  target.scrollIntoView({ behavior: 'smooth', block: 'center' });
  target.classList.remove('is-reply-target');
  void target.offsetWidth;
  target.classList.add('is-reply-target');
  setTimeout(() => target.classList.remove('is-reply-target'), 1800);
}

function buildReplyQuoteChip({ runId, source, createdAt, preview }) {
  const localRef = runs.get(runId);
  const resolvedSource = source ?? localRef?.source ?? null;
  const resolvedTime = createdAt ?? localRef?.finished_at ?? localRef?.created_at ?? null;
  const rawPreview = preview || localRef?.final_text?.trim() || localRef?.prompt || '';
  const flat = rawPreview.replace(/\s+/g, ' ').trim();
  const clipped = flat.length > 120 ? flat.slice(0, 120) + '…' : (flat || '点击定位原消息');

  const btn = el('button', 'reply-quote-chip');
  btn.type = 'button';
  btn.title = '点击跳转到被引用的历史回复';
  const metaParts = ['↩ 回复'];
  if (resolvedSource) metaParts.push(runSources[resolvedSource] ?? resolvedSource);
  if (resolvedTime) metaParts.push(formatChatTimestamp(resolvedTime));
  btn.append(
    el('span', 'reply-quote-meta', metaParts.join(' · ')),
    el('span', 'reply-quote-text', clipped)
  );
  btn.onclick = () => jumpToRunInHistory(runId);
  return btn;
}

function buildAnswerFooter(finishedAt, status, copyText, run = null) {
  const hasTime = Boolean(finishedAt && !['running', 'queued', 'pending_approval'].includes(status));
  const cleanCopy = (copyText ?? '').trim();
  const canReply = Boolean(run?.id && (cleanCopy || hasTime));
  if (!hasTime && !cleanCopy && !canReply) return null;

  const foot = el('div', 'answer-foot');
  if (hasTime) {
    const prefix = status === 'completed' ? '回复于 ' : '结束于 ';
    const timeEl = el('span', 'answer-time', prefix + formatChatTimestamp(finishedAt));
    timeEl.title = new Date(finishedAt).toLocaleString();
    foot.append(timeEl);
  }
  if (canReply) {
    const replyBtn = el('button', 'answer-copy-btn answer-reply-btn');
    replyBtn.type = 'button';
    replyBtn.title = '引用并针对此条回复追问';
    replyBtn.innerHTML = replyIconSvg + '<span>回复</span>';
    replyBtn.onclick = () => setReplyTarget(run, cleanCopy);
    foot.append(replyBtn);
  }
  if (cleanCopy) {
    const copyBtn = el('button', 'answer-copy-btn');
    copyBtn.type = 'button';
    copyBtn.title = '一键复制此条回复';
    copyBtn.innerHTML = copyIconSvg + '<span>复制</span>';
    let resetTimer;
    copyBtn.onclick = async () => {
      try {
        await copyTextToClipboard(cleanCopy);
        clearTimeout(resetTimer);
        copyBtn.classList.add('is-copied');
        copyBtn.innerHTML = checkIconSvg + '<span>已复制</span>';
        resetTimer = setTimeout(() => {
          copyBtn.classList.remove('is-copied');
          copyBtn.innerHTML = copyIconSvg + '<span>复制</span>';
        }, 1600);
      } catch (error) {
        report(error);
      }
    };
    foot.append(copyBtn);
  }
  return foot;
}

function summarizeEphemeralTurn(run, replyText) {
  if (run.source === 'approval' && run.prompt) {
    const initiator = run.prompt.match(/发起方：([^\n·]+)/)?.[1]?.trim();
    const kind = run.prompt.match(/请求类型：([^\n]+)/)?.[1]?.trim();
    const parts = [initiator, kind].filter(Boolean);
    if (parts.length) return parts.join(' · ');
  }
  const raw = (replyText || run.prompt || '').replace(/\s+/g, ' ').trim();
  return raw.length > 56 ? raw.slice(0, 56) + '…' : raw;
}

const TRACE_PREVIEW_CHAR_LIMIT = 65536;

function buildTruncatedPre(text) {
  const str = String(text ?? '');
  if (str.length <= TRACE_PREVIEW_CHAR_LIMIT) return el('pre', '', str);
  const wrap = document.createDocumentFragment();
  const pre = el('pre', '', str.slice(0, TRACE_PREVIEW_CHAR_LIMIT) + `\n…（内容较长，共 ${Math.round(str.length / 1024)} KB，已折叠后半部分）`);
  const expandBtn = el('button', 'lazy-trace-btn', `展开全部内容（${Math.round(str.length / 1024)} KB）`);
  expandBtn.type = 'button';
  expandBtn.onclick = () => {
    pre.textContent = str;
    expandBtn.remove();
  };
  wrap.append(pre, expandBtn);
  return wrap;
}

function appendBlobFetchButtons(container, runId, payload) {
  if (!runId || !payload) return;
  const refs = findBlobRefs(payload);
  if (!refs.length) return;
  const seen = new Set();
  for (const ref of refs) {
    if (seen.has(ref.hash)) continue;
    seen.add(ref.hash);
    const kb = Math.max(1, Math.round(ref.rawBytes / 1024));
    const slot = el('div', 'trace-blob-slot');
    const btn = el('button', 'lazy-trace-btn', `下载完整外置内容（${kb} KB · ${ref.hash.slice(0, 8)}）`);
    btn.type = 'button';
    btn.onclick = async () => {
      btn.disabled = true;
      btn.textContent = '正在加载完整内容…';
      try {
        const res = await fetch(`/api/runs/${encodeURIComponent(runId)}/blobs/${encodeURIComponent(ref.hash)}`);
        if (!res.ok) throw new Error('加载外置内容失败（HTTP ' + res.status + '）');
        const fullText = await res.text();
        slot.replaceChildren(el('pre', 'trace-blob-full', fullText));
      } catch (error) {
        btn.disabled = false;
        btn.textContent = `重试加载（${kb} KB · ${ref.hash.slice(0, 8)}）`;
        report(error);
      }
    };
    slot.append(btn);
    container.append(slot);
  }
}

function populateTraceDetailBody(detail, item, kindLabel, runId = '') {
  if (detail.dataset.bodyRendered === '1') return;
  detail.dataset.bodyRendered = '1';
  if (item.kind === 'thought') {
    detail.append(buildTruncatedPre(item.text ?? ''));
    return;
  }
  const body = el('div', 'trace-body');
  if (item.call) {
    body.append(
      el('div', 'trace-section-label', kindLabel === '命令' ? '执行命令' : '调用参数'),
      buildTruncatedPre(formatToolInput(item.call, item.result))
    );
    appendBlobFetchButtons(body, runId, item.call);
  }
  body.append(
    el('div', 'trace-section-label', '执行结果'),
    buildTruncatedPre(item.result ? formatToolOutput(item.result) : '等待返回结果…')
  );
  appendBlobFetchButtons(body, runId, item.result);
  detail.append(body);
}

function terminalTurnCacheSignature(run, status, recordCount, eventRev, hasLoadedEvents, isLoadingEvents, isRetrying, hasInteraction) {
  if (!isTerminalRunStatus(status) || hasInteraction) return null;
  return [
    run.id, status, run.finished_at ?? '', run.final_text?.length ?? 0, run.error_message ?? '',
    run.total_tokens ?? 0, run.has_trace ? 1 : 0,
    run.reply_to_run_id ?? '', run.reply_to_source ?? '', run.reply_to_created_at ?? '', run.reply_to_preview?.length ?? 0,
    recordCount, eventRev,
    hasLoadedEvents ? 1 : 0, isLoadingEvents ? 1 : 0, isRetrying ? 1 : 0,
  ].join('|');
}

function renderHistory() {
  const history = $('history');
  if (hasActiveSelectionIn(history)) {
    historyDeferred = true;
    return;
  }
  historyDeferred = false;
  const focusState = captureFocusState(history);
  const openKeys = new Set([...history.querySelectorAll('details.trace-item[open]')].map(d => d.dataset.key));
  const openEphemeralKeys = new Set([...history.querySelectorAll('details.turn-ephemeral-fold[open]')].map(d => d.dataset.key));
  const prevTraceGroups = new Map(
    [...history.querySelectorAll('details.trace-group')].map(d => {
      const list = d.querySelector(':scope > .trace-list');
      const scrollTop = list ? list.scrollTop : 0;
      const atBottom = !list || (list.scrollHeight - list.scrollTop - list.clientHeight < 36);
      return [d.dataset.key, { open: d.open, wasActive: d.dataset.active === '1', scrollTop, atBottom }];
    })
  );
  const follow = history.scrollHeight - history.scrollTop - history.clientHeight < 64;
  const scrollPos = history.scrollTop;
  const turns = [];
  const traceListsToRestore = [];

  for (const run of runs.values()) {
    const runEventMap = events.get(run.id);
    const recordCount = runEventMap?.size ?? 0;
    const hasRunInteractions = interactionItems.some(item => item.run_id === run.id);
    const quickSig = terminalTurnCacheSignature(
      run, run.status, recordCount, runEventRevs.get(run.id) ?? 0, loadedEventsRuns.has(run.id), loadingEventsRuns.has(run.id),
      retryingRuns.has(run.id), hasRunInteractions
    );
    const cachedTurn = quickSig && !autoOpenTraceRuns.has(run.id) ? renderedTurnCache.get(run.id) : null;
    if (cachedTurn && cachedTurn.sig === quickSig) {
      turns.push(cachedTurn.node);
      continue;
    }

    const records = [...(runEventMap?.values() ?? [])].sort((a, b) => a.seq - b.seq);
    const status = resolveRunStatus(run, records);
    const finalEventText = records.find(e => e.type === 'final')?.payload?.text;
    const final = typeof finalEventText === 'string' ? finalEventText : run.final_text;
    const { failures, activeRetryNotice } = extractRunDiagnostics(records, status);

    const { blocks: timeline, totalToolCalls, latestStep } = buildTurnTimeline(records, { finalText: final, status });

    const article = el('article', 'turn');
    article.dataset.runId = run.id;
    const userBlock = el('div', 'turn-user-block');
    const meta = el('div', 'turn-meta');
    const srcBadge = el('span', 'source-badge', runSources[run.source] ?? run.source);
    srcBadge.dataset.source = run.source;
    meta.append(srcBadge);
    if (run.session_mode && run.session_mode !== 'continue') {
      const mTag = el('span', 'mode-tag', sessionModeLabels[run.session_mode] ?? run.session_mode);
      mTag.dataset.mode = run.session_mode;
      meta.append(mTag);
    }
    if (run.chain_depth > 0) meta.append(el('span', '', '链深 ' + run.chain_depth));
    meta.append(el('span', '', runStates[status] ?? status));
    if (run.started_at && run.finished_at) {
      const ms = Date.parse(run.finished_at) - Date.parse(run.started_at);
      if (Number.isFinite(ms) && ms >= 0) meta.append(el('span', '', formatDuration(ms)));
    }
    if (run.total_tokens > 0) {
      const tokSpan = el('span', '', formatTokens(run.total_tokens) + ' tok');
      tokSpan.title = `输入 ${(run.input_tokens ?? 0).toLocaleString()} / 输出 ${(run.output_tokens ?? 0).toLocaleString()}`;
      meta.append(tokSpan);
    }
    const createdSpan = el('span', '', formatChatTimestamp(run.created_at));
    if (run.created_at) createdSpan.title = new Date(run.created_at).toLocaleString();
    meta.append(createdSpan);
    userBlock.append(meta);

    if (run.reply_to_run_id) {
      userBlock.append(buildReplyQuoteChip({
        runId: run.reply_to_run_id,
        source: run.reply_to_source,
        createdAt: run.reply_to_created_at,
        preview: run.reply_to_preview,
      }));
    }
    if (run.prompt) userBlock.append(buildPromptBubble(run));

    const ids = JSON.parse(run.attachments_json ?? '[]');
    if (ids.length) userBlock.append(buildImageThumbs(ids));
    article.append(userBlock);

    const assistantBlock = el('div', 'turn-assistant-block');
    const shouldShowLazyTrace = Boolean(
      run.has_trace &&
      !loadedEventsRuns.has(run.id) &&
      !['running', 'queued', 'pending_approval'].includes(status) &&
      !records.some(e => e.type === 'thought' || e.type === 'tool_call' || e.type === 'tool_result' || e.type === 'steer')
    );
    if (shouldShowLazyTrace) {
      const loading = loadingEventsRuns.has(run.id);
      const lazyBtn = el('button', 'lazy-trace-btn', loading ? '正在加载思考与工具过程…' : '▸ 查看思考与工具过程');
      lazyBtn.type = 'button';
      lazyBtn.disabled = loading;
      lazyBtn.onclick = () => loadRunEventsOnDemand(run.id, { autoOpen: true });
      assistantBlock.append(lazyBtn);
    }
    const autoOpenThisRun = autoOpenTraceRuns.has(run.id);
    for (const block of timeline) {
      if (block.kind === 'text') {
        const md = renderMarkdown(block.text);
        if (!block.isFinal) md.className = 'commentary-block';
        assistantBlock.append(md);
      } else if (block.kind === 'steer') {
        const bubble = el('div', 'steer-bubble');
        bubble.append(el('span', 'steer-tag', '⚡ 运行中插话纠偏'));
        if (block.payload?.reply_to_run_id) {
          bubble.append(buildReplyQuoteChip({
            runId: block.payload.reply_to_run_id,
            source: block.payload.reply_to_source,
            createdAt: block.payload.reply_to_created_at,
            preview: block.payload.reply_to_preview,
          }));
        }
        if (block.payload?.text) bubble.append(el('div', 'steer-text', block.payload.text));
        if (Array.isArray(block.payload?.attachments) && block.payload.attachments.length) {
          bubble.append(buildImageThumbs(block.payload.attachments));
        }
        assistantBlock.append(bubble);
      } else if (block.kind === 'trace' && block.items.length) {
        const isTraceActive = block.isActive;
        const groupKey = `trace-group:${run.id}:${block.index}`;
        const prevGroup = prevTraceGroups.get(groupKey);
        const group = el('details', 'trace-group');
        group.dataset.key = groupKey;
        group.dataset.active = isTraceActive ? '1' : '0';
        if (!prevGroup) group.open = isTraceActive || autoOpenThisRun;
        else if (prevGroup.wasActive && !isTraceActive) group.open = false;
        else group.open = prevGroup.open;

        const stats = [];
        if (block.toolCallCount > 0) stats.push(`${block.toolCallCount} 步操作`);
        if (block.thoughtCount > 0) stats.push(`${block.thoughtCount} 段思考`);
        if (!stats.length) stats.push(`${block.items.length} 条记录`);
        const dur = !isTraceActive && block.durationMs > 0 ? formatShortDuration(block.durationMs) : '';

        const summary = el('summary');
        if (isTraceActive) summary.append(el('span', 'trace-live-dot', ''));
        summary.append(el('span', 'trace-group-summary', (isTraceActive ? '正在执行 · ' : '已执行 ') + stats.join(' · ') + (dur ? ` · ${dur}` : '')));
        if (block.failedCount > 0) summary.append(el('span', 'trace-group-fail', `${block.failedCount} 项异常`));
        if (isTraceActive && block.latestStep) {
          summary.append(el('span', 'trace-group-latest', block.latestStep));
        }

        const traceList = el('div', 'trace-list');
        for (const item of block.items) {
          const detail = el('details', 'trace-item');
          detail.dataset.key = item.key;
          detail.dataset.kind = item.kind;
          detail.open = openKeys.has(item.key);
          const itemSummary = el('summary');
          if (item.kind === 'thought') {
            itemSummary.append(
              el('span', 'trace-glyph', '✦'),
              el('span', 'trace-verb', '思考'),
              el('span', 'trace-name', item.title || '推理思考')
            );
            detail.append(itemSummary);
            if (detail.open) populateTraceDetailBody(detail, item, '', run.id);
            else detail.addEventListener('toggle', () => { if (detail.open) populateTraceDetailBody(detail, item, '', run.id); }, { once: true });
          } else {
            const st = summarizeToolStatus(item.call, item.result);
            detail.dataset.status = st.status;
            const kindLabel = isCommandTool(item.call ?? item.result) ? '命令' : '工具';
            const title = summarizeToolTitle(item.call, item.result, 92);
            const glyph = st.status === 'running' ? '●' : st.status === 'failed' ? '✕' : '✓';
            const cleanMeta = st.label.replace(/^[✓✕]\s*/, '');
            itemSummary.append(
              el('span', 'trace-glyph', glyph),
              el('span', 'trace-verb', kindLabel),
              el('span', 'trace-name', title),
              el('span', 'trace-meta', cleanMeta)
            );
            detail.append(itemSummary);
            if (detail.open) populateTraceDetailBody(detail, item, kindLabel, run.id);
            else detail.addEventListener('toggle', () => { if (detail.open) populateTraceDetailBody(detail, item, kindLabel, run.id); }, { once: true });
          }
          traceList.append(detail);
        }
        group.append(summary, traceList);
        assistantBlock.append(group);
        traceListsToRestore.push({ list: traceList, prevGroup, isTraceActive });
      }
    }

    const replyAllText = timeline.filter(b => b.kind === 'text').map(b => b.text).join('\n');
    const localAttachments = buildLocalFileAttachments(replyAllText || final || '');
    if (localAttachments) assistantBlock.append(localAttachments);

    const runInteractions = interactionItems.filter(item => item.run_id === run.id);
    for (const item of runInteractions) assistantBlock.append(buildInteractionCard(item));

    if (status === 'running' || status === 'queued') {
      const typing = el('div', 'typing-indicator');
      const dots = el('span', 'typing-dots');
      dots.append(el('i'), el('i'), el('i'));
      const statusText = runInteractions.length
        ? '已暂停，等待你的确认或回复…'
        : (status === 'queued'
            ? '排队等待执行…'
            : (activeRetryNotice
                ? `网络波动重连中（${activeRetryNotice}）…`
                : (latestStep
                    ? (totalToolCalls > 0 ? `正在处理中 · 第 ${totalToolCalls} 步：${latestStep}` : `正在处理中 · ${latestStep}`)
                    : '正在处理中…')));
      const statusLabel = el('span', 'typing-text', statusText);
      typing.append(dots, statusLabel);
      if (status === 'running') {
        const lastEventAt = records.length ? records[records.length - 1]?.created_at : null;
        typing.dataset.lastActivityAt = lastEventAt || run.started_at || run.created_at || '';
        typing.dataset.baseStatus = statusText;
        typing.dataset.awaitingInteraction = runInteractions.length ? '1' : '0';
        applySilentStallState(typing);
      }
      assistantBlock.append(typing);
    }

    if (status === 'pending_approval') {
      const trailBox = buildEscalationTrail(parseTrail(run.escalation_trail_json));
      if (trailBox) assistantBlock.append(trailBox);
      const bar = el('div', 'turn-action-bar');
      const assignee = run.approval_assignee_id ? allAgents.find(a => a.id === run.approval_assignee_id) : null;
      bar.append(el('span', '', assignee
        ? `正由上级「${assignee.name}」审理中（你也可随时越级审批）：`
        : '此派发任务正在等待你人工审批：'));
      const reasonInput = el('input', 'approval-reason-input');
      reasonInput.placeholder = '可选：填写批准备注或驳回原因';
      bindDraftInput(reasonInput, draftApprovalReasons, 'run:' + run.id);
      const approveBtn = el('button', 'act-btn approve', '✓ 批准执行');
      approveBtn.type = 'button';
      approveBtn.onclick = () => decideApproval(run.id, 'approve', reasonInput.value, [approveBtn, rejectBtn]);
      const rejectBtn = el('button', 'act-btn reject', '✕ 驳回');
      rejectBtn.type = 'button';
      rejectBtn.onclick = () => decideApproval(run.id, 'reject', reasonInput.value, [approveBtn, rejectBtn]);
      bar.append(reasonInput, approveBtn, rejectBtn);
      assistantBlock.append(bar);
    }

    if (run.approval_reason && status === 'rejected') {
      failures.add('已驳回：' + run.approval_reason);
    }
    if (run.error_message) failures.add(run.error_message);
    for (const err of failures) assistantBlock.append(el('div', 'run-error', err));

    const terminalStatusEvent = records.filter(e => e.type === 'status' && !['running', 'queued', 'pending_approval'].includes(e.payload?.status)).at(-1);
    const finishedAt = run.finished_at ?? terminalStatusEvent?.created_at ?? null;
    const replyText = (typeof final === 'string' && final.trim())
      ? final
      : timeline.filter(b => b.kind === 'text' && typeof b.text === 'string' && b.text.trim()).map(b => b.text.trim()).join('\n\n');
    const answerFoot = buildAnswerFooter(finishedAt, status, replyText, run);
    if (answerFoot) assistantBlock.append(answerFoot);

    if (['failed', 'stopped', 'rejected'].includes(status)) {
      const retryRow = el('div', 'turn-retry-row');
      const retryBtn = el('button', 'act-btn', retryingRuns.has(run.id) ? '正在重新运行…' : '↻ 重新运行此轮');
      retryBtn.type = 'button';
      retryBtn.disabled = retryingRuns.has(run.id);
      retryBtn.onclick = () => retryRunAction(run.id, retryBtn);
      retryRow.append(retryBtn);
      assistantBlock.append(retryRow);
    }

    if (assistantBlock.childNodes.length) article.append(assistantBlock);

    const isEphemeralFoldable = isFoldableRun(run, status);
    if (isEphemeralFoldable) {
      const fold = el('details', 'turn turn-ephemeral-fold');
      const foldKey = 'ephemeral:' + run.id;
      fold.dataset.key = foldKey;
      fold.open = openEphemeralKeys.has(foldKey);
      fold.addEventListener('toggle', () => {
        if (fold.open && run.has_trace && !loadedEventsRuns.has(run.id)) {
          loadRunEventsOnDemand(run.id, { autoOpen: false });
        }
      });
      const summary = el('summary', 'ephemeral-fold-summary');
      const tag = el('span', 'ephemeral-fold-tag', runSources[run.source] ?? run.source);
      tag.dataset.source = run.source;
      const desc = summarizeEphemeralTurn(run, replyText);
      const dur = run.started_at && finishedAt ? formatDuration(Math.max(0, Date.parse(finishedAt) - Date.parse(run.started_at))) : '';
      const metaText = [
        runStates[status] ?? status,
        dur,
        run.total_tokens > 0 ? formatTokens(run.total_tokens) + ' tok' : '',
        formatChatTimestamp(finishedAt || run.created_at),
      ].filter(Boolean).join(' · ');
      summary.append(tag, el('span', 'ephemeral-fold-desc', desc || '临时会话轮次'), el('span', 'ephemeral-fold-meta', metaText));
      const body = el('div', 'ephemeral-fold-body');
      body.append(article);
      fold.append(summary, body);
      turns.push(fold);
      if (quickSig) renderedTurnCache.set(run.id, { sig: quickSig, node: fold });
    } else {
      turns.push(article);
      if (quickSig) renderedTurnCache.set(run.id, { sig: quickSig, node: article });
    }
    if (autoOpenThisRun) autoOpenTraceRuns.delete(run.id);
  }
  for (const cachedId of [...renderedTurnCache.keys()]) {
    if (!runs.has(cachedId)) renderedTurnCache.delete(cachedId);
  }

  const children = [];
  if (turns.length && (historyHasMore || historyLoadingMore || runs.size >= CHAT_PAGE_SIZE)) {
    const bar = el('div', 'history-load-bar');
    if (historyLoadingMore) {
      bar.append(el('span', 'history-load-status', '正在加载更早对话…'));
    } else if (historyHasMore) {
      const btn = el('button', 'history-load-btn', '↑ 加载更早对话');
      btn.type = 'button';
      btn.onclick = () => loadOlderHistory();
      bar.append(btn);
    } else {
      bar.append(el('span', 'history-load-status', '已加载全部历史对话'));
    }
    children.push(bar);
  }
  if (turns.length) children.push(...turns);
  else children.push(renderEmptyState());

  history.replaceChildren(...children);
  for (const { list, prevGroup, isTraceActive } of traceListsToRestore) {
    if (isTraceActive && (!prevGroup || prevGroup.atBottom)) list.scrollTop = list.scrollHeight;
    else if (prevGroup) list.scrollTop = prevGroup.scrollTop;
  }
  if (historyScrollPreserve) {
    const { prevScrollHeight, prevScrollTop } = historyScrollPreserve;
    historyScrollPreserve = null;
    history.scrollTop = prevScrollTop + (history.scrollHeight - prevScrollHeight);
  } else {
    history.scrollTop = follow ? history.scrollHeight : scrollPos;
  }
  restoreFocusState(history, focusState);
  updateScrollBottomBtn();
}

/* ---------- Theme Toggle (Dark / Light) ---------- */
const THEME_KEY = 'orgdeck_theme';
function applyTheme(theme, persist = false) {
  const mode = theme === 'light' ? 'light' : 'dark';
  if (mode === 'light') document.documentElement.dataset.theme = 'light';
  else delete document.documentElement.dataset.theme;
  if (persist) {
    try { localStorage.setItem(THEME_KEY, mode); } catch { /* ignore */ }
  }
  const btn = $('theme-toggle');
  if (btn) {
    btn.setAttribute('aria-pressed', String(mode === 'light'));
    btn.title = mode === 'light' ? '切换深色主题' : '切换浅色主题';
  }
}
applyTheme(localStorage.getItem(THEME_KEY) === 'light' ? 'light' : 'dark', false);
if ($('theme-toggle')) {
  $('theme-toggle').onclick = () => {
    const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
    applyTheme(next, true);
  };
}

/* ---------- Optional Browser Desktop Notifications ---------- */
const NOTIFY_KEY = 'agent_hub_desktop_notify_v1';
let desktopNotify = localStorage.getItem(NOTIFY_KEY) === '1' && typeof Notification !== 'undefined' && Notification.permission === 'granted';

function renderNotifyButton() {
  const btn = $('desktop-notify-btn');
  if (!btn) return;
  btn.classList.toggle('is-on', desktopNotify);
  btn.title = desktopNotify ? '桌面提醒已开启（点击关闭）' : '开启桌面完成/异常提醒';
}

function sendDesktopNotification(title, body, agentId) {
  if (!desktopNotify || !document.hidden || typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  try {
    const n = new Notification(title, { body });
    n.onclick = () => {
      window.focus();
      if (agentId) openChatModal(agentId);
      n.close();
    };
  } catch { /* ignore */ }
}

if ($('desktop-notify-btn')) {
  renderNotifyButton();
  $('desktop-notify-btn').onclick = async () => {
    if (typeof Notification === 'undefined') return notifyGlobal('当前浏览器不支持桌面通知');
    if (desktopNotify) {
      desktopNotify = false;
      localStorage.setItem(NOTIFY_KEY, '0');
      renderNotifyButton();
      return;
    }
    const perm = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
    desktopNotify = perm === 'granted';
    localStorage.setItem(NOTIFY_KEY, desktopNotify ? '1' : '0');
    renderNotifyButton();
    if (!desktopNotify) notifyGlobal('浏览器未授予桌面通知权限');
  };
}

/* ---------- SSE Real-Time Events + Canvas Signal Animation ---------- */
function setRunLiveNote(agentId, runId, note) {
  if (!agentId) return;
  let perAgent = liveRunProgress.get(agentId);
  if (!perAgent) {
    perAgent = new Map();
    liveRunProgress.set(agentId, perAgent);
  }
  const key = runId || '__default__';
  perAgent.set(key, { runId: key, note, updatedAt: Date.now() });
  canvas.setLiveNote(agentId, note);
}

function clearRunLiveNote(agentId, runId) {
  const perAgent = liveRunProgress.get(agentId);
  if (!perAgent) {
    canvas.setLiveNote(agentId, '');
    return;
  }
  if (runId) perAgent.delete(runId);
  else perAgent.clear();
  if (!perAgent.size) {
    liveRunProgress.delete(agentId);
    canvas.setLiveNote(agentId, '');
    return;
  }
  let latest = null;
  for (const entry of perAgent.values()) {
    if (!latest || entry.updatedAt >= latest.updatedAt) latest = entry;
  }
  canvas.setLiveNote(agentId, latest?.note || '');
}

function handleChatStreamEvent(event) {
  if (event.agent_id !== activeChatId || !$('chat-dialog').open) return;
  if (event.type === 'stream_gap') {
    const gapRuns = Array.isArray(event.payload?.runIds) ? event.payload.runIds : (event.run_id ? [event.run_id] : []);
    for (const rid of gapRuns) loadedEventsRuns.delete(rid);
    loadHistory().catch(report);
    return;
  }
  if (['live_note', 'usage', 'steer_ready', 'agent_updated', 'topic_updated', 'decision_created', 'decision_updated'].includes(event.type)) {
    return;
  }
  remember(event);
  if (event.type === 'status' && !runs.has(event.run_id)) {
    const src = event.payload?.source;
    const matchesFilter = !activeTopicId && (
      chatSourceFilter === 'all' ||
      (chatSourceFilter === 'user' && (!src || src === 'user')) ||
      (chatSourceFilter === 'auto' && src && src !== 'user')
    );
    if (matchesFilter) loadHistory().catch(report);
  }
  scheduleHistory();
}

const stream = new EventSource('/api/events?scope=overview');
stream.onopen = () => {
  $('connection').textContent = '实时已连';
  $('connection').dataset.state = 'running';
  loadAgents().then(() => {
    const byId = new Map(allAgents.map(a => [a.id, a]));
    for (const agentId of [...liveRunProgress.keys()]) {
      const ag = byId.get(agentId);
      if (!ag || (ag.status !== 'running' && ag.status !== 'stopping')) {
        liveRunProgress.delete(agentId);
        canvas.setLiveNote(agentId, '');
      }
    }
    const tasks = [];
    if (activeChatId && $('chat-dialog').open) tasks.push(loadHistory());
    if ($('activity-drawer').classList.contains('is-open')) tasks.push(loadActivityPanel());
    return Promise.all(tasks);
  }).catch(report);
};
stream.onerror = () => {
  $('connection').textContent = '重连中';
  $('connection').dataset.state = 'stopping';
};
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) scheduleLoadAgents();
});
setInterval(() => {
  if (document.hidden) return;
  if (allAgents.some(a => a.status === 'running' || a.status === 'stopping')) {
    scheduleLoadAgents();
  }
}, 30000);
stream.onmessage = ({ data }) => {
  const event = JSON.parse(data);
  const payload = event.payload ?? {};

  if (payload.code === 'CHAIN_DEPTH_EXCEEDED') {
    const agent = allAgents.find(a => a.id === event.agent_id);
    const msg = (agent ? agent.name + ' · ' : '') + payload.message;
    notifyGlobal(msg);
    report({ message: msg });
    sendDesktopNotification('Agent Hub · 链深熔断', msg, event.agent_id);
  }

  if (event.type === 'live_note') {
    if (payload.note) setRunLiveNote(event.agent_id, event.run_id, payload.note);
    return;
  }

  if (event.type === 'approval_required') {
    if (payload.assignee_type === 'agent' && payload.assignee_agent_id) {
      canvas.triggerSignal(payload.fromAgentId || event.agent_id, payload.assignee_agent_id, 'callback');
      setRunLiveNote(event.agent_id, event.run_id, `派发待「${payload.assignee_name || '上级'}」审批…`);
    } else {
      const msg = (payload.agentName || '角色') + ' 有新派发任务等待你审批';
      notifyGlobal(msg);
      sendDesktopNotification('Agent Hub · 待审批任务', msg, event.agent_id);
    }
    scheduleLoadAgents();
    if ($('activity-drawer').classList.contains('is-open')) loadActivityPanel().catch(() => {});
  }

  if (event.type === 'interaction_required') {
    const label = interactionLabels[payload.kind] ?? '运行中交互确认';
    if (payload.assignee_type === 'agent' && payload.assignee_agent_id) {
      canvas.triggerSignal(event.agent_id, payload.assignee_agent_id, 'callback');
      setRunLiveNote(event.agent_id, event.run_id, `已提交给「${payload.assignee_name || '上级'}」审批…`);
    } else {
      const msg = `${payload.agent_name || '角色'} 等待你确认：${label}`;
      notifyGlobal(msg, 'info');
      sendDesktopNotification('Agent Hub · ' + label, msg, event.agent_id);
      setRunLiveNote(event.agent_id, event.run_id, '等待你确认：' + label);
    }
    scheduleLoadAgents();
    if ($('activity-drawer').classList.contains('is-open')) loadActivityPanel().catch(() => {});
  } else if (event.type === 'approval_escalated') {
    if (payload.toHuman) {
      const from = payload.fromAgentName || '上级';
      const who = payload.agentName || '下属';
      const msg = `${from} 将「${who}」的审批升级给你${payload.note ? '：' + payload.note.slice(0, 60) : ''}`;
      notifyGlobal(msg, 'info');
      sendDesktopNotification('Agent Hub · 审批已升级至人工', msg, payload.agentId || event.agent_id);
      setRunLiveNote(payload.agentId || event.agent_id, event.run_id, '已升级，等待你最终拍板…');
    } else if (payload.toAgentId) {
      canvas.triggerSignal(payload.fromAgentId || event.agent_id, payload.toAgentId, 'callback');
      setRunLiveNote(payload.agentId || event.agent_id, event.run_id, `审批已升级给「${payload.toAgentName || '上级'}」…`);
    }
    scheduleLoadAgents();
    if ($('activity-drawer').classList.contains('is-open')) loadActivityPanel().catch(() => {});
    if (activeChatId && $('chat-dialog').open && (activeChatId === event.agent_id || activeChatId === payload.agentId)) {
      loadHistory().catch(() => {});
    }
  } else if (event.type === 'interaction_resolved') {
    const resolvedId = payload.id ?? payload.interactionId;
    if (resolvedId) clearInteractionDrafts(resolvedId);
    setRunLiveNote(event.agent_id, event.run_id, '继续执行中…');
    scheduleLoadAgents();
    if ($('activity-drawer').classList.contains('is-open')) loadActivityPanel().catch(() => {});
  } else if (event.type === 'decision_created') {
    const d = payload.decision;
    const title = d?.title ? `：${d.title}` : '';
    const msg = `${d?.agent_name || '总经理'} 登记了新的待拍板事项${title}`;
    notifyGlobal(msg, 'info');
    sendDesktopNotification('OrgDeck · 待老板拍板', msg, event.agent_id);
    scheduleLoadAgents();
    if ($('activity-drawer').classList.contains('is-open') && activityTab === 'approvals') {
      loadActivityPanel({ tab: 'approvals' }).catch(() => {});
    }
  } else if (event.type === 'decision_updated') {
    const dId = payload.decision?.id;
    if (dId) {
      draftDecisionNotes.delete(dId);
      draftDecisionChoices.delete(dId);
    }
    scheduleLoadAgents();
    if ($('activity-drawer').classList.contains('is-open') && activityTab === 'approvals') {
      loadActivityPanel({ tab: 'approvals' }).catch(() => {});
    }
  } else if (event.type === 'topic_updated') {
    scheduleLoadAgents();
    if (event.agent_id === activeChatId && $('chat-dialog').open) {
      loadTopics().catch(() => {});
      if (activeTopicId && payload.topic?.id === activeTopicId) loadHistory().catch(() => {});
    }
    return;
  } else if (event.type === 'agent_updated') {
    scheduleLoadAgents();
    return;
  } else if (event.type === 'session' && payload.sessionId) {
    if (runs.get(event.run_id)?.session_mode !== 'ephemeral') {
      liveSessionIds.set(event.agent_id, { runId: event.run_id, sessionId: payload.sessionId });
      if (event.agent_id === activeChatId && $('chat-dialog').open) renderChatHeader(false);
    }
  } else if (event.type === 'steer_ready') {
    const target = allAgents.find(a => a.id === event.agent_id);
    if (target) target.can_steer = true;
    if (event.agent_id === activeChatId && $('chat-dialog').open) renderChatHeader(false);
    return;
  } else if (event.type === 'usage') {
    const target = allAgents.find(a => a.id === event.agent_id);
    if (target) {
      if (Number.isFinite(payload.agent_total_tokens)) target.total_tokens = payload.agent_total_tokens;
      if (Number.isFinite(payload.agent_input_tokens)) target.input_tokens = payload.agent_input_tokens;
      if (Number.isFinite(payload.agent_output_tokens)) target.output_tokens = payload.agent_output_tokens;
      if (Number.isFinite(payload.session_input_tokens)) target.session_input_tokens = payload.session_input_tokens;
      if (Number.isFinite(payload.session_context_window)) target.session_context_window = payload.session_context_window;
      canvas.updateTokens(event.agent_id, {
        total_tokens: target.total_tokens,
        input_tokens: target.input_tokens,
        output_tokens: target.output_tokens,
      });
      renderOverview();
    }
    if (event.agent_id === activeChatId && $('chat-dialog').open) {
      const activeRun = runs.get(event.run_id);
      if (activeRun) {
        if (Number.isFinite(payload.input_tokens)) activeRun.input_tokens = payload.input_tokens;
        if (Number.isFinite(payload.output_tokens)) activeRun.output_tokens = payload.output_tokens;
        if (Number.isFinite(payload.total_tokens)) activeRun.total_tokens = payload.total_tokens;
      }
      renderChatHeader(false);
      scheduleHistory();
    }
    return;
  } else if (event.type === 'steer') {
    setRunLiveNote(event.agent_id, event.run_id, '收到插话纠偏，调整执行中…');
  }

  if (event.type === 'status') {
    if (payload.status === 'running' || payload.status === 'queued') {
      const target = allAgents.find(a => a.id === event.agent_id);
      const fromId = payload.fromAgentId || (payload.source === 'gm' ? allAgents.find(a => a.role === 'gm')?.id : target?.parent_agent_id);
      if (fromId && fromId !== event.agent_id && ['gm', 'manager', 'callback'].includes(payload.source)) {
        canvas.triggerSignal(fromId, event.agent_id, payload.source === 'callback' ? 'callback' : 'dispatch');
      }
      setRunLiveNote(event.agent_id, event.run_id, payload.status === 'queued' ? '排队中…' : '正在执行任务…');
    } else if (['completed', 'failed', 'stopped', 'rejected'].includes(payload.status)) {
      if (liveSessionIds.get(event.agent_id)?.runId === event.run_id) liveSessionIds.delete(event.agent_id);
      clearRunLiveNote(event.agent_id, event.run_id);
      if (payload.status === 'completed' || payload.status === 'failed') {
        if (payload.status === 'completed' && (document.hidden || !document.hasFocus())) {
          unseenCompleted++;
          updateTabStatus();
        }
        const agent = allAgents.find(a => a.id === event.agent_id);
        sendDesktopNotification(
          'Agent Hub · ' + (agent?.name ?? '角色') + (payload.status === 'completed' ? ' 已完成' : ' 运行异常'),
          '点击查看执行结果',
          event.agent_id
        );
      }
    }
    scheduleLoadAgents();
    if ($('activity-drawer').classList.contains('is-open')) loadActivityPanel().catch(() => {});
  }
};

/* ---------- Chat Header Settings & Actions ---------- */
$('show-archived').onchange = () => loadAgents().catch(err => notifyGlobal(err.message));
$('refresh-models').onclick = () => loadEngineOptions(true).catch(report);

for (const field of fields) {
  $(field).onchange = async () => {
    const id = activeChatId;
    const agent = currentAgent();
    const patch = { [field]: $(field).value || null };
    if (field === 'model' && agent && bundledAgyEffort(agent.engine, patch.model)) {
      patch.effort = null;
    }
    try {
      await api('/agents/' + id, 'PATCH', patch);
      await loadAgents();
      report();
    } catch (error) {
      report(error);
      if (id === activeChatId) renderChatHeader(true);
    }
  };
}

$('copy-session').onclick = async () => {
  try {
    const agent = currentAgent();
    const sid = agent?.session_id || liveSessionIds.get(agent?.id)?.sessionId;
    if (!sid) return;
    if (!navigator.clipboard?.writeText) throw new Error('当前环境不支持自动复制，请手动选中复制');
    await navigator.clipboard.writeText(sid);
    report({ message: '已复制会话 ID' }, 'notice', 'info');
    setTimeout(() => { if ($('notice').textContent === '已复制会话 ID') report(); }, 1500);
  } catch (error) { report(error); }
};

$('compact-session')?.addEventListener('click', async () => {
  const agent = currentAgent();
  if (!agent?.session_id) return;
  const btn = $('compact-session');
  btn.disabled = true;
  try {
    await api('/agents/' + activeChatId + '/compact', 'POST', {});
    notifyGlobal(`已为「${agent.name}」启动原生上下文压缩`, 'info');
    await Promise.all([loadAgents(), loadHistory()]);
    report();
  } catch (error) {
    report(error);
  } finally {
    renderChatHeader(false);
  }
});

$('handoff-session').onclick = async () => {
  const agent = currentAgent();
  if (!agent?.session_id) return;
  if (!confirm('将用当前会话生成一份精炼《工作交接单》并自动切换到全新干净会话，确认执行？')) return;
  $('handoff-session').disabled = true;
  try {
    await api('/agents/' + activeChatId + '/handoff', 'POST');
    notifyGlobal(`已为「${agent.name}」触发压缩换班`, 'info');
    await Promise.all([loadAgents(), loadHistory()]);
    report();
  } catch (error) {
    report(error);
  } finally {
    renderChatHeader(false);
  }
};

function openHandoffDialog() {
  const agent = currentAgent();
  if (!agent) return;
  handoffAgentId = agent.id;
  const form = $('handoff-form');
  $('handoff-dialog-title').textContent = `工作交接单 · ${agent.name}`;
  const updated = agent.handoff_updated_at ? new Date(agent.handoff_updated_at).toLocaleString() : '尚未生成';
  $('handoff-meta').textContent = `最近更新：${updated}` + (agent.handoff_pending ? ' · 已就绪（将在下次新会话首轮自动注入）' : '');
  form.elements.handoff_summary.value = agent.handoff_summary ?? '';
  $('clear-handoff').hidden = !agent.handoff_summary;
  report(null, 'handoff-dialog-notice');
  $('handoff-dialog').showModal();
}

$('view-handoff').onclick = openHandoffDialog;
$('close-handoff-x').onclick = () => $('handoff-dialog').close();
$('cancel-handoff').onclick = () => $('handoff-dialog').close();
$('handoff-dialog').onclose = () => { handoffAgentId = null; };
bindBackdropClose($('handoff-dialog'));
$('handoff-form').onsubmit = async event => {
  event.preventDefault();
  const targetId = handoffAgentId;
  if (!targetId) return;
  const text = event.currentTarget.elements.handoff_summary.value.trim();
  try {
    await api('/agents/' + targetId, 'PATCH', { handoff_summary: text || null });
    await loadAgents();
    $('handoff-dialog').close();
    notifyGlobal('工作交接单已保存', 'success');
  } catch (error) {
    report(error, 'handoff-dialog-notice');
  }
};
$('clear-handoff').onclick = async () => {
  const targetId = handoffAgentId;
  if (!targetId || !confirm('确认清空该角色的工作交接单？')) return;
  try {
    await api('/agents/' + targetId, 'PATCH', { handoff_summary: null });
    await loadAgents();
    $('handoff-dialog').close();
    notifyGlobal('已清空工作交接单', 'info');
  } catch (error) {
    report(error, 'handoff-dialog-notice');
  }
};

$('reset-session').onclick = async () => {
  if (!confirm('重置后，下一条消息会开启全新会话（现有对话历史仍会保留）。确认重置？')) return;
  try {
    await api('/agents/' + activeChatId, 'PATCH', { resetSession: true });
    await loadAgents();
    report();
  } catch (error) { report(error); }
};
$('clear-agent-error').onclick = () => clearAgentError(currentAgent());

/* ---------- Composer & Images ---------- */
function autoResizePrompt() {
  const box = $('prompt');
  box.style.height = 'auto';
  box.style.height = Math.min(box.scrollHeight, 200) + 'px';
}
$('prompt').oninput = autoResizePrompt;

function renderDraftImages() {
  const list = $('draft-images');
  list.hidden = !draftImages.length;
  list.replaceChildren(...draftImages.map(draft => {
    const remove = el('button', 'draft-remove', '×');
    remove.type = 'button';
    remove.setAttribute('aria-label', '移除 ' + draft.file.name);
    remove.onclick = () => removeDraftImages([draft]);

    if (draft.isImage) {
      const item = el('div', 'draft-image');
      const img = el('img');
      img.src = draft.url;
      img.alt = draft.file.name;
      img.title = draft.file.name;
      img.onclick = () => openLightbox(draft.url);
      item.append(img, remove);
      return item;
    }

    const chip = el('div', 'draft-file-chip');
    chip.title = `${draft.file.name} (${formatFileSize(draft.file.size)})`;
    const info = el('span', 'file-chip-info');
    info.append(el('span', 'file-chip-name', draft.file.name), el('span', 'file-chip-size', formatFileSize(draft.file.size)));
    chip.append(el('span', 'file-chip-ext', fileExtBadge(draft.file.name)), info, remove);
    return chip;
  }));
}

function removeDraftImages(removed) {
  for (const draft of removed) if (draft.url) URL.revokeObjectURL(draft.url);
  draftImages = draftImages.filter(draft => !removed.includes(draft));
  renderDraftImages();
}

function addDraftImages(files) {
  report();
  for (const file of files) {
    if (!file.size || file.size > maxImageSize) {
      report({ message: `「${file.name}」为空或超过 15 MiB 上限` });
      continue;
    }
    const isImage = imageTypes.has(file.type) || (!file.type && imageIdPattern.test(file.name));
    draftImages.push({ file, isImage, url: isImage ? URL.createObjectURL(file) : null });
  }
  renderDraftImages();
}

async function uploadDraft(draft) {
  if (draft.id) return { id: draft.id };
  const { file } = draft;
  const dataBase64 = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(',', 2)[1]);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
  const uploaded = await api('/uploads', 'POST', { name: file.name, mime: file.type || '', dataBase64 });
  draft.id = uploaded.id;
  uploadMetaCache.set(uploaded.id, uploaded);
  return { id: draft.id };
}

$('add-images').onclick = () => $('image-input').click();
$('image-input').onchange = event => {
  addDraftImages(event.currentTarget.files);
  event.currentTarget.value = '';
};
$('prompt').onpaste = event => {
  const files = [...event.clipboardData.files];
  if (!files.length) return;
  event.preventDefault();
  addDraftImages(files);
};

const composer = $('composer');
composer.ondragover = event => {
  if (!event.dataTransfer.types.includes('Files')) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'copy';
  composer.classList.add('dragging');
};
composer.ondragleave = event => {
  if (!composer.contains(event.relatedTarget)) composer.classList.remove('dragging');
};
composer.ondrop = event => {
  composer.classList.remove('dragging');
  if (!event.dataTransfer.files.length) return;
  event.preventDefault();
  addDraftImages(event.dataTransfer.files);
};

function currentActiveRunId(agentId) {
  if (agentId !== activeChatId) return undefined;
  return [...runs.values()].find(r => r.status === 'running')?.id;
}

async function submitPrompt({ forceSteer = false, interrupt = false } = {}) {
  const prompt = $('prompt').value;
  const agentId = activeChatId;
  const agent = currentAgent();
  const images = [...draftImages];
  const activeReply = replyTarget ? { ...replyTarget } : null;
  if (sending || !agentId || !agent || (!prompt.trim() && !images.length)) return;
  const busy = agent.status === 'running' || agent.status === 'stopping';
  const canSteer = Boolean(agent.can_steer && !agent.archived);
  const queue = interrupt || $('queue').checked || (busy && !canSteer);
  const doSteer = !interrupt && (forceSteer || (canSteer && !$('queue').checked));
  const steerRunId = doSteer ? currentActiveRunId(agentId) : undefined;
  if (doSteer && !prompt.trim()) {
    report({ message: '插话纠偏需要输入文字指令' });
    return;
  }
  sending = true;
  renderChatHeader();
  report();
  try {
    const attachments = [];
    if (images.some(draft => !draft.id)) report({ message: '正在上传附件…' }, 'notice', 'info');
    for (const image of images) attachments.push(await uploadDraft(image));
    if (doSteer) {
      await api('/agents/' + agentId + '/steer', 'POST', {
        prompt, attachments,
        ...(steerRunId ? { runId: steerRunId } : {}),
        ...(activeReply?.runId ? { replyToRunId: activeReply.runId } : {}),
      });
      if (agentId === activeChatId) {
        report({ message: '已发送实时插话纠偏' }, 'notice', 'info');
        setTimeout(() => { if ($('notice').textContent === '已发送实时插话纠偏') report(); }, 1800);
        if ($('prompt').value === prompt) {
          $('prompt').value = '';
          autoResizePrompt();
        }
        if (replyTarget?.runId === activeReply?.runId) clearReplyTarget();
        removeDraftImages(images);
      }
      return;
    }
    const topicId = activeTopicId || undefined;
    const replyToRunId = activeReply?.runId || undefined;
    const signature = JSON.stringify([agentId, prompt, attachments, topicId ?? null, replyToRunId ?? null, interrupt]);
    if (pendingMessage?.signature !== signature) pendingMessage = { signature, key: generateId() };
    const run = await api('/agents/' + agentId + '/send', 'POST', {
      prompt, queue, interrupt, attachments, idempotencyKey: pendingMessage.key,
      ...(topicId ? { topicId } : {}),
      ...(replyToRunId ? { replyToRunId } : {}),
    });
    pendingMessage = undefined;
    if (agentId === activeChatId) {
      if (topicId) loadTopics().catch(() => {});
      if (interrupt) {
        report({ message: '已打断当前轮次，正在同一会话中执行新指令' }, 'notice', 'info');
        setTimeout(() => { if ($('notice').textContent === '已打断当前轮次，正在同一会话中执行新指令') report(); }, 2400);
      } else if (run.status === 'queued') {
        report({ message: '已加入队列，将在当前轮次完成后优先执行' }, 'notice', 'info');
        setTimeout(() => { if ($('notice').textContent === '已加入队列，将在当前轮次完成后优先执行') report(); }, 2200);
      } else {
        report();
      }
      if ($('prompt').value === prompt) {
        $('prompt').value = '';
        autoResizePrompt();
      }
      if (replyTarget?.runId === activeReply?.runId) clearReplyTarget();
      removeDraftImages(images);
      if (!runs.has(run.id)) runs.set(run.id, run);
      scheduleHistory();
    }
  } catch (error) { report(error); }
  finally {
    sending = false;
    renderChatHeader();
  }
}

composer.onsubmit = event => {
  event.preventDefault();
  void submitPrompt();
};
$('steer').onclick = () => void submitPrompt({ forceSteer: true });
$('interrupt-send').onclick = () => void submitPrompt({ interrupt: true });
$('queue').onchange = () => renderChatHeader(false);

$('cancel-reply')?.addEventListener('click', () => {
  clearReplyTarget();
  $('prompt')?.focus();
});

$('prompt').onkeydown = event => {
  if (event.key === 'Escape' && replyTarget && !event.isComposing) {
    event.preventDefault();
    event.stopPropagation();
    clearReplyTarget();
    return;
  }
  if (event.key === 'Enter' && event.ctrlKey && !event.isComposing) {
    event.preventDefault();
    composer.requestSubmit();
  }
};
$('stop').onclick = async () => {
  const runId = currentActiveRunId(activeChatId);
  try { await api('/agents/' + activeChatId + '/stop', 'POST', runId ? { runId } : {}); } catch (error) { report(error); }
};

/* ---------- Agent Create/Edit Modal & Directory Picker ---------- */
function dialogValues(form) {
  return Object.fromEntries(fields.map(key => [key, form.elements[key].value]));
}

function renderSshHostPicker(currentHost = '') {
  const picker = $('ssh-host-picker');
  if (!picker) return;
  picker.replaceChildren(new Option(sshHosts.length ? '从 ~/.ssh/config 选择已有主机…' : '未检测到 ~/.ssh/config 主机，请手输', ''));
  for (const h of sshHosts) {
    const meta = [h.user, h.hostName].filter(Boolean).join('@');
    picker.add(new Option(meta ? `${h.alias} (${meta})` : h.alias, h.alias));
  }
  picker.value = sshHosts.some(h => h.alias === currentHost) ? currentHost : '';
}

async function loadSshHosts() {
  try {
    const res = await api('/fs/ssh-hosts');
    sshHosts = Array.isArray(res?.hosts) ? res.hosts : [];
    renderSshHostPicker($('agent-form')?.elements?.sshHost?.value ?? '');
  } catch { /* ignore */ }
}

function resetSshProbeUi(text = '', tone = '') {
  const statusEl = $('ssh-probe-status');
  statusEl.textContent = text;
  if (tone) statusEl.dataset.tone = tone;
  else delete statusEl.dataset.tone;
  const bootBtn = $('ssh-bootstrap-btn');
  bootBtn.hidden = true;
  bootBtn.disabled = true;
}

$('ssh-host-picker').onchange = event => {
  const alias = event.currentTarget.value;
  if (alias) {
    $('agent-form').elements.sshHost.value = alias;
    resetSshProbeUi();
  }
};
$('agent-form').elements.sshHost.addEventListener('input', () => resetSshProbeUi());
$('agent-form').elements.remoteBin.addEventListener('input', () => resetSshProbeUi());

function updateDirectoryFields(form) {
  const remote = form.elements.engine.value === 'opencode-ssh';
  const isCodex = form.elements.engine.value === 'codex';
  $('ssh-fields').hidden = !remote;
  $('codex-slim-fields').hidden = !isCodex;
  form.elements.sshHost.disabled = form.elements.remoteBin.disabled = !remote;
  form.elements.useKeyProxy.disabled = form.elements.standaloneCli.disabled = !remote;
  $('ssh-host-picker').disabled = !remote;
  $('ssh-probe-btn').disabled = !remote;
  if (!remote) resetSshProbeUi();
  form.elements.sshHost.required = remote;
  if (remote) nativeRequest?.abort();
  $('pick-directory').hidden = $('browse-directory').hidden = remote;
  $('pick-directory').disabled = remote || Boolean(nativeRequest);
  $('browse-directory').disabled = remote;
  form.elements.cwd.placeholder = remote ? '/home/user/project' : 'D:\\Project\\...';
}

$('ssh-probe-btn').onclick = async () => {
  const form = $('agent-form');
  const sshHost = form.elements.sshHost.value.trim();
  if (!sshHost) {
    resetSshProbeUi('请先填写或选择 SSH 主机别名', 'error');
    return;
  }
  const remoteBin = form.elements.remoteBin.value.trim();
  const probeBtn = $('ssh-probe-btn');
  const bootBtn = $('ssh-bootstrap-btn');
  probeBtn.disabled = true;
  bootBtn.hidden = true;
  bootBtn.disabled = true;
  resetSshProbeUi(`正在检测 ${sshHost}…`, 'info');
  try {
    const res = await api('/ssh/probe', 'POST', { sshHost, ...(remoteBin ? { remoteBin } : {}) });
    if (!res.reachable) {
      resetSshProbeUi(`SSH 无法连通：${res.error || '请检查免密登录与网络'}`, 'error');
      return;
    }
    const envMeta = [res.os, res.arch].filter(Boolean).join(' ');
    if (res.installed) {
      if (!remoteBin && res.binPath) form.elements.remoteBin.value = res.binPath;
      const ver = res.version ? ` v${res.version.replace(/^v/i, '')}` : '';
      resetSshProbeUi(`SSH 连通（${envMeta}）· 已安装 OpenCode${ver}（${res.binPath}）`, 'success');
    } else {
      resetSshProbeUi(`SSH 连通（${envMeta}）· 未检测到 OpenCode，可点击左侧按钮一键安装`, 'warn');
      bootBtn.hidden = false;
      bootBtn.disabled = false;
    }
  } catch (error) {
    resetSshProbeUi(`检测失败：${error.message}`, 'error');
  } finally {
    probeBtn.disabled = form.elements.engine.value !== 'opencode-ssh';
  }
};

$('ssh-bootstrap-btn').onclick = async () => {
  const form = $('agent-form');
  const sshHost = form.elements.sshHost.value.trim();
  if (!sshHost) return;
  const probeBtn = $('ssh-probe-btn');
  const bootBtn = $('ssh-bootstrap-btn');
  probeBtn.disabled = true;
  bootBtn.disabled = true;
  const origText = bootBtn.textContent;
  bootBtn.textContent = '正在安装…';
  const statusEl = $('ssh-probe-status');
  statusEl.textContent = `正在远端 ${sshHost} 安装 OpenCode（官方安装器，最长约 2 分钟）…`;
  statusEl.dataset.tone = 'info';
  try {
    const res = await api('/ssh/bootstrap', 'POST', { sshHost, method: 'auto' });
    if (res.binPath) form.elements.remoteBin.value = res.binPath;
    if (!form.elements.useKeyProxy.checked) form.elements.useKeyProxy.checked = true;
    if (!form.elements.standaloneCli.checked) form.elements.standaloneCli.checked = true;
    const ver = res.version ? ` v${res.version.replace(/^v/i, '')}` : '';
    resetSshProbeUi(`安装完成 · OpenCode${ver}（${res.binPath || 'opencode'}），已自动勾选本机密钥代理与独立 CLI`, 'success');
    notifyGlobal(`已在 ${sshHost} 安装 OpenCode${ver}`, 'success');
  } catch (error) {
    statusEl.textContent = `安装失败：${error.message}`;
    statusEl.dataset.tone = 'error';
    bootBtn.hidden = false;
    bootBtn.disabled = false;
  } finally {
    bootBtn.textContent = origText;
    probeBtn.disabled = form.elements.engine.value !== 'opencode-ssh';
  }
};

function syncRoleParentFields(form) {
  const isGm = form.elements.role.value === 'gm';
  form.elements.parent_agent_id.disabled = isGm;
  if (isGm) form.elements.parent_agent_id.value = '';
}

function showDialog(agent, defaultParent = null) {
  editing = agent?.id;
  const form = $('agent-form');
  form.reset();
  dialogExtra = JSON.parse(agent?.extra_config_json ?? 'null') ?? {};
  form.elements.sshHost.value = dialogExtra.sshHost ?? '';
  form.elements.remoteBin.value = dialogExtra.remoteBin ?? '';
  form.elements.useKeyProxy.checked = Boolean(dialogExtra.useKeyProxy);
  form.elements.standaloneCli.checked = Boolean(dialogExtra.standaloneCli);
  form.elements.disableApps.checked = Boolean(dialogExtra.disableApps);
  form.elements.keepDesktopPlugins.checked = Boolean(dialogExtra.keepDesktopPlugins);
  resetSshProbeUi();
  renderSshHostPicker(dialogExtra.sshHost ?? '');
  form.elements.system_prompt.value = agent?.system_prompt ?? '';
  form.elements.require_approval.checked = Boolean(agent?.require_approval);

  if (agent) {
    for (const key of ['name', 'role', 'engine', 'cwd']) form.elements[key].value = agent[key];
  } else if (defaultParent) {
    form.elements.role.value = defaultParent.role === 'gm' ? 'manager' : 'worker';
    form.elements.cwd.value = defaultParent.cwd;
  } else {
    form.elements.role.value = 'manager';
    if (platformSettings?.default_cwd) form.elements.cwd.value = platformSettings.default_cwd;
  }

  dialogEngine = form.elements.engine.value;
  dialogDrafts = new Map();
  renderSettings(key => form.elements[key], dialogEngine, agent ?? {});
  updateDirectoryFields(form);
  form.elements.role.disabled = Boolean(agent);

  const isDescendantAgent = (ancestorId, targetId) => {
    if (!ancestorId || !targetId || ancestorId === targetId) return false;
    const byId = new Map(allAgents.map(a => [a.id, a]));
    const visited = new Set([targetId]);
    let cur = byId.get(targetId);
    while (cur?.parent_agent_id) {
      if (cur.parent_agent_id === ancestorId) return true;
      if (visited.has(cur.parent_agent_id)) break;
      visited.add(cur.parent_agent_id);
      cur = byId.get(cur.parent_agent_id);
    }
    return false;
  };
  const primaryGm = allAgents.find(a => a.role === 'gm');
  for (const [key, empty] of [['parent_agent_id', '无上级'], ['auto_report_to', '关闭自动汇报']]) {
    const select = form.elements[key];
    select.replaceChildren(new Option(empty, ''));
    const candidates = allAgents.filter(target => {
      if (target.id === agent?.id) return false;
      if (key === 'parent_agent_id') {
        if (target.role === 'worker') return false;
        if (agent && isDescendantAgent(agent.id, target.id)) return false;
      }
      return true;
    });
    for (const target of candidates) {
      select.add(new Option(target.name + ' · ' + roleNames[target.role] + (target.archived ? ' · 已归档' : ''), target.id));
    }
    if (agent) select.value = agent[key] ?? '';
    else if (defaultParent) select.value = defaultParent.id;
    else if (primaryGm && form.elements.role.value !== 'gm') select.value = primaryGm.id;
    else select.value = '';
  }

  form.elements.pinned.checked = Boolean(agent?.pinned);
  form.elements.archived.checked = Boolean(agent?.archived);
  syncRoleParentFields(form);
  $('delete-agent').hidden = !agent;
  $('dialog-title').textContent = agent ? '角色设置' : (defaultParent ? '为「' + defaultParent.name + '」新建下属' : '新建角色');
  report(null, 'dialog-notice');
  $('agent-dialog').showModal();
}

$('new-agent').onclick = () => showDialog();
$('edit-agent').onclick = () => showDialog(currentAgent());
$('cancel-dialog').onclick = () => $('agent-dialog').close();
$('close-agent-x').onclick = () => $('agent-dialog').close();
$('agent-dialog').onclose = () => nativeRequest?.abort();

$('agent-form').elements.role.onchange = () => syncRoleParentFields($('agent-form'));

$('agent-form').elements.engine.onchange = event => {
  const form = $('agent-form');
  const values = dialogValues(form);
  dialogDrafts.set(dialogEngine, values);
  dialogEngine = event.currentTarget.value;
  renderSettings(key => form.elements[key], dialogEngine, {
    effort: values.effort, permission_mode: values.permission_mode, ...dialogDrafts.get(dialogEngine),
  });
  updateDirectoryFields(form);
};
$('agent-form').elements.model.onchange = () => {
  const form = $('agent-form');
  renderSettings(key => form.elements[key], form.elements.engine.value, dialogValues(form));
};

const cwdInput = $('agent-form').elements.cwd;
$('pick-directory').onclick = async () => {
  const button = $('pick-directory');
  const request = nativeRequest = new AbortController();
  button.disabled = true;
  report(null, 'dialog-notice');
  try {
    const result = await api('/fs/pick-directory', 'POST', { initialDir: cwdInput.value.trim() }, request.signal);
    if (!result.cancelled && !request.signal.aborted && $('agent-dialog').open) cwdInput.value = result.path;
  } catch (error) {
    if (!request.signal.aborted) report(error, 'dialog-notice');
  } finally {
    nativeRequest = undefined;
    updateDirectoryFields($('agent-form'));
  }
};

function updateDirectoryActions(loading) {
  $('directory-up').disabled = loading || !directoryListing?.path;
  $('directory-choose').disabled = loading || !directoryListing?.path;
}

const folderIcon = '<svg class="icon" viewBox="0 0 24 24" fill="currentColor"><path d="M10 4H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-8l-2-2z"/></svg>';

async function browseDirectories(path = '', initial = false) {
  const dialog = $('directory-dialog');
  const version = ++directoryVersion;
  const active = () => dialog.open && version === directoryVersion;
  const list = $('directory-list');
  updateDirectoryActions(true);
  report(null, 'directory-notice');
  try {
    const result = await api('/fs/list?path=' + encodeURIComponent(path));
    if (!active()) return;
    directoryListing = result;
    $('directory-path').textContent = result.path ?? '本机盘符';
    $('directory-path').title = result.path ?? '';
    list.replaceChildren(...result.directories.map(dir => {
      const button = el('button', 'dir-row');
      button.type = 'button';
      button.innerHTML = folderIcon;
      button.append(el('span', '', dir.name));
      button.onclick = () => browseDirectories(dir.path);
      return button;
    }));
    if (!result.directories.length) list.append(el('div', 'dir-empty', '此目录下没有子文件夹'));
  } catch (error) {
    if (!active()) return;
    if (initial && path) return browseDirectories();
    report(error, 'directory-notice');
  } finally {
    if (active()) updateDirectoryActions(false);
  }
}

$('browse-directory').onclick = () => {
  nativeRequest?.abort();
  activeDirInput = cwdInput;
  directoryListing = undefined;
  $('directory-path').textContent = '正在读取…';
  $('directory-list').replaceChildren();
  $('directory-dialog').showModal();
  browseDirectories(cwdInput.value.trim(), true);
};
$('directory-roots').onclick = () => browseDirectories();
$('directory-up').onclick = () => browseDirectories(directoryListing.parent ?? '');
$('directory-cancel').onclick = () => $('directory-dialog').close();
$('close-dir-x').onclick = () => $('directory-dialog').close();
$('directory-choose').onclick = () => {
  const target = activeDirInput ?? cwdInput;
  target.value = directoryListing.path;
  if (target === settingsDirInput) settingsFormDirty = true;
  $('directory-dialog').close();
};

$('lightbox-close').onclick = () => $('lightbox-dialog').close();
bindBackdropClose($('lightbox-dialog'));

$('agent-form').onsubmit = async event => {
  event.preventDefault();
  if (savingAgent) return;
  const form = event.currentTarget;
  const submitBtn = form.querySelector('button[type="submit"]');
  savingAgent = true;
  if (submitBtn) submitBtn.disabled = true;
  const values = Object.fromEntries(new FormData(form));
  if (form.elements.role.value === 'gm') values.parent_agent_id = '';
  const nextExtra = { ...dialogExtra };
  if (values.engine === 'opencode-ssh') {
    delete nextExtra.disableApps;
    delete nextExtra.keepDesktopPlugins;
    nextExtra.sshHost = values.sshHost.trim();
    const remoteBin = values.remoteBin.trim();
    if (remoteBin) nextExtra.remoteBin = remoteBin;
    else delete nextExtra.remoteBin;
    if (form.elements.useKeyProxy.checked) nextExtra.useKeyProxy = true;
    else delete nextExtra.useKeyProxy;
    if (form.elements.standaloneCli.checked) nextExtra.standaloneCli = true;
    else delete nextExtra.standaloneCli;
  } else if (values.engine === 'codex') {
    delete nextExtra.sshHost;
    delete nextExtra.remoteBin;
    delete nextExtra.useKeyProxy;
    delete nextExtra.keyProxyProvider;
    delete nextExtra.standaloneCli;
    if (form.elements.disableApps.checked) nextExtra.disableApps = true;
    else delete nextExtra.disableApps;
    if (form.elements.keepDesktopPlugins.checked) nextExtra.keepDesktopPlugins = true;
    else delete nextExtra.keepDesktopPlugins;
  } else {
    delete nextExtra.sshHost;
    delete nextExtra.remoteBin;
    delete nextExtra.useKeyProxy;
    delete nextExtra.keyProxyProvider;
    delete nextExtra.standaloneCli;
    delete nextExtra.disableApps;
    delete nextExtra.keepDesktopPlugins;
  }
  values.extra_config_json = Object.keys(nextExtra).length ? nextExtra : null;
  delete values.sshHost;
  delete values.remoteBin;
  delete values.useKeyProxy;
  delete values.standaloneCli;
  delete values.disableApps;
  delete values.keepDesktopPlugins;
  values.effort = values.effort || null;
  if (bundledAgyEffort(values.engine, values.model)) values.effort = null;
  values.system_prompt = (values.system_prompt ?? '').trim() || null;
  values.require_approval = form.elements.require_approval.checked;
  values.pinned = form.elements.pinned.checked;
  values.archived = form.elements.archived.checked;
  try {
    const agent = await api(editing ? '/agents/' + editing : '/agents', editing ? 'PATCH' : 'POST', values);
    await loadAgents();
    $('agent-dialog').close();
    if (!editing) canvas.fitView(true);
    else if (activeChatId === agent.id && $('chat-dialog').open) renderChatHeader(true);
  } catch (error) { report(error, 'dialog-notice'); }
  finally {
    savingAgent = false;
    if (submitBtn) submitBtn.disabled = false;
  }
};

$('delete-agent').onclick = async () => {
  if (!confirm('确认删除该角色及其全部历史对话？此操作不可撤销。')) return;
  try {
    await api('/agents/' + editing, 'DELETE');
    if (activeChatId === editing) closeChatModal();
    await loadAgents();
    $('agent-dialog').close();
  } catch (error) { report(error, 'dialog-notice'); }
};

/* ---------- Right Sliding Activity & Approval Drawer ---------- */
function formatDuration(ms) {
  if (ms == null || !Number.isFinite(ms)) return '';
  if (ms < 1000) return ms + 'ms';
  const sec = ms / 1000;
  if (sec < 60) return sec.toFixed(1) + 's';
  return Math.floor(sec / 60) + 'm ' + Math.round(sec % 60) + 's';
}

async function decideApproval(runId, action, reason, buttons = []) {
  for (const b of buttons) b.disabled = true;
  try {
    await api('/runs/' + runId + '/' + action, 'POST', reason?.trim() ? { reason: reason.trim() } : {});
    draftApprovalReasons.delete('run:' + runId);
    await Promise.all([
      loadAgents(),
      $('activity-drawer').classList.contains('is-open') ? loadActivityPanel() : Promise.resolve(),
      activeChatId && $('chat-dialog').open ? loadHistory() : Promise.resolve(),
    ]);
  } catch (error) {
    notifyGlobal(error.message);
    report(error);
  } finally {
    for (const b of buttons) b.disabled = false;
  }
}

async function retryRunAction(runId, button) {
  if (retryingRuns.has(runId)) return;
  const idempotencyKey = 'retry:' + runId + ':' + generateId();
  retryingRuns.set(runId, idempotencyKey);
  if (button) button.disabled = true;
  try {
    await api('/runs/' + runId + '/retry', 'POST', { queue: true, idempotencyKey });
    await Promise.all([
      loadAgents(),
      $('activity-drawer').classList.contains('is-open') ? loadActivityPanel() : Promise.resolve(),
      activeChatId && $('chat-dialog').open ? loadHistory() : Promise.resolve(),
    ]);
  } catch (error) {
    notifyGlobal(error.message);
    report(error);
  } finally {
    retryingRuns.delete(runId);
    if (button) button.disabled = false;
  }
}

function formatScheduleTime(iso) {
  if (!iso) return '未安排';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const now = new Date();
  const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (sameDay(d, now)) return '今天 ' + hm;
  if (sameDay(d, tomorrow)) return '明天 ' + hm;
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${hm}`;
}

function renderScheduleDrawer(list) {
  const toolbar = el('div', 'schedule-toolbar');
  const enabledCount = scheduleItems.filter(s => s.enabled).length;
  toolbar.append(el('span', '', `共 ${scheduleItems.length} 项（已启用 ${enabledCount} 项）`));
  const addBtn = el('button', 'btn btn-primary', '+ 新建定时任务');
  addBtn.type = 'button';
  addBtn.onclick = () => openScheduleDialog();
  toolbar.append(addBtn);

  if (!scheduleItems.length) {
    list.replaceChildren(toolbar, el('div', 'drawer-empty', '还没有定时任务，点击右上角创建（例如每天定时巡检或汇总日报）'));
    return;
  }

  const cards = scheduleItems.map(item => {
    const card = el('div', 'act-card is-schedule' + (item.enabled ? '' : ' is-disabled'));

    const top = el('div', 'act-top');
    const title = el('div', 'act-route');
    title.append(el('span', 'truncate', item.name));

    const toggle = el('label', 'toggle-label');
    toggle.title = item.enabled ? '已启用（点击暂停）' : '已暂停（点击启用）';
    const checkbox = el('input');
    checkbox.type = 'checkbox';
    checkbox.checked = Boolean(item.enabled);
    checkbox.onchange = async () => {
      checkbox.disabled = true;
      try {
        await api('/schedules/' + item.id, 'PATCH', { enabled: checkbox.checked });
        await Promise.all([loadAgents(), loadActivityPanel()]);
      } catch (error) {
        checkbox.checked = !checkbox.checked;
        notifyGlobal(error.message);
      } finally {
        checkbox.disabled = false;
      }
    };
    toggle.append(checkbox, el('span', 'toggle-track'));
    top.append(title, toggle);
    card.append(top);

    const hasCheck = Boolean(item.check_command?.trim());
    const pureScript = hasCheck && item.notify_on_output === 0;
    const sub = el('div', 'sched-sub');
    const rolePill = el('span', 'pill pill-role', item.agent_name || '角色');
    rolePill.dataset.role = item.agent_role || 'manager';
    const mode = item.session_mode || 'ephemeral';
    const modeTag = el('span', 'mode-tag', sessionModeLabels[mode] ?? mode);
    modeTag.dataset.mode = mode;
    const isOneShot = Boolean(item.one_shot || item.cron_expr === '@once');
    const exprLabel = isOneShot
      ? (item.cron_expr && item.cron_expr !== '@once' ? '单次 · ' + item.cron_expr : '一次性')
      : item.cron_expr;
    sub.append(rolePill, el('code', 'cron-expr-badge', exprLabel));
    if (hasCheck) {
      const kindBadge = el('span', 'sched-kind-badge' + (pureScript ? ' is-pure' : ''), pureScript ? '纯脚本' : '脚本哨兵');
      sub.append(kindBadge);
    }
    if (!pureScript) sub.append(modeTag);
    if (item.agent_archived) sub.append(el('span', 'pill pill-status', '角色已归档'));
    card.append(sub);

    if (hasCheck) {
      const cmdLine = el('div', 'sched-cmd', '$ ' + item.check_command);
      cmdLine.title = item.check_command + (item.check_cwd ? `\n工作目录：${item.check_cwd}` : '');
      card.append(cmdLine);
    }
    if (item.prompt?.trim()) card.append(el('div', 'act-text', item.prompt));
    if (item.last_error) card.append(el('div', 'act-err', '上次失败：' + item.last_error));

    const checkStatusLabels = {
      notified: '发现变化已唤醒',
      skipped: '无变化跳过',
      ok: '脚本已执行',
      error: '脚本异常',
    };
    const meta = el('div', 'act-meta');
    const nextLabel = item.enabled
      ? '下次：' + formatScheduleTime(item.next_run_at)
      : (isOneShot && item.last_run_at ? '已执行（一次性）' : '已暂停');
    const lastSuffix = hasCheck && item.last_check_status && checkStatusLabels[item.last_check_status]
      ? `（${checkStatusLabels[item.last_check_status]}）`
      : '';
    meta.append(
      el('span', '', nextLabel),
      el('span', '', item.last_run_at ? '上次：' + formatScheduleTime(item.last_run_at) + lastSuffix : '尚未触发')
    );
    card.append(meta);

    const actions = el('div', 'act-actions');
    const runBtn = el('button', 'act-btn approve', hasCheck ? '▶ 立即巡检' : '▶ 立即执行');
    runBtn.type = 'button';
    runBtn.disabled = Boolean(item.agent_archived);
    runBtn.onclick = async () => {
      runBtn.disabled = true;
      try {
        const res = await api('/schedules/' + item.id + '/run', 'POST');
        if (res?.checkStatus === 'skipped') {
          notifyGlobal(`巡检完成「${item.name}」：无变化，未唤醒角色`, 'info');
        } else if (res?.checkStatus === 'notified') {
          notifyGlobal(`巡检发现变化「${item.name}」：已唤醒「${item.agent_name || '角色'}」处理`, 'success');
        } else if (res?.checkStatus === 'ok') {
          notifyGlobal(`脚本任务「${item.name}」执行成功`, 'success');
        } else {
          notifyGlobal(`已触发定时任务「${item.name}」`, 'success');
        }
        await Promise.all([loadAgents(), loadActivityPanel()]);
      } catch (error) {
        notifyGlobal(error.message);
        await loadActivityPanel().catch(() => {});
      } finally {
        runBtn.disabled = Boolean(item.agent_archived);
      }
    };
    const editBtn = el('button', 'act-btn', '编辑');
    editBtn.type = 'button';
    editBtn.onclick = () => openScheduleDialog(item);
    const locBtn = el('button', 'act-btn', '定位节点');
    locBtn.type = 'button';
    locBtn.onclick = () => canvas.focusAgent(item.agent_id);
    const delBtn = el('button', 'act-btn reject', '删除');
    delBtn.type = 'button';
    delBtn.onclick = async () => {
      if (!confirm(`确认删除定时任务「${item.name}」？`)) return;
      try {
        await api('/schedules/' + item.id, 'DELETE');
        await Promise.all([loadAgents(), loadActivityPanel()]);
      } catch (error) {
        notifyGlobal(error.message);
      }
    };
    actions.append(runBtn, editBtn, locBtn, delBtn);
    card.append(actions);
    return card;
  });

  list.replaceChildren(toolbar, ...cards);
}

async function respondInteractionAction(id, payload, buttons = []) {
  for (const b of buttons) b.disabled = true;
  try {
    await api('/interactions/' + id + '/respond', 'POST', payload);
    clearInteractionDrafts(id);
    notifyGlobal('已提交回复，角色继续执行', 'success');
    await Promise.all([
      loadAgents(),
      $('activity-drawer').classList.contains('is-open') ? loadActivityPanel() : Promise.resolve(),
      activeChatId && $('chat-dialog').open ? loadHistory() : Promise.resolve(),
    ]);
  } catch (error) {
    notifyGlobal(error.message);
    report(error);
  } finally {
    for (const b of buttons) b.disabled = false;
  }
}

function buildInteractionCard(item, { showAgent = false } = {}) {
  const isInternal = item.assignee_type === 'agent';
  const card = el('div', 'interaction-card' + (isInternal ? ' is-internal' : ''));
  const params = item.params ?? {};

  const head = el('div', 'interaction-head');
  const title = el('div', 'interaction-title');
  title.append(
    el('span', 'interaction-badge', interactionLabels[item.kind] ?? item.kind),
    ...(showAgent ? [el('span', '', item.agent_name || 'Codex')] : [])
  );
  head.append(
    title,
    isInternal
      ? el('span', 'assignee-pill', `正由「${item.assignee_name || '上级'}」审理中`)
      : el('span', 'act-status', '等待你确认')
  );
  card.append(head);

  const trailBox = buildEscalationTrail(parseTrail(item.escalation_trail));
  if (trailBox) card.append(trailBox);

  if (item.kind === 'command_approval') {
    if (params.reason) card.append(el('div', 'interaction-desc', params.reason));
    if (params.command) card.append(el('pre', 'interaction-code', params.command));
    if (params.cwd) card.append(el('div', 'field-hint', '目录：' + params.cwd));
    const actions = el('div', 'act-actions');
    const b1 = el('button', 'act-btn approve', '✓ 允许本次');
    const b2 = el('button', 'act-btn approve', '✓ 本会话放行');
    const b3 = el('button', 'act-btn reject', '✕ 拒绝');
    for (const b of [b1, b2, b3]) b.type = 'button';
    b1.onclick = () => respondInteractionAction(item.id, { decision: 'accept' }, [b1, b2, b3]);
    b2.onclick = () => respondInteractionAction(item.id, { decision: 'acceptForSession' }, [b1, b2, b3]);
    b3.onclick = () => respondInteractionAction(item.id, { decision: 'decline' }, [b1, b2, b3]);
    actions.append(b1, b2, b3);
    if (showAgent) {
      const chatBtn = el('button', 'act-btn', '打开对话');
      chatBtn.type = 'button';
      chatBtn.onclick = () => openChatModal(item.agent_id);
      actions.append(chatBtn);
    }
    card.append(actions);
  } else if (item.kind === 'file_approval') {
    if (params.reason) card.append(el('div', 'interaction-desc', params.reason));
    if (params.grantRoot) card.append(el('pre', 'interaction-code', '目录授权：' + params.grantRoot));
    const actions = el('div', 'act-actions');
    const b1 = el('button', 'act-btn approve', '✓ 允许本次');
    const b2 = el('button', 'act-btn approve', '✓ 本会话放行');
    const b3 = el('button', 'act-btn reject', '✕ 拒绝');
    for (const b of [b1, b2, b3]) b.type = 'button';
    b1.onclick = () => respondInteractionAction(item.id, { decision: 'accept' }, [b1, b2, b3]);
    b2.onclick = () => respondInteractionAction(item.id, { decision: 'acceptForSession' }, [b1, b2, b3]);
    b3.onclick = () => respondInteractionAction(item.id, { decision: 'decline' }, [b1, b2, b3]);
    actions.append(b1, b2, b3);
    card.append(actions);
  } else if (item.kind === 'permissions_approval') {
    if (params.reason) card.append(el('div', 'interaction-desc', params.reason));
    if (params.permissions) card.append(el('pre', 'interaction-code', JSON.stringify(params.permissions, null, 2)));
    const actions = el('div', 'act-actions');
    const b1 = el('button', 'act-btn approve', '✓ 本轮放行');
    const b2 = el('button', 'act-btn approve', '✓ 本会话放行');
    const b3 = el('button', 'act-btn reject', '✕ 拒绝');
    for (const b of [b1, b2, b3]) b.type = 'button';
    b1.onclick = () => respondInteractionAction(item.id, { accept: true, scope: 'turn' }, [b1, b2, b3]);
    b2.onclick = () => respondInteractionAction(item.id, { accept: true, scope: 'session' }, [b1, b2, b3]);
    b3.onclick = () => respondInteractionAction(item.id, { accept: false, scope: 'turn' }, [b1, b2, b3]);
    actions.append(b1, b2, b3);
    card.append(actions);
  } else if (item.kind === 'mcp_elicitation') {
    if (params.serverName) card.append(el('span', 'cron-expr-badge', '连接器 / MCP：' + params.serverName));
    if (params.message) card.append(el('div', 'interaction-desc', params.message));
    if (typeof params.url === 'string' && params.url.trim()) {
      const rawUrl = params.url.trim();
      if (/^https?:\/\//i.test(rawUrl)) {
        const link = el('a', 'interaction-link', rawUrl);
        link.href = rawUrl;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        card.append(link);
      } else {
        card.append(el('div', 'interaction-desc', rawUrl));
      }
    }
    const requiredFields = new Set(Array.isArray(params.requestedSchema?.required) ? params.requestedSchema.required : []);
    const formInputs = new Map();
    const props = params.requestedSchema?.properties;
    if (props && typeof props === 'object') {
      for (const [key, def] of Object.entries(props)) {
        const qBox = el('div', 'interaction-question');
        qBox.append(el('label', 'interaction-q-label', (def?.title || def?.description || key) + (requiredFields.has(key) ? ' *' : '')));
        const input = el('input', 'approval-reason-input');
        input.placeholder = def?.description || key;
        bindDraftInput(input, draftInteractionValues, `${item.id}:mcp:${key}`, def?.default !== undefined ? String(def.default) : '');
        formInputs.set(key, { input, type: def?.type, required: requiredFields.has(key) });
        qBox.append(input);
        card.append(qBox);
      }
    }
    const actions = el('div', 'act-actions');
    const canPersistSession = Array.isArray(params._meta?.persist) && params._meta.persist.includes('session');
    const b1 = el('button', 'act-btn approve', '✓ 确认继续');
    const bSession = canPersistSession ? el('button', 'act-btn approve', '✓ 本会话放行') : null;
    const b2 = el('button', 'act-btn reject', '✕ 拒绝');
    const allBtns = [b1, ...(bSession ? [bSession] : []), b2];
    for (const b of allBtns) b.type = 'button';
    const collectContent = () => {
      if (!formInputs.size) return { ok: true, content: null };
      const content = {};
      for (const [key, { input, type, required }] of formInputs) {
        const raw = input.value.trim();
        if (!raw) {
          if (required) {
            notifyGlobal(`请填写必填字段：${key}`);
            input.focus();
            return { ok: false };
          }
          continue;
        }
        if (type === 'boolean') {
          if (!['true', 'false'].includes(raw.toLowerCase())) {
            notifyGlobal(`字段 ${key} 需要填写 true 或 false`);
            input.focus();
            return { ok: false };
          }
          content[key] = raw.toLowerCase() === 'true';
        } else if (type === 'number' || type === 'integer') {
          const parsed = Number(raw);
          if (!Number.isFinite(parsed) || (type === 'integer' && !Number.isInteger(parsed))) {
            notifyGlobal(`字段 ${key} 需要填写有效${type === 'integer' ? '整数' : '数字'}`);
            input.focus();
            return { ok: false };
          }
          content[key] = parsed;
        } else {
          content[key] = input.value;
        }
      }
      return { ok: true, content };
    };
    b1.onclick = () => {
      const res = collectContent();
      if (!res.ok) return;
      respondInteractionAction(item.id, { action: 'accept', content: res.content }, allBtns);
    };
    if (bSession) {
      bSession.onclick = () => {
        const res = collectContent();
        if (!res.ok) return;
        respondInteractionAction(item.id, { action: 'accept', content: res.content, _meta: { persist: 'session' } }, allBtns);
      };
    }
    b2.onclick = () => respondInteractionAction(item.id, { action: 'decline' }, allBtns);
    actions.append(...allBtns);
    card.append(actions);
  } else if (item.kind === 'user_input') {
    const questions = Array.isArray(params.questions) ? params.questions : [];
    const inputs = new Map();
    for (const q of questions) {
      const qBox = el('div', 'interaction-question');
      qBox.append(el('div', 'interaction-q-label', (q.header ? q.header + ' · ' : '') + (q.question || q.id)));
      const input = el('input', 'approval-reason-input');
      input.placeholder = '输入你的回复，或点击上方选项';
      const draftKey = `${item.id}:q:${q.id}`;
      bindDraftInput(input, draftInteractionValues, draftKey);
      inputs.set(q.id, input);
      if (Array.isArray(q.options) && q.options.length) {
        const optRow = el('div', 'interaction-options');
        for (const opt of q.options) {
          const optBtn = el('button', 'interaction-opt-btn' + (input.value === opt.label ? ' is-picked' : ''), opt.label);
          optBtn.type = 'button';
          if (opt.description) optBtn.title = opt.description;
          optBtn.onclick = () => {
            input.value = opt.label;
            draftInteractionValues.set(draftKey, opt.label);
            optRow.querySelectorAll('.interaction-opt-btn').forEach(b => b.classList.toggle('is-picked', b === optBtn));
          };
          optRow.append(optBtn);
        }
        qBox.append(optRow);
      }
      qBox.append(input);
      card.append(qBox);
    }
    const actions = el('div', 'act-actions');
    const submitBtn = el('button', 'act-btn approve', '✓ 提交回复');
    const skipBtn = el('button', 'act-btn', '跳过');
    submitBtn.type = 'button';
    skipBtn.type = 'button';
    submitBtn.onclick = () => {
      const answers = {};
      for (const [qid, input] of inputs) {
        const val = input.value.trim();
        if (val) answers[qid] = { answers: [val] };
      }
      respondInteractionAction(item.id, { answers }, [submitBtn, skipBtn]);
    };
    skipBtn.onclick = () => respondInteractionAction(item.id, { answers: {} }, [submitBtn, skipBtn]);
    actions.append(submitBtn, skipBtn);
    card.append(actions);
  } else if (item.kind === 'acp_permission') {
    const toolCall = params.toolCall ?? {};
    const titleText = toolCall.title || toolCall.name || toolCall.kind || '工具调用权限请求';
    card.append(el('div', 'interaction-desc', titleText));
    if (toolCall.rawInput && Object.keys(toolCall.rawInput).length) {
      const summary = toolCall.rawInput.command || toolCall.rawInput.target
        ? [toolCall.rawInput.action, toolCall.rawInput.target, toolCall.rawInput.command].filter(Boolean).join(' · ')
        : JSON.stringify(toolCall.rawInput, null, 2);
      card.append(el('pre', 'interaction-code', summary));
    }
    const actions = el('div', 'act-actions');
    const options = Array.isArray(params.options) ? params.options : [];
    const btns = [];
    for (const opt of options) {
      const isAllow = String(opt.kind ?? '').startsWith('allow');
      const isReject = String(opt.kind ?? '').startsWith('reject');
      const btn = el('button', 'act-btn' + (isAllow ? ' approve' : isReject ? ' reject' : ''), opt.name || opt.optionId);
      btn.type = 'button';
      btns.push(btn);
      btn.onclick = () => respondInteractionAction(item.id, { optionId: opt.optionId }, btns);
      actions.append(btn);
    }
    const cancelBtn = el('button', 'act-btn', '取消');
    cancelBtn.type = 'button';
    btns.push(cancelBtn);
    cancelBtn.onclick = () => respondInteractionAction(item.id, { cancelled: true }, btns);
    actions.append(cancelBtn);
    if (showAgent) {
      const chatBtn = el('button', 'act-btn', '打开对话');
      chatBtn.type = 'button';
      chatBtn.onclick = () => openChatModal(item.agent_id);
      actions.append(chatBtn);
    }
    card.append(actions);
  } else if (item.kind === 'claude_permission') {
    const toolName = params.display_name || params.tool_name || '工具调用';
    const input = params.input ?? {};
    const titleParts = [toolName, params.description].filter(Boolean);
    card.append(el('div', 'interaction-desc', titleParts.join(' · ')));
    if (params.decision_reason) card.append(el('div', 'interaction-desc', params.decision_reason));
    if (params.tool_name === 'AskUserQuestion' && Array.isArray(input.questions) && input.questions.length) {
      const inputs = [];
      for (const q of input.questions) {
        const block = el('div', 'interaction-question');
        if (q.header) block.append(el('span', 'pill', q.header));
        block.append(el('div', 'interaction-q-text', q.question || '请回答'));
        let control;
        if (Array.isArray(q.options) && q.options.length) {
          control = el('select', 'interaction-select');
          for (const opt of q.options) {
            const label = opt.label || String(opt);
            control.add(new Option(opt.description ? `${label} — ${opt.description}` : label, label));
          }
        } else {
          control = el('input', 'interaction-input');
          control.placeholder = '输入你的回复';
        }
        bindDraftInput(control, draftInteractionInputs, `claude:${item.id}:${q.question}`);
        inputs.push({ key: q.question, control });
        block.append(control);
        card.append(block);
      }
      const actions = el('div', 'act-actions');
      const submitBtn = el('button', 'act-btn approve', '✓ 提交回复');
      const cancelBtn = el('button', 'act-btn reject', '✕ 拒绝');
      submitBtn.type = cancelBtn.type = 'button';
      submitBtn.onclick = () => {
        const answers = {};
        for (const { key, control } of inputs) {
          if (control.value.trim()) answers[key] = control.value.trim();
        }
        respondInteractionAction(item.id, { decision: 'accept', answers }, [submitBtn, cancelBtn]);
      };
      cancelBtn.onclick = () => respondInteractionAction(item.id, { decision: 'decline' }, [submitBtn, cancelBtn]);
      actions.append(submitBtn, cancelBtn);
      if (showAgent) {
        const chatBtn = el('button', 'act-btn', '打开对话');
        chatBtn.type = 'button';
        chatBtn.onclick = () => openChatModal(item.agent_id);
        actions.append(chatBtn);
      }
      card.append(actions);
    } else {
      if (input && Object.keys(input).length) {
        const summary = input.command || input.file_path || input.path
          ? [input.command, input.file_path || input.path, params.blocked_path].filter(Boolean).join('\n')
          : JSON.stringify(input, null, 2);
        card.append(el('pre', 'interaction-code', summary));
      }
      const actions = el('div', 'act-actions');
      const btns = [];
      const addBtn = (cls, label, payload) => {
        const btn = el('button', 'act-btn' + (cls ? ' ' + cls : ''), label);
        btn.type = 'button';
        btns.push(btn);
        btn.onclick = () => respondInteractionAction(item.id, payload, btns);
        actions.append(btn);
      };
      addBtn('approve', '✓ 允许本次', { decision: 'accept' });
      if (!params.suppress_always_allow_rule && Array.isArray(params.permission_suggestions) && params.permission_suggestions.length) {
        addBtn('approve', '✓ 本会话允许', { decision: 'acceptForSession' });
      }
      addBtn('reject', '✕ 拒绝', { decision: 'decline' });
      addBtn('', '取消', { decision: 'cancel' });
      if (showAgent) {
        const chatBtn = el('button', 'act-btn', '打开对话');
        chatBtn.type = 'button';
        chatBtn.onclick = () => openChatModal(item.agent_id);
        actions.append(chatBtn);
      }
      card.append(actions);
    }
  }
  return card;
}

function buildActivityCard(item) {
  const isPending = item.status === 'pending_approval';
  const isInternal = isPending && Boolean(item.approval_assignee_id);
  const card = el('div', 'act-card' + (isPending ? ' is-pending' : '') + (isInternal ? ' is-internal' : ''));

  const top = el('div', 'act-top');
  const route = el('div', 'act-route');
  const sender = item.from_agent_name || runSources[item.source] || item.source;
  route.append(
    el('span', 'truncate', sender),
    el('span', 'act-arrow', '→'),
    el('span', 'truncate', item.agent_name || '角色')
  );
  const statusBadge = isInternal
    ? el('span', 'assignee-pill', `正由「${item.assignee_name || '上级'}」审理中`)
    : el('span', 'act-status', runStates[item.status] ?? item.status);
  if (!isInternal) statusBadge.dataset.status = item.status;
  top.append(route, statusBadge);
  card.append(top);

  if (isPending) {
    const trailBox = buildEscalationTrail(parseTrail(item.escalation_trail_json));
    if (trailBox) card.append(trailBox);
  }

  const bodyText = item.prompt || '';
  if (bodyText) {
    const isLongApproval = isPending && (bodyText.split('\n').length > 5 || bodyText.length > 220);
    const expanded = isLongApproval && expandedApprovals.has(item.id);
    const textEl = el('div', 'act-text' + (expanded ? ' is-expanded' : ''), bodyText);
    card.append(textEl);
    if (isLongApproval) {
      const expandBtn = el('button', 'act-expand-btn', expanded ? '收起全文 ▴' : '展开全文 ▾');
      expandBtn.type = 'button';
      expandBtn.onclick = () => {
        const next = !textEl.classList.contains('is-expanded');
        textEl.classList.toggle('is-expanded', next);
        expandBtn.textContent = next ? '收起全文 ▴' : '展开全文 ▾';
        if (next) expandedApprovals.add(item.id);
        else expandedApprovals.delete(item.id);
      };
      card.append(expandBtn);
    }
  }

  if (item.error_message) card.append(el('div', 'act-err', '错误：' + item.error_message));
  else if (item.status === 'rejected' && item.approval_reason) card.append(el('div', 'act-err', '驳回：' + item.approval_reason));
  else if (item.final_text && !isPending) card.append(el('div', 'act-text', '回复：' + item.final_text));

  const meta = el('div', 'act-meta');
  const leftMeta = [
    item.agent_engine,
    formatDuration(item.duration_ms),
    item.total_tokens > 0 ? formatTokens(item.total_tokens) + ' tok' : '',
    item.chain_depth > 0 ? '链深 ' + item.chain_depth : '',
  ].filter(Boolean).join(' · ');
  const timeStr = new Date(item.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  meta.append(el('span', '', leftMeta), el('span', '', timeStr));
  card.append(meta);

  if (isPending) {
    const reasonInput = el('input', 'approval-reason-input');
    reasonInput.placeholder = isInternal ? '可选：越级批准备注或驳回原因' : '可选：填写批准备注或驳回原因';
    bindDraftInput(reasonInput, draftApprovalReasons, 'run:' + item.id);
    card.append(reasonInput);
    const actions = el('div', 'act-actions');
    const approveBtn = el('button', 'act-btn approve', isInternal ? '✓ 越级批准' : '✓ 批准放行');
    approveBtn.type = 'button';
    const rejectBtn = el('button', 'act-btn reject', '✕ 驳回');
    rejectBtn.type = 'button';
    approveBtn.onclick = () => decideApproval(item.id, 'approve', reasonInput.value, [approveBtn, rejectBtn]);
    rejectBtn.onclick = () => decideApproval(item.id, 'reject', reasonInput.value, [approveBtn, rejectBtn]);
    const locBtn = el('button', 'act-btn', '定位节点');
    locBtn.type = 'button';
    locBtn.onclick = () => canvas.focusAgent(item.agent_id);
    const chatBtn = el('button', 'act-btn', '查看对话');
    chatBtn.type = 'button';
    chatBtn.onclick = () => openChatModal(item.agent_id);
    actions.append(approveBtn, rejectBtn, locBtn, chatBtn);
    card.append(actions);
  } else {
    const actions = el('div', 'act-actions');
    const locBtn = el('button', 'act-btn', '定位节点');
    locBtn.type = 'button';
    locBtn.onclick = () => canvas.focusAgent(item.agent_id);
    const chatBtn = el('button', 'act-btn', '打开对话');
    chatBtn.type = 'button';
    chatBtn.onclick = () => openChatModal(item.agent_id);
    actions.append(locBtn, chatBtn);
    if (['failed', 'stopped', 'rejected'].includes(item.status)) {
      const retryBtn = el('button', 'act-btn', '↻ 重试');
      retryBtn.type = 'button';
      retryBtn.onclick = () => retryRunAction(item.id, retryBtn);
      actions.append(retryBtn);
    }
    card.append(actions);
  }

  return card;
}

function formatResetTime(iso) {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diffMin = Math.max(0, Math.round((ts - Date.now()) / 60000));
  const days = Math.floor(diffMin / 1440);
  const hours = Math.floor((diffMin % 1440) / 60);
  const mins = diffMin % 60;
  const rel = days > 0 ? `${days}天${hours}小时后` : hours > 0 ? `${hours}小时${mins}分后` : `${mins}分钟后`;
  const dt = new Date(ts);
  const abs = `${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')} ` +
    `${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`;
  return `${abs}（${rel}）`;
}

function quotaLevel(pct) {
  if (pct >= 90) return 'high';
  if (pct >= 70) return 'warn';
  return 'ok';
}

function buildQuotaBar(pct, tone = 'quota') {
  const safePct = Math.max(0, Math.min(100, pct ?? 0));
  const track = el('div', 'quota-bar-track');
  const fill = el('div', 'quota-bar-fill');
  fill.dataset.level = tone === 'share' ? 'share' : quotaLevel(safePct);
  fill.style.width = safePct + '%';
  track.append(fill);
  return track;
}

function renderQuotaDrawer(list) {
  const scrollPos = list.scrollTop;
  if (!quotaData && quotaLoading) {
    list.replaceChildren(el('div', 'drawer-empty', '正在查询引擎配额与消耗数据…'));
    return;
  }
  if (!quotaData && quotaError) {
    const box = el('div', 'drawer-empty');
    box.append(el('div', '', '加载额度失败：' + quotaError));
    const retry = el('button', 'act-btn', '↻ 重新加载');
    retry.type = 'button';
    retry.style.marginTop = '10px';
    retry.onclick = () => loadQuotaData({ refresh: true }).catch(err => notifyGlobal(err.message));
    box.append(retry);
    list.replaceChildren(box);
    return;
  }
  if (!quotaData) {
    list.replaceChildren(el('div', 'drawer-empty', '暂无额度数据，点击右上角刷新按钮查询'));
    return;
  }

  const nodes = [];
  const rateLimits = new Map((quotaData.usage?.recentRateLimitErrors ?? []).map(item => [item.engine, item]));

  const head = el('div', 'quota-section-head');
  head.append(el('span', 'drawer-section-label', '引擎账号实时配额'));
  if (quotaData.fetchedAt) {
    const t = new Date(quotaData.fetchedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    head.append(el('span', 'quota-updated-at', '更新于 ' + t));
  }
  nodes.push(head);

  for (const eng of quotaData.engines ?? []) {
    const card = el('div', 'quota-card' + (eng.supported ? ' is-live' : ' is-note'));
    const top = el('div', 'quota-card-top');
    const left = el('div', 'quota-card-title');
    const engBadge = el('span', 'pill pill-engine', eng.engine);
    engBadge.dataset.engine = eng.engine;
    left.append(engBadge);

    if (eng.supported && eng.ok) {
      if (eng.planType) left.append(el('span', 'quota-plan-pill', String(eng.planType).toUpperCase()));
      const limited = eng.ordinaryUsageAllowed === false || eng.spendControlReached || Boolean(eng.rateLimitReachedType);
      const st = el('span', 'quota-status-pill', limited ? '已受限' : '可用');
      st.dataset.level = limited ? 'high' : 'ok';
      left.append(st);
      top.append(left);

      const metaBadges = el('div', 'quota-badges');
      if (eng.credits?.hasCredits) {
        const bal = eng.credits.unlimited ? '无限' : (eng.credits.balance != null ? Math.round(eng.credits.balance).toLocaleString() : '—');
        metaBadges.append(el('span', 'quota-meta-chip', 'Credits ' + bal));
      }
      if (eng.resetCreditsAvailable > 0) {
        metaBadges.append(el('span', 'quota-meta-chip', `重置券 ×${eng.resetCreditsAvailable}`));
      }
      if (metaBadges.childNodes.length) top.append(metaBadges);
      card.append(top);

      const renderWindow = (win, prefix = '') => {
        const hasPct = win.usedPercent != null;
        const pct = hasPct ? win.usedPercent : 0;
        const row = el('div', 'quota-win-row');
        const label = prefix ? `${prefix} · ${win.label}` : win.label;
        row.append(el('span', 'quota-win-label', label), el('strong', 'quota-win-pct', hasPct ? `已用 ${pct}%` : '未知'));
        card.append(row, buildQuotaBar(pct, hasPct ? 'quota' : 'share'));
        const sub = el('div', 'quota-win-sub');
        sub.append(
          el('span', '', hasPct ? `剩余 ${Math.max(0, 100 - pct)}%` : '未返回用量百分比'),
          el('span', '', win.resetsAt ? '重置：' + formatResetTime(win.resetsAt) : '')
        );
        card.append(sub);
      };

      if (eng.windows?.length) {
        for (const win of eng.windows) renderWindow(win);
      } else {
        card.append(el('div', 'quota-note-text', '当前账号未返回周期限额窗口'));
      }
      for (const bucket of eng.extraBuckets ?? []) {
        for (const win of bucket.windows ?? []) renderWindow(win, bucket.name);
      }
    } else if (eng.supported && !eng.ok) {
      const errBadge = el('span', 'quota-status-pill', '查询失败');
      errBadge.dataset.level = 'warn';
      left.append(errBadge);
      top.append(left);
      card.append(top, el('div', 'quota-note-text', eng.error || '暂时无法读取配额'));
    } else {
      const rl = rateLimits.get(eng.engine);
      if (rl) {
        const rlBadge = el('span', 'quota-status-pill', '近期限流');
        rlBadge.dataset.level = 'high';
        rlBadge.title = `${rl.agent_name}：${rl.error_message}`;
        left.append(rlBadge);
      }
      top.append(left);
      card.append(top, el('div', 'quota-note-text', eng.note || '未开放云端配额接口'));
    }
    nodes.push(card);
  }

  // Local usage aggregation section
  const usageHead = el('div', 'quota-section-head');
  usageHead.append(el('span', 'drawer-section-label', '本地消耗统计'));
  const displayedRange = quotaData.range ?? quotaRange;
  const rangeBar = el('div', 'quota-range-tabs');
  for (const [key, label] of [['today', '今日'], ['week', '近 7 天'], ['all', '累计']]) {
    const btn = el('button', 'quota-range-btn' + (displayedRange === key ? ' is-active' : ''), label);
    btn.type = 'button';
    btn.onclick = () => {
      if (displayedRange === key && !quotaError) return;
      quotaRange = key;
      loadQuotaData({ refresh: false }).catch(err => notifyGlobal(err.message));
    };
    rangeBar.append(btn);
  }
  usageHead.append(rangeBar);
  nodes.push(usageHead);

  const usage = quotaData.usage ?? { totals: { run_count: 0, input_tokens: 0, output_tokens: 0, total_tokens: 0 }, byEngine: [], byAgent: [] };
  const totals = usage.totals ?? {};
  const summaryCard = el('div', 'quota-summary-strip');
  summaryCard.append(
    el('div', 'quota-summary-item', `运行 ${totals.run_count ?? 0} 轮`),
    el('div', 'quota-summary-item is-strong', `总计 ${totals.total_tokens > 0 ? formatTokens(totals.total_tokens) + ' tok' : '0 tok'}`),
    el('div', 'quota-summary-item', `入 ${formatTokens(totals.input_tokens) || '0'} / 出 ${formatTokens(totals.output_tokens) || '0'}`)
  );
  nodes.push(summaryCard);

  const totalTok = totals.total_tokens || 0;
  if (usage.byEngine?.length) {
    const engBox = el('div', 'quota-card');
    engBox.append(el('div', 'quota-sub-title', '按引擎消耗分布'));
    for (const row of usage.byEngine) {
      const share = totalTok > 0 ? Math.round((row.total_tokens / totalTok) * 100) : 0;
      const line = el('div', 'quota-win-row');
      const left = el('div', 'quota-card-title');
      const pill = el('span', 'pill pill-engine', row.engine);
      pill.dataset.engine = row.engine;
      left.append(pill, el('span', 'quota-muted', `${row.run_count} 轮`));
      line.append(left, el('strong', 'quota-win-pct', `${formatTokens(row.total_tokens) || '0'} tok · ${share}%`));
      engBox.append(line, buildQuotaBar(share, 'share'));
    }
    nodes.push(engBox);
  }

  if (usage.byAgent?.length) {
    nodes.push(el('div', 'drawer-section-label', `按角色明细（${usage.byAgent.length}）`));
    const maxAgentTok = Math.max(1, ...usage.byAgent.map(a => a.total_tokens || 0));
    for (const row of usage.byAgent) {
      const share = totalTok > 0 ? Math.round((row.total_tokens / totalTok) * 100) : 0;
      const barPct = row.total_tokens > 0 ? Math.max(4, Math.round((row.total_tokens / maxAgentTok) * 100)) : 0;
      const card = el('div', 'quota-agent-card');
      const top = el('div', 'quota-win-row');
      const left = el('div', 'quota-card-title');
      left.append(el('span', 'quota-agent-name', row.agent_name));
      const roleBadge = el('span', 'pill pill-role', roleNames[row.agent_role] ?? row.agent_role);
      roleBadge.dataset.role = row.agent_role;
      const engBadge = el('span', 'pill pill-engine', row.agent_engine);
      engBadge.dataset.engine = row.agent_engine;
      left.append(roleBadge, engBadge);
      const tokText = row.total_tokens > 0 ? `${formatTokens(row.total_tokens)} tok (${share}%)` : '0 tok';
      top.append(left, el('strong', 'quota-win-pct', tokText));
      card.append(top, buildQuotaBar(barPct, 'share'));

      const foot = el('div', 'quota-agent-foot');
      const ctxParts = [`${row.run_count} 轮`];
      if (row.session_id && row.session_input_tokens > 0) {
        const ctxStr = row.session_context_window > 0
          ? `${formatTokens(row.session_input_tokens)}/${formatTokens(row.session_context_window)} (${Math.round((row.session_input_tokens / row.session_context_window) * 100)}%)`
          : formatTokens(row.session_input_tokens);
        ctxParts.push('上下文 ' + ctxStr);
      }
      foot.append(el('span', 'quota-muted', ctxParts.join(' · ')));
      const btns = el('div', 'quota-agent-actions');
      const locBtn = el('button', 'act-btn', '定位');
      locBtn.type = 'button';
      locBtn.onclick = () => canvas.focusAgent(row.agent_id);
      const chatBtn = el('button', 'act-btn', '对话');
      chatBtn.type = 'button';
      chatBtn.onclick = () => openChatModal(row.agent_id);
      btns.append(locBtn, chatBtn);
      foot.append(btns);
      card.append(foot);
      nodes.push(card);
    }
  } else {
    nodes.push(el('div', 'drawer-empty', '该时间范围内暂无运行消耗记录'));
  }

  list.replaceChildren(...nodes);
  list.scrollTop = scrollPos;
}

async function loadQuotaData({ refresh = false } = {}) {
  const version = ++quotaVersion;
  quotaLoading = true;
  quotaError = null;
  const btn = $('refresh-activity');
  btn.classList.add('spinning');
  if (activityTab === 'quota' && !quotaData) renderActivityDrawer();
  try {
    const res = await api('/quota?range=' + encodeURIComponent(quotaRange) + (refresh ? '&refresh=1' : ''));
    if (version !== quotaVersion) return;
    quotaData = res;
    quotaRange = res.range ?? quotaRange;
    quotaError = null;
    if (activityTab === 'quota') renderActivityDrawer();
  } catch (error) {
    if (version !== quotaVersion) return;
    quotaError = error.message || '请求失败';
    if (activityTab === 'quota') renderActivityDrawer();
    throw error;
  } finally {
    if (version === quotaVersion) {
      quotaLoading = false;
      btn.classList.remove('spinning');
    }
  }
}

async function submitDecisionAction(id, { choice, choices, note }, buttons) {
  for (const b of buttons) b.disabled = true;
  try {
    const res = await api('/decisions/' + id + '/decide', 'POST', { choice, choices, note });
    draftDecisionNotes.delete(id);
    draftDecisionChoices.delete(id);
    notifyGlobal(
      res.merged ? '已拍板，已自动合并进总经理排队任务' : (res.queued ? '已拍板，指令已排入总经理队列' : '已拍板，总经理正在按决定执行'),
      'info'
    );
    await Promise.all([loadAgents(), loadActivityPanel({ tab: 'approvals' })]);
    if (activeChatId && $('chat-dialog').open && res.decision?.agent_id === activeChatId) {
      loadHistory().catch(() => {});
    }
  } catch (err) {
    notifyGlobal(err.message);
  } finally {
    for (const b of buttons) b.disabled = false;
  }
}

function getDecisionDraftPayload(item) {
  const saved = draftDecisionChoices.get(item.id);
  const choices = Array.isArray(saved) ? saved.filter(Boolean) : (saved ? [saved] : []);
  const note = (draftDecisionNotes.get(item.id) ?? '').trim();
  if (!choices.length && !note) return null;
  return {
    id: item.id,
    choices: choices.length ? choices : undefined,
    choice: choices.length ? choices.join('；') : '自定义指示',
    note,
  };
}

function updateDecisionBatchBar() {
  const bar = $('decision-batch-bar');
  if (!bar) return;
  const pending = decisionItems.filter(item => item.status === 'pending');
  const ready = pending.map(getDecisionDraftPayload).filter(Boolean);
  const countEl = bar.querySelector('.decision-batch-count');
  const submitBtn = bar.querySelector('.decision-batch-submit');
  if (countEl) countEl.textContent = `已选 ${ready.length} / ${pending.length} 项`;
  if (submitBtn) {
    submitBtn.disabled = ready.length === 0;
    submitBtn.textContent = ready.length > 0 ? `✓ 打包提交已选（${ready.length} 项）` : '先在下方点选或填写决定';
  }
}

async function submitDecisionBatchAction(button) {
  const pending = decisionItems.filter(item => item.status === 'pending');
  const items = pending.map(getDecisionDraftPayload).filter(Boolean);
  if (!items.length) return;
  button.disabled = true;
  try {
    const res = await api('/decisions/decide-batch', 'POST', { items });
    for (const entry of items) {
      draftDecisionNotes.delete(entry.id);
      draftDecisionChoices.delete(entry.id);
    }
    notifyGlobal(
      res.merged
        ? `已打包提交 ${res.count} 项拍板，已合并进总经理排队任务`
        : (res.queued ? `已打包提交 ${res.count} 项拍板，已合并排入总经理队列` : `已打包提交 ${res.count} 项拍板，总经理正在一轮统筹处理`),
      'info'
    );
    await Promise.all([loadAgents(), loadActivityPanel({ tab: 'approvals' })]);
    if (activeChatId && $('chat-dialog').open && res.decisions?.some(d => d.agent_id === activeChatId)) {
      loadHistory().catch(() => {});
    }
  } catch (err) {
    notifyGlobal(err.message);
    updateDecisionBatchBar();
  }
}

async function cancelDecisionAction(id, buttons) {
  for (const b of buttons) b.disabled = true;
  try {
    await api('/decisions/' + id + '/cancel', 'POST', { reason: '老板从看板忽略关闭' });
    draftDecisionNotes.delete(id);
    draftDecisionChoices.delete(id);
    notifyGlobal('已关闭该审批事项', 'info');
    await Promise.all([loadAgents(), loadActivityPanel({ tab: 'approvals' })]);
  } catch (err) {
    notifyGlobal(err.message);
  } finally {
    for (const b of buttons) b.disabled = false;
  }
}

function buildDecisionCard(item) {
  const isHigh = item.urgency === 'high';
  const card = el('div', 'decision-card' + (isHigh ? ' is-high' : ''));

  const head = el('div', 'decision-head');
  const tags = el('div', 'decision-tags');
  tags.append(el('span', 'decision-badge', (item.agent_name || '总经理') + ' · 请示拍板'));
  if (isHigh) tags.append(el('span', 'decision-urgency-badge', '紧急'));
  if (item.multi_select) tags.append(el('span', 'decision-multi-badge', '可多选'));
  const headRight = el('div', 'decision-head-right');
  headRight.append(el('span', 'decision-time', formatChatTimestamp(item.created_at)));
  const chatBtn = el('button', 'act-btn decision-chat-btn', '去对话');
  chatBtn.type = 'button';
  chatBtn.onclick = () => openChatModal(item.agent_id);
  headRight.append(chatBtn);
  head.append(tags, headRight);
  card.append(head);

  card.append(el('div', 'decision-title', item.title));
  card.append(el('div', 'decision-summary', item.summary));

  if (item.recommendation) {
    const rec = el('div', 'decision-rec');
    rec.append(el('span', 'decision-rec-label', '推荐理由'), el('span', 'decision-rec-text', item.recommendation));
    card.append(rec);
  }

  const options = Array.isArray(item.options) ? item.options : [];
  const isMulti = Boolean(item.multi_select);
  const noteInput = el('input', 'approval-reason-input');
  noteInput.placeholder = '补充指示，或直接输入其他决定（可选）';
  bindDraftInput(noteInput, draftDecisionNotes, item.id);

  if (options.length) {
    const optWrap = el('div', 'decision-options');
    const saved = draftDecisionChoices.get(item.id);
    const pickedSet = new Set(Array.isArray(saved) ? saved : (saved ? [saved] : []));
    const optBtns = [];
    const confirmBtn = el('button', 'act-btn approve', '✓ 确认拍板');
    confirmBtn.type = 'button';
    const syncConfirm = () => {
      confirmBtn.disabled = pickedSet.size === 0 && !noteInput.value.trim();
      confirmBtn.textContent = pickedSet.size === 0 && noteInput.value.trim()
        ? '✓ 按我的指示执行'
        : (isMulti && pickedSet.size > 0 ? `✓ 确认拍板（已选 ${pickedSet.size} 项）` : '✓ 确认拍板');
    };
    for (const opt of options) {
      const btn = el('button', 'decision-opt-btn' + (pickedSet.has(opt.label) ? ' is-picked' : ''));
      btn.type = 'button';
      const labelRow = el('span', 'decision-opt-head');
      labelRow.append(el('span', 'decision-opt-label', opt.label));
      if (opt.recommended) labelRow.append(el('span', 'decision-opt-rec', '推荐'));
      btn.append(labelRow);
      if (opt.description) btn.append(el('span', 'decision-opt-desc', opt.description));
      btn.onclick = () => {
        if (isMulti) {
          if (pickedSet.has(opt.label)) pickedSet.delete(opt.label);
          else pickedSet.add(opt.label);
        } else {
          const already = pickedSet.has(opt.label);
          pickedSet.clear();
          if (!already) pickedSet.add(opt.label);
        }
        if (pickedSet.size) draftDecisionChoices.set(item.id, [...pickedSet]);
        else draftDecisionChoices.delete(item.id);
        for (const [entryBtn, entryLabel] of optBtns) entryBtn.classList.toggle('is-picked', pickedSet.has(entryLabel));
        syncConfirm();
        updateDecisionBatchBar();
      };
      optBtns.push([btn, opt.label]);
      optWrap.append(btn);
    }
    card.append(optWrap);
    card.append(noteInput);
    noteInput.addEventListener('input', () => { syncConfirm(); updateDecisionBatchBar(); });

    const ignoreBtn = el('button', 'act-btn', '忽略');
    ignoreBtn.type = 'button';
    ignoreBtn.title = '仅关闭卡片，不向总经理派发消息';
    const allBtns = [confirmBtn, ignoreBtn];
    confirmBtn.onclick = () => {
      const note = noteInput.value.trim();
      const choices = [...pickedSet];
      if (!choices.length && !note) return;
      submitDecisionAction(item.id, {
        choices: choices.length ? choices : undefined,
        choice: choices.length ? choices.join('；') : '自定义指示',
        note,
      }, allBtns);
    };
    ignoreBtn.onclick = () => cancelDecisionAction(item.id, allBtns);
    syncConfirm();

    const actions = el('div', 'act-actions');
    actions.append(confirmBtn, ignoreBtn);
    card.append(actions);
  } else {
    card.append(noteInput);
    const approveBtn = el('button', 'act-btn approve', '✓ 确认执行');
    const ignoreBtn = el('button', 'act-btn', '忽略');
    for (const b of [approveBtn, ignoreBtn]) b.type = 'button';
    ignoreBtn.title = '仅关闭卡片，不向总经理派发消息';
    const allBtns = [approveBtn, ignoreBtn];
    approveBtn.onclick = () => submitDecisionAction(item.id, { choice: noteInput.value.trim() ? '自定义指示' : '同意', note: noteInput.value.trim() }, allBtns);
    ignoreBtn.onclick = () => cancelDecisionAction(item.id, allBtns);
    const actions = el('div', 'act-actions');
    actions.append(approveBtn, ignoreBtn);
    card.append(actions);
  }

  return card;
}

function buildDecisionHistoryRow(item) {
  const row = el('div', 'decision-history-row');
  const head = el('div', 'decision-history-head');
  const statusTag = el('span', 'decision-history-status is-' + item.status, item.status === 'decided' ? '已拍板' : '已关闭');
  head.append(statusTag, el('span', 'decision-history-title', item.title), el('span', 'decision-time', formatChatTimestamp(item.decided_at || item.updated_at)));
  row.append(head);
  const detailParts = [];
  if (item.decision_choice) detailParts.push('决定：' + item.decision_choice);
  if (item.decision_note) detailParts.push('说明：' + item.decision_note);
  if (detailParts.length) row.append(el('div', 'decision-history-meta', detailParts.join(' · ')));
  return row;
}

function renderActivityDrawer() {
  const list = $('activity-list');
  const focusState = captureFocusState(list);
  const scrollPos = list.scrollTop;
  const wasInternalOpen = list.querySelector('.internal-approvals-fold')?.open;
  const wasDecisionHistoryOpen = list.querySelector('.decision-history-fold')?.open;
  $('tab-all').classList.toggle('is-active', activityTab === 'all');
  $('tab-all').setAttribute('aria-selected', String(activityTab === 'all'));
  $('tab-approvals').classList.toggle('is-active', activityTab === 'approvals');
  $('tab-approvals').setAttribute('aria-selected', String(activityTab === 'approvals'));
  $('tab-schedules').classList.toggle('is-active', activityTab === 'schedules');
  $('tab-schedules').setAttribute('aria-selected', String(activityTab === 'schedules'));
  $('tab-quota').classList.toggle('is-active', activityTab === 'quota');
  $('tab-quota').setAttribute('aria-selected', String(activityTab === 'quota'));

  if (activityTab === 'quota') {
    renderQuotaDrawer(list);
    return;
  }

  if (activityTab === 'schedules') {
    if (!activityLoadedTabs.has('schedules') && !scheduleItems.length) {
      list.replaceChildren(el('div', 'drawer-empty', '正在加载定时任务…'));
      return;
    }
    renderScheduleDrawer(list);
    return;
  }

  if (activityTab === 'approvals') {
    if (!activityLoadedTabs.has('approvals') && !approvalItems.length && !interactionItems.length && !decisionItems.length) {
      list.replaceChildren(el('div', 'drawer-empty', '正在加载待审批事项…'));
      return;
    }
    const pendingDecisions = decisionItems.filter(item => item.status === 'pending');
    const historyDecisions = decisionItems.filter(item => item.status !== 'pending').slice(0, 15);
    const humanInteractions = interactionItems.filter(item => item.assignee_type !== 'agent');
    const internalInteractions = interactionItems.filter(item => item.assignee_type === 'agent');
    const humanApprovals = approvalItems.filter(item => !item.approval_assignee_id);
    const internalApprovals = approvalItems.filter(item => Boolean(item.approval_assignee_id));

    if (!pendingDecisions.length && !humanInteractions.length && !humanApprovals.length &&
        !internalInteractions.length && !internalApprovals.length && !historyDecisions.length) {
      list.replaceChildren(el('div', 'drawer-empty', '当前没有待拍板事项、审批任务或交互请求'));
      return;
    }

    const nodes = [];
    if (pendingDecisions.length > 0) {
      nodes.push(el('div', 'drawer-section-label', `待我拍板（${pendingDecisions.length}）`));
      if (pendingDecisions.length >= 2) {
        const bar = el('div', 'decision-batch-bar');
        bar.id = 'decision-batch-bar';
        const info = el('div', 'decision-batch-info');
        info.append(
          el('span', 'decision-batch-count', ''),
          el('span', 'field-hint', '多选完后可一次打包发给总经理统筹处理')
        );
        const batchBtn = el('button', 'act-btn approve decision-batch-submit', '');
        batchBtn.type = 'button';
        batchBtn.onclick = () => submitDecisionBatchAction(batchBtn);
        bar.append(info, batchBtn);
        nodes.push(bar);
      }
      for (const item of pendingDecisions) nodes.push(buildDecisionCard(item));
    }

    const humanCount = humanInteractions.length + humanApprovals.length;
    if (humanCount > 0) {
      nodes.push(el('div', 'drawer-section-label', `运行与派发审批（${humanCount}）`));
      for (const item of humanInteractions) nodes.push(buildInteractionCard(item, { showAgent: true }));
      for (const item of humanApprovals) nodes.push(buildActivityCard(item));
    } else if (!pendingDecisions.length) {
      nodes.push(el('div', 'drawer-empty', internalInteractions.length + internalApprovals.length > 0
        ? '当前没有需要你亲自拍板或审批的事项，下级请求正由各级主管处理'
        : '当前没有待拍板或待审批事项'));
    }

    const internalCount = internalInteractions.length + internalApprovals.length;
    if (internalCount > 0) {
      const fold = el('details', 'internal-approvals-fold');
      fold.open = wasInternalOpen !== undefined ? wasInternalOpen : (pendingDecisions.length + humanCount === 0);
      const summary = el('summary');
      summary.append(
        el('span', '', `内部逐级审批中（${internalCount} 项）`),
        el('span', 'field-hint', '可随时越级干预')
      );
      const body = el('div', 'internal-approvals-body');
      for (const item of internalInteractions) body.append(buildInteractionCard(item, { showAgent: true }));
      for (const item of internalApprovals) body.append(buildActivityCard(item));
      fold.append(summary, body);
      nodes.push(fold);
    }

    if (historyDecisions.length > 0) {
      const fold = el('details', 'decision-history-fold');
      fold.open = wasDecisionHistoryOpen === true;
      const summary = el('summary');
      summary.append(
        el('span', '', `最近已处理拍板（${historyDecisions.length} 条）`),
        el('span', 'field-hint', '点击展开')
      );
      const body = el('div', 'decision-history-body');
      for (const item of historyDecisions) body.append(buildDecisionHistoryRow(item));
      fold.append(summary, body);
      nodes.push(fold);
    }

    list.replaceChildren(...nodes);
    updateDecisionBatchBar();
    list.scrollTop = scrollPos;
    restoreFocusState(list, focusState);
    return;
  }

  if (!activityLoadedTabs.has('all') && !activityItems.length) {
    list.replaceChildren(el('div', 'drawer-empty', '正在加载动态…'));
    return;
  }

  if (!activityItems.length) {
    list.replaceChildren(el('div', 'drawer-empty', '暂无全局调度记录'));
    return;
  }

  list.replaceChildren(...activityItems.map(buildActivityCard), buildActivityPager());
  list.scrollTop = scrollPos;
  restoreFocusState(list, focusState);
}

function buildActivityPager() {
  const pager = el('div', 'drawer-pager');
  pager.id = 'activity-pager';
  if (activityLoadingMore) {
    pager.append(el('span', 'drawer-end-hint', '正在加载更多动态…'));
  } else if (activityHasMore) {
    const moreBtn = el('button', 'btn btn-subtle drawer-load-more', '加载更多动态');
    moreBtn.type = 'button';
    moreBtn.onclick = () => loadMoreActivity().catch(err => notifyGlobal(err.message));
    pager.append(moreBtn);
  } else {
    pager.append(el('span', 'drawer-end-hint', `已显示全部 ${activityItems.length} 条动态`));
  }
  return pager;
}

async function loadMoreActivity() {
  if (activityTab !== 'all' || !activityHasMore || activityLoadingMore) return;
  const list = $('activity-list');
  const version = activityVersion;
  activityLoadingMore = true;
  const oldPager = $('activity-pager');
  if (oldPager) oldPager.replaceWith(buildActivityPager());
  try {
    const rows = await api(`/activity?limit=${activityPageSize + 1}&offset=${activityItems.length}&compact=1`);
    if (version !== activityVersion || activityTab !== 'all') return;
    const listRows = Array.isArray(rows) ? rows : [];
    activityHasMore = listRows.length > activityPageSize;
    const seen = new Set(activityItems.map(item => item.id));
    const added = listRows.slice(0, activityPageSize).filter(item => !seen.has(item.id));
    activityItems.push(...added);
    const pager = $('activity-pager');
    if (pager && pager.parentNode === list) {
      const frag = document.createDocumentFragment();
      for (const item of added) frag.append(buildActivityCard(item));
      list.insertBefore(frag, pager);
    } else {
      renderActivityDrawer();
    }
  } finally {
    activityLoadingMore = false;
    const pager = $('activity-pager');
    if (activityTab === 'all' && pager && pager.parentNode === list) pager.replaceWith(buildActivityPager());
  }
}

async function loadActivityPanel({ tab = activityTab, refresh = false } = {}) {
  if (tab === 'quota') {
    await loadQuotaData({ refresh });
    return;
  }
  const version = ++activityVersion;
  const btn = $('refresh-activity');
  btn.classList.add('spinning');
  try {
    if (tab === 'schedules') {
      const sched = await api('/schedules');
      if (version !== activityVersion) return;
      scheduleItems = sched ?? [];
      activityLoadedTabs.add('schedules');
    } else if (tab === 'approvals') {
      const [appr, inter, decs] = await Promise.all([
        api('/approvals'),
        api('/interactions'),
        api('/decisions?status=all&limit=50'),
      ]);
      if (version !== activityVersion) return;
      approvalItems = appr ?? [];
      interactionItems = inter ?? [];
      decisionItems = Array.isArray(decs) ? decs : [];
      activityLoadedTabs.add('approvals');
    } else {
      const rows = await api(`/activity?limit=${activityPageSize + 1}&offset=0&compact=1`);
      if (version !== activityVersion) return;
      const listRows = Array.isArray(rows) ? rows : [];
      const pageHasMore = listRows.length > activityPageSize;
      const fresh = listRows.slice(0, activityPageSize);
      if (!refresh && activityItems.length > activityPageSize) {
        const freshIds = new Set(fresh.map(item => item.id));
        activityItems = [...fresh, ...activityItems.filter(item => !freshIds.has(item.id))];
      } else {
        activityItems = fresh;
        activityHasMore = pageHasMore;
      }
      activityLoadedTabs.add('all');
    }
    if (activityTab === tab) renderActivityDrawer();
  } finally {
    if (version === activityVersion) btn.classList.remove('spinning');
  }
}

function switchActivityTab(tab) {
  if (activityTab !== tab) $('activity-list').scrollTop = 0;
  activityTab = tab;
  renderActivityDrawer();
  loadActivityPanel({ tab }).catch(err => notifyGlobal(err.message));
}

function openActivityDrawer(tab = activityTab) {
  if (activityTab !== tab) $('activity-list').scrollTop = 0;
  activityTab = tab;
  const drawer = $('activity-drawer');
  drawer.inert = false;
  drawer.classList.add('is-open');
  drawer.setAttribute('aria-hidden', 'false');
  renderActivityDrawer();
  loadActivityPanel({ tab }).catch(err => notifyGlobal(err.message));
}

function closeActivityDrawer() {
  const drawer = $('activity-drawer');
  const hadFocus = drawer.contains(document.activeElement);
  drawer.classList.remove('is-open');
  drawer.setAttribute('aria-hidden', 'true');
  drawer.inert = true;
  if (hadFocus) $('toggle-activity')?.focus();
}

$('activity-list').addEventListener('scroll', () => {
  const drawer = $('activity-drawer');
  if (!drawer.classList.contains('is-open') || activityTab !== 'all' || !activityHasMore || activityLoadingMore) return;
  const list = $('activity-list');
  if (list.scrollHeight - list.scrollTop - list.clientHeight < 160) {
    loadMoreActivity().catch(err => notifyGlobal(err.message));
  }
}, { passive: true });

$('toggle-activity').onclick = () => {
  const drawer = $('activity-drawer');
  if (drawer.classList.contains('is-open') && activityTab !== 'schedules') closeActivityDrawer();
  else openActivityDrawer(allAgents.some(a => (a.pending_approvals ?? 0) + (a.pending_interactions ?? 0) + (a.pending_decisions ?? 0) > 0) ? 'approvals' : 'all');
};
$('toggle-schedules').onclick = () => {
  const drawer = $('activity-drawer');
  if (drawer.classList.contains('is-open') && activityTab === 'schedules') closeActivityDrawer();
  else openActivityDrawer('schedules');
};
$('close-activity').onclick = closeActivityDrawer;
$('refresh-activity').onclick = () => {
  loadActivityPanel({ tab: activityTab, refresh: true }).catch(err => notifyGlobal(err.message));
};
$('tab-all').onclick = () => switchActivityTab('all');
$('tab-approvals').onclick = () => switchActivityTab('approvals');
$('tab-schedules').onclick = () => switchActivityTab('schedules');
$('tab-quota').onclick = () => switchActivityTab('quota');

/* ---------- Global Emergency Stop ---------- */
$('stop-all').onclick = async () => {
  const running = allAgents.filter(a => ['running', 'stopping'].includes(a.status)).length;
  const queued = allAgents.reduce((sum, a) => sum + (a.queued_runs ?? 0), 0);
  if (!running && !queued) return;
  if (!confirm(`确认立即执行全局急停？\n将终止 ${running} 个运行中进程，并取消 ${queued} 个排队中任务。`)) return;
  const btn = $('stop-all');
  btn.disabled = true;
  try {
    const res = await api('/stop-all', 'POST', { includeQueued: true });
    const summary = `已执行全局急停：终止 ${res.stoppedRunning} 个运行中任务，取消 ${res.cancelledQueued} 个排队任务` +
      (res.errors?.length ? `（${res.errors.length} 个停止异常）` : '');
    notifyGlobal(summary, res.errors?.length ? 'error' : 'info');
    await Promise.all([
      loadAgents(),
      $('activity-drawer').classList.contains('is-open') ? loadActivityPanel() : Promise.resolve(),
      activeChatId && $('chat-dialog').open ? loadHistory() : Promise.resolve(),
    ]);
  } catch (error) {
    notifyGlobal(error.message);
  } finally {
    renderOverview();
  }
};

/* ---------- Cron Schedule Create / Edit Dialog ---------- */
function openScheduleDialog(schedule = null) {
  editingScheduleId = schedule?.id ?? null;
  const form = $('schedule-form');
  form.reset();

  const select = form.elements.agent_id;
  select.replaceChildren();
  const candidates = allAgents.filter(a => !a.archived || a.id === schedule?.agent_id);
  for (const a of candidates) {
    select.add(new Option(`${a.name} · ${roleNames[a.role] ?? a.role} (${a.engine})${a.archived ? ' · 已归档' : ''}`, a.id));
  }

  const toLocalDatetimeInput = iso => {
    const d = iso ? new Date(iso) : new Date(Date.now() + 10 * 60 * 1000);
    if (Number.isNaN(d.getTime())) return '';
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };
  const syncScheduleKindUI = () => {
    const isOnce = form.elements.schedule_kind.value === 'once';
    $('schedule-cron-fields').hidden = isOnce;
    $('schedule-once-field').hidden = !isOnce;
    form.elements.cron_expr.required = !isOnce;
    form.elements.run_at.required = isOnce;
    if (isOnce && !form.elements.run_at.value) form.elements.run_at.value = toLocalDatetimeInput(null);
  };
  const syncTaskModeUI = () => {
    const mode = form.elements.task_mode.value;
    const isScript = mode !== 'agent';
    const isPure = mode === 'script_only';
    $('schedule-script-fields').hidden = !isScript;
    form.elements.check_command.required = isScript;
    $('schedule-session-field').hidden = isPure;
    $('schedule-prompt-field').hidden = isPure;
    form.elements.prompt.required = !isPure;
    $('schedule-prompt-label').textContent = mode === 'script_notify'
      ? '发现变化时发送给角色的指令'
      : '到点发送的指令';
    form.elements.prompt.placeholder = mode === 'script_notify'
      ? '例如：检测到 Todoist 有新增任务，请查看下方清单并安排跟进处理。'
      : '请巡检各项目最新进展，如有阻塞直接汇总并汇报。';
    $('schedule-script-hint').textContent = isPure
      ? '到点仅在后台运行脚本，不会唤醒任何角色（0 Token 消耗）'
      : '脚本退出码为 0 且 stdout 有输出时，自动把输出内容附给角色；无输出则静默跳过（0 Token）';
  };
  form.elements.schedule_kind.onchange = syncScheduleKindUI;
  form.elements.task_mode.onchange = syncTaskModeUI;

  if (schedule) {
    const isOnce = Boolean(schedule.one_shot && schedule.cron_expr === '@once');
    const hasCheck = Boolean(schedule.check_command?.trim());
    form.elements.name.value = schedule.name;
    form.elements.agent_id.value = schedule.agent_id;
    form.elements.task_mode.value = hasCheck ? (schedule.notify_on_output === 0 ? 'script_only' : 'script_notify') : 'agent';
    form.elements.check_command.value = schedule.check_command || '';
    form.elements.check_cwd.value = schedule.check_cwd || '';
    form.elements.check_timeout_sec.value = schedule.check_timeout_sec || 60;
    form.elements.schedule_kind.value = isOnce ? 'once' : 'cron';
    form.elements.cron_expr.value = isOnce ? '0 9 * * 1-5' : schedule.cron_expr;
    form.elements.run_at.value = isOnce && schedule.next_run_at ? toLocalDatetimeInput(schedule.next_run_at) : '';
    form.elements.session_mode.value = schedule.session_mode || 'ephemeral';
    form.elements.prompt.value = schedule.prompt || '';
    form.elements.enabled.checked = Boolean(schedule.enabled);
  } else {
    form.elements.task_mode.value = 'agent';
    form.elements.check_command.value = '';
    form.elements.check_cwd.value = '';
    form.elements.check_timeout_sec.value = 60;
    form.elements.schedule_kind.value = 'cron';
    form.elements.cron_expr.value = '0 9 * * 1-5';
    form.elements.run_at.value = '';
    form.elements.session_mode.value = 'ephemeral';
    form.elements.enabled.checked = true;
    const gm = candidates.find(a => a.role === 'gm') ?? candidates[0];
    if (gm) form.elements.agent_id.value = gm.id;
  }
  syncScheduleKindUI();
  syncTaskModeUI();

  $('schedule-dialog-title').textContent = schedule ? '编辑定时任务' : '新建定时任务';
  $('delete-schedule').hidden = !schedule;
  report(null, 'schedule-dialog-notice');
  $('schedule-dialog').showModal();
}

$('close-schedule-x').onclick = () => $('schedule-dialog').close();
$('cancel-schedule').onclick = () => $('schedule-dialog').close();
$('cron-presets').onclick = event => {
  const btn = event.target.closest('[data-cron]');
  if (!btn) return;
  $('schedule-form').elements.cron_expr.value = btn.dataset.cron;
};
$('schedule-form').onsubmit = async event => {
  event.preventDefault();
  if (savingSchedule) return;
  const form = event.currentTarget;
  const submitBtn = form.querySelector('button[type="submit"]');
  savingSchedule = true;
  if (submitBtn) submitBtn.disabled = true;
  const isOnce = form.elements.schedule_kind.value === 'once';
  const taskMode = form.elements.task_mode.value;
  const isScript = taskMode !== 'agent';
  const timeoutVal = Number.parseInt(form.elements.check_timeout_sec.value, 10);
  const body = {
    name: form.elements.name.value.trim(),
    agent_id: form.elements.agent_id.value,
    session_mode: form.elements.session_mode.value,
    prompt: taskMode === 'script_only' ? '' : form.elements.prompt.value,
    enabled: form.elements.enabled.checked,
    check_command: isScript ? form.elements.check_command.value.trim() : null,
    check_cwd: isScript ? (form.elements.check_cwd.value.trim() || null) : null,
    check_timeout_sec: Number.isInteger(timeoutVal) ? timeoutVal : 60,
    notify_on_output: taskMode !== 'script_only',
    ...(isOnce
      ? { run_at: form.elements.run_at.value ? new Date(form.elements.run_at.value).toISOString() : '', one_shot: true }
      : { cron_expr: form.elements.cron_expr.value.trim(), one_shot: false }),
  };
  try {
    const saved = await api(editingScheduleId ? '/schedules/' + editingScheduleId : '/schedules', editingScheduleId ? 'PATCH' : 'POST', body);
    $('schedule-dialog').close();
    notifyGlobal(`定时任务「${saved.name}」已保存`, 'success');
    await Promise.all([loadAgents(), loadActivityPanel()]);
  } catch (error) {
    report(error, 'schedule-dialog-notice');
  } finally {
    savingSchedule = false;
    if (submitBtn) submitBtn.disabled = false;
  }
};
$('delete-schedule').onclick = async () => {
  if (!editingScheduleId || !confirm('确认删除此定时任务？')) return;
  try {
    await api('/schedules/' + editingScheduleId, 'DELETE');
    $('schedule-dialog').close();
    await Promise.all([loadAgents(), loadActivityPanel()]);
  } catch (error) {
    report(error, 'schedule-dialog-notice');
  }
};

/* ---------- Live 1s Timer Loop (Zero CPU when idle) ---------- */
const STALL_WARN_MS = 2 * 60 * 1000;
function applySilentStallState(node) {
  const lastAt = node?.dataset?.lastActivityAt;
  const textEl = node?.querySelector('.typing-text');
  if (!lastAt || !textEl) return;
  if (node.dataset.awaitingInteraction === '1') {
    node.classList.remove('is-stalled');
    textEl.textContent = node.dataset.baseStatus || '';
    return;
  }
  const ts = Date.parse(lastAt);
  const silentMs = Number.isFinite(ts) ? Date.now() - ts : 0;
  if (silentMs >= STALL_WARN_MS) {
    node.classList.add('is-stalled');
    textEl.textContent = `${node.dataset.baseStatus || '正在处理中'}（已静默 ${formatElapsed(lastAt)}，可能卡住 · 可点「打断并发送」或停止）`;
  } else {
    node.classList.remove('is-stalled');
    textEl.textContent = node.dataset.baseStatus || '';
  }
}

let timerLoopId = null;
function syncTimerLoop(hasRunning) {
  if (hasRunning && !timerLoopId) {
    timerLoopId = setInterval(() => {
      canvas.tickTimers();
      const agent = currentAgent();
      if (agent && $('chat-dialog').open && (agent.status === 'running' || agent.status === 'stopping')) {
        if (agent.active_started_at) {
          const base = agentStates[agent.status] ?? agent.status;
          $('agent-status-pill').textContent = base + ' · ' + formatElapsed(agent.active_started_at);
        }
        $('history')?.querySelectorAll('.typing-indicator[data-last-activity-at]').forEach(applySilentStallState);
      }
      if ($('search-dialog')?.open) {
        for (const node of $('search-results').querySelectorAll('[data-started-at]')) {
          node.textContent = (node.dataset.statusLabel || '运行中') + ' · ' + formatElapsed(node.dataset.startedAt);
        }
      }
    }, 1000);
  } else if (!hasRunning && timerLoopId) {
    clearInterval(timerLoopId);
    timerLoopId = null;
  }
}

/* ---------- Command Palette Node Search (Ctrl+K) ---------- */
let searchMatches = [];
let searchIndex = 0;
let searchFilter = 'all';

function agentsForSearchFilter(filter) {
  if (filter === 'running') return allAgents.filter(a => ['running', 'stopping'].includes(a.status));
  if (filter === 'queued') return allAgents.filter(a => (a.queued_runs ?? 0) > 0);
  if (filter === 'error') return allAgents.filter(a => a.status === 'error' && !a.archived);
  return $('show-archived').checked ? allAgents : agents;
}

function renderSearchFilters() {
  const bar = $('search-filters');
  if (!bar) return;
  const allCount = agentsForSearchFilter('all').length;
  const runningCount = agentsForSearchFilter('running').length;
  const queuedCount = agentsForSearchFilter('queued').length;
  const errorCount = agentsForSearchFilter('error').length;
  const defs = [
    { key: 'all', label: '全部节点', count: allCount, cls: '' },
    { key: 'running', label: '运行中', count: runningCount, cls: 'is-running' },
    ...(queuedCount > 0 || searchFilter === 'queued'
      ? [{ key: 'queued', label: '排队中', count: queuedCount, cls: 'is-queued' }]
      : []),
    { key: 'error', label: '异常', count: errorCount, cls: 'is-error' },
  ];
  bar.replaceChildren(...defs.map(def => {
    const btn = el('button', `search-filter-tab ${def.cls}` + (searchFilter === def.key ? ' is-active' : ''));
    btn.type = 'button';
    btn.setAttribute('role', 'tab');
    btn.setAttribute('aria-selected', String(searchFilter === def.key));
    btn.append(el('span', '', def.label), el('strong', '', String(def.count)));
    btn.onclick = () => {
      searchFilter = def.key;
      searchIndex = 0;
      renderSearchFilters();
      renderSearchResults();
      $('search-input').focus();
    };
    return btn;
  }));
}

function filterAgents(query) {
  const q = query.trim().toLowerCase();
  const pool = agentsForSearchFilter(searchFilter);
  if (!q) return pool;
  return pool.filter(a => {
    const haystack = [
      a.name, a.engine, a.model, a.cwd, roleNames[a.role], agentStates[a.status], a.last_error,
      (a.pending_approvals ?? 0) + (a.pending_decisions ?? 0) > 0 ? '待审 待审批 待拍板 approval decision' : '',
      a.extra_config_json,
    ].filter(Boolean).join(' ').toLowerCase();
    return q.split(/\s+/).every(term => haystack.includes(term));
  });
}

function renderSearchResults() {
  const list = $('search-results');
  const query = $('search-input').value;
  searchMatches = filterAgents(query);
  if (searchIndex >= searchMatches.length) searchIndex = Math.max(0, searchMatches.length - 1);

  if (!searchMatches.length) {
    const emptyMsg = query.trim()
      ? '没有匹配的节点'
      : (searchFilter === 'running' ? '当前没有运行中的节点'
        : (searchFilter === 'queued' ? '当前没有排队中的节点'
          : (searchFilter === 'error' ? '当前没有异常节点' : '暂无节点')));
    list.replaceChildren(el('div', 'drawer-empty', emptyMsg));
    return;
  }

  list.replaceChildren(...searchMatches.map((agent, idx) => {
    const row = el('div', 'search-row' + (idx === searchIndex ? ' is-selected' : ''));
    row.setAttribute('role', 'option');
    row.setAttribute('aria-selected', String(idx === searchIndex));
    row.onmouseenter = () => {
      if (searchIndex === idx) return;
      searchIndex = idx;
      list.querySelectorAll('.search-row').forEach((n, i) => {
        n.classList.toggle('is-selected', i === idx);
        n.setAttribute('aria-selected', String(i === idx));
      });
    };

    const main = el('div', 'search-row-main');
    const title = el('div', 'search-row-title');
    const dot = el('span', 'status-dot');
    dot.dataset.state = agent.status;
    const roleTag = el('span', 'pill pill-role', roleNames[agent.role] ?? agent.role);
    roleTag.dataset.role = agent.role;
    const engTag = el('span', 'pill pill-engine', agent.engine);
    engTag.dataset.engine = agent.engine;
    title.append(dot, el('span', 'search-row-name', agent.name), roleTag, engTag);
    if (agent.status === 'running' || agent.status === 'stopping') {
      const label = agentStates[agent.status] ?? agent.status;
      const stPill = el('span', 'pill pill-status', agent.active_started_at ? `${label} · ${formatElapsed(agent.active_started_at)}` : label);
      stPill.dataset.state = agent.status;
      if (agent.active_started_at) {
        stPill.dataset.startedAt = agent.active_started_at;
        stPill.dataset.statusLabel = label;
      }
      title.append(stPill);
    } else if (agent.status === 'error') {
      const errTag = el('span', 'pill pill-status', '异常');
      errTag.dataset.state = 'error';
      title.append(errTag);
    }
    if ((agent.queued_runs ?? 0) > 0) title.append(el('span', 'pill pill-queued', '排队 ' + agent.queued_runs));
    const totalSearchPending = (agent.pending_approvals ?? 0) + (agent.pending_decisions ?? 0);
    if (totalSearchPending > 0) title.append(el('span', 'pill pill-approval', '待审 ' + totalSearchPending));
    if (agent.total_tokens > 0) title.append(el('span', 'node-tokens', formatTokens(agent.total_tokens) + ' tok'));

    const sub = [agent.model || '默认模型', agent.cwd].join(' · ');
    main.append(title, el('div', 'search-row-sub', sub));
    if (agent.status === 'error' && agent.last_error) {
      main.append(el('div', 'search-row-error', agent.last_error));
    }

    const actions = el('div', 'search-row-actions');
    if (agent.status === 'error') {
      const clearBtn = el('button', 'act-btn', '复位空闲');
      clearBtn.type = 'button';
      clearBtn.title = '确认已处理，将异常状态复位为空闲';
      clearBtn.onclick = e => { e.stopPropagation(); clearAgentError(agent); };
      actions.append(clearBtn);
    }
    const locBtn = el('button', 'act-btn', '定位');
    locBtn.type = 'button';
    locBtn.onclick = e => { e.stopPropagation(); chooseSearchAgent(agent, false); };
    const chatBtn = el('button', 'act-btn', '对话');
    chatBtn.type = 'button';
    chatBtn.onclick = e => { e.stopPropagation(); chooseSearchAgent(agent, true); };
    actions.append(locBtn, chatBtn);

    row.append(main, actions);
    row.onclick = () => chooseSearchAgent(agent, false);
    return row;
  }));

  list.querySelector('.search-row.is-selected')?.scrollIntoView({ block: 'nearest' });
}

function chooseSearchAgent(agent, openChat) {
  $('search-dialog').close();
  canvas.focusAgent(agent.id);
  if (openChat) openChatModal(agent.id);
}

function openSearchDialog(filter = 'all') {
  const dlg = $('search-dialog');
  searchFilter = ['all', 'running', 'queued', 'error'].includes(filter) ? filter : 'all';
  $('search-input').value = '';
  searchIndex = 0;
  renderSearchFilters();
  renderSearchResults();
  if (!dlg.open) dlg.showModal();
  $('search-input').focus();
}

$('open-search').onclick = () => openSearchDialog('all');
bindBackdropClose($('search-dialog'));
$('search-input').oninput = () => {
  searchIndex = 0;
  renderSearchResults();
};
$('search-input').onkeydown = event => {
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    if (searchMatches.length) {
      searchIndex = (searchIndex + 1) % searchMatches.length;
      renderSearchResults();
    }
  } else if (event.key === 'ArrowUp') {
    event.preventDefault();
    if (searchMatches.length) {
      searchIndex = (searchIndex - 1 + searchMatches.length) % searchMatches.length;
      renderSearchResults();
    }
  } else if (event.key === 'Enter' && searchMatches[searchIndex]) {
    event.preventDefault();
    chooseSearchAgent(searchMatches[searchIndex], event.shiftKey);
  }
};

/* ---------- Inline Full-History Search (Ctrl+F) ---------- */
let chatSearchOpen = false;
let chatSearchScope = 'agent';
let chatSearchItems = [];
let chatSearchSelectedId = null;
let chatSearchSeq = 0;
let chatSearchPreviewSeq = 0;
let chatSearchTimer = null;

function buildHighlightedNodes(text, query) {
  const frag = document.createDocumentFragment();
  const str = String(text ?? '');
  const needle = String(query ?? '').trim();
  if (!needle) {
    frag.append(document.createTextNode(str));
    return frag;
  }
  const lower = str.toLowerCase();
  const qLower = needle.toLowerCase();
  let pos = 0;
  while (pos < str.length) {
    const idx = lower.indexOf(qLower, pos);
    if (idx === -1) {
      frag.append(document.createTextNode(str.slice(pos)));
      break;
    }
    if (idx > pos) frag.append(document.createTextNode(str.slice(pos, idx)));
    const mark = el('mark', '', str.slice(idx, idx + needle.length));
    frag.append(mark);
    pos = idx + needle.length;
  }
  return frag;
}

function setChatSearchScope(scope) {
  chatSearchScope = scope === 'all' ? 'all' : 'agent';
  $('chat-search-scope-agent')?.classList.toggle('is-active', chatSearchScope === 'agent');
  $('chat-search-scope-all')?.classList.toggle('is-active', chatSearchScope === 'all');
  if (chatSearchOpen) void runChatSearch();
}

function openChatSearch() {
  const panel = $('chat-search-panel');
  if (!panel) return;
  chatSearchOpen = true;
  panel.hidden = false;
  $('toggle-chat-search')?.classList.add('is-active');
  const input = $('chat-search-input');
  if (input) {
    input.focus();
    input.select();
  }
  if ($('chat-search-input')?.value.trim()) void runChatSearch();
}

function closeChatSearch() {
  chatSearchOpen = false;
  clearTimeout(chatSearchTimer);
  const panel = $('chat-search-panel');
  if (panel) panel.hidden = true;
  $('toggle-chat-search')?.classList.remove('is-active');
  const body = $('chat-search-body');
  if (body) {
    body.hidden = true;
    body.classList.remove('has-preview');
  }
  const preview = $('chat-search-preview');
  if (preview) {
    preview.hidden = true;
    preview.replaceChildren();
  }
  chatSearchSelectedId = null;
}

function jumpToLoadedRun(runId) {
  const target = $('history')?.querySelector(`article.turn[data-run-id="${CSS.escape(runId)}"]`);
  if (!target) return false;
  target.scrollIntoView({ behavior: 'smooth', block: 'center' });
  target.classList.remove('is-search-hit');
  void target.offsetWidth;
  target.classList.add('is-search-hit');
  setTimeout(() => target.classList.remove('is-search-hit'), 2200);
  return true;
}

async function openChatSearchPreview(item) {
  chatSearchSelectedId = item.runId;
  renderChatSearchResults();
  if (item.agentId === activeChatId) jumpToLoadedRun(item.runId);
  const body = $('chat-search-body');
  const preview = $('chat-search-preview');
  if (!body || !preview) return;
  body.classList.add('has-preview');
  preview.hidden = false;
  preview.replaceChildren(el('div', 'chat-search-empty', '正在加载该轮完整内容…'));
  const seq = ++chatSearchPreviewSeq;
  try {
    const detail = await api('/runs/' + item.runId);
    if (seq !== chatSearchPreviewSeq || !chatSearchOpen) return;
    const head = el('div', 'chat-search-preview-head');
    const info = el('span', '', [
      detail.agent_name || item.agentName,
      runSources[detail.source] ?? detail.source,
      runStates[detail.status] ?? detail.status,
      formatChatTimestamp(detail.started_at || detail.created_at),
    ].filter(Boolean).join(' · '));
    const acts = el('div', 'chat-search-preview-actions');
    if (detail.agent_id === activeChatId && runs.has(detail.id)) {
      const locBtn = el('button', 'act-btn', '定位到对话');
      locBtn.type = 'button';
      locBtn.onclick = () => { jumpToLoadedRun(detail.id); closeChatSearch(); };
      acts.append(locBtn);
    } else if (detail.agent_id !== activeChatId) {
      const switchBtn = el('button', 'act-btn', '切换到该角色');
      switchBtn.type = 'button';
      switchBtn.onclick = () => openChatModal(detail.agent_id);
      acts.append(switchBtn);
    }
    const closePrev = el('button', 'act-btn', '收起详情');
    closePrev.type = 'button';
    closePrev.onclick = () => {
      preview.hidden = true;
      body.classList.remove('has-preview');
      chatSearchSelectedId = null;
      renderChatSearchResults();
    };
    acts.append(closePrev);
    head.append(info, acts);

    const nodes = [head];
    if (detail.prompt) {
      const sec = el('div', 'chat-search-preview-section');
      const pre = el('pre', 'chat-search-preview-prompt');
      pre.append(buildHighlightedNodes(detail.prompt, $('chat-search-input')?.value));
      sec.append(el('div', 'chat-search-preview-label', '提问 / 指令'), pre);
      nodes.push(sec);
    }
    if (detail.final_text) {
      const sec = el('div', 'chat-search-preview-section');
      sec.append(el('div', 'chat-search-preview-label', '回复全文'), renderMarkdown(detail.final_text));
      const previewFiles = buildLocalFileAttachments(detail.final_text);
      if (previewFiles) sec.append(previewFiles);
      nodes.push(sec);
    }
    if (detail.error_message) {
      nodes.push(el('div', 'run-error', '执行失败：' + detail.error_message));
    }
    const toolEvents = (detail.events ?? []).filter(e => e.type === 'tool_call' || e.type === 'tool_result');
    if (toolEvents.length) {
      const det = el('details', 'trace-group');
      det.append(el('summary', '', `工具调用与输出明细（${toolEvents.length} 条）`));
      const list = el('div', 'trace-list');
      const query = $('chat-search-input')?.value?.trim() || '';
      for (const ev of toolEvents.slice(0, 60)) {
        const pre = el('pre', 'chat-search-preview-prompt');
        const txt = JSON.stringify(ev.payload);
        pre.append(buildHighlightedNodes(txt.length > 600 ? txt.slice(0, 600) + '…' : txt, query));
        list.append(pre);
      }
      det.append(list);
      nodes.push(det);
    }
    preview.replaceChildren(...nodes);
  } catch (error) {
    if (seq !== chatSearchPreviewSeq) return;
    preview.replaceChildren(el('div', 'chat-search-empty', '加载失败：' + error.message));
  }
}

function renderChatSearchResults() {
  const list = $('chat-search-results');
  const body = $('chat-search-body');
  if (!list || !body) return;
  const query = $('chat-search-input')?.value?.trim() || '';
  if (!query) {
    body.hidden = true;
    return;
  }
  body.hidden = false;
  if (!chatSearchItems.length) {
    list.replaceChildren(el('div', 'chat-search-empty', '没有找到匹配的历史记录（可尝试勾选「含工具输出」或切换到「全公司」）'));
    return;
  }
  list.replaceChildren(...chatSearchItems.map(item => {
    const row = el('button', 'chat-search-item' + (item.runId === chatSearchSelectedId ? ' is-selected' : ''));
    row.type = 'button';
    const meta = el('div', 'chat-search-item-meta');
    if (chatSearchScope === 'all' && item.agentName) {
      meta.append(el('span', 'chat-search-item-agent', item.agentName));
    }
    const src = el('span', 'source-badge', runSources[item.source] ?? item.source);
    src.dataset.source = item.source;
    meta.append(src, el('span', '', runStates[item.status] ?? item.status), el('span', '', formatChatTimestamp(item.startedAt || item.createdAt)));
    const snippet = el('div', 'chat-search-item-snippet');
    const snippetText = item.matchedSnippet || item.finalPreview || item.promptPreview || item.error || '(无文本内容)';
    snippet.append(buildHighlightedNodes(snippetText, query));
    row.append(meta, snippet);
    row.onclick = () => void openChatSearchPreview(item);
    return row;
  }));
}

async function runChatSearch() {
  const query = $('chat-search-input')?.value?.trim() || '';
  const statusEl = $('chat-search-status');
  const body = $('chat-search-body');
  if (!query) {
    chatSearchItems = [];
    if (statusEl) statusEl.textContent = '';
    if (body) {
      body.hidden = true;
      body.classList.remove('has-preview');
    }
    return;
  }
  const seq = ++chatSearchSeq;
  if (statusEl) statusEl.textContent = '搜索中…';
  const qs = new URLSearchParams({ q: query, limit: '30' });
  if (chatSearchScope === 'agent' && activeChatId) qs.set('agentId', activeChatId);
  if ($('chat-search-events')?.checked) qs.set('includeEvents', '1');
  try {
    const data = await api('/history/search?' + qs.toString());
    if (seq !== chatSearchSeq || !chatSearchOpen) return;
    chatSearchItems = Array.isArray(data.items) ? data.items : [];
    if (statusEl) statusEl.textContent = data.total > chatSearchItems.length ? `命中 ${data.total} 条（显示前 ${chatSearchItems.length} 条）` : `命中 ${data.total} 条`;
    renderChatSearchResults();
  } catch (error) {
    if (seq !== chatSearchSeq) return;
    if (statusEl) statusEl.textContent = error.message;
  }
}

$('toggle-chat-search')?.addEventListener('click', () => {
  if (chatSearchOpen) closeChatSearch();
  else openChatSearch();
});
$('chat-search-close')?.addEventListener('click', closeChatSearch);
$('chat-search-scope-agent')?.addEventListener('click', () => setChatSearchScope('agent'));
$('chat-search-scope-all')?.addEventListener('click', () => setChatSearchScope('all'));
$('chat-search-events')?.addEventListener('change', () => { if (chatSearchOpen) void runChatSearch(); });
$('chat-search-input')?.addEventListener('input', () => {
  clearTimeout(chatSearchTimer);
  chatSearchTimer = setTimeout(() => void runChatSearch(), 220);
});
$('chat-search-input')?.addEventListener('keydown', event => {
  if (event.key === 'Enter') {
    event.preventDefault();
    clearTimeout(chatSearchTimer);
    void runChatSearch();
  } else if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    closeChatSearch();
  }
});
$('chat-dialog')?.addEventListener('cancel', event => {
  if (chatSearchOpen) {
    event.preventDefault();
    closeChatSearch();
  }
});

document.addEventListener('keydown', event => {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    if ($('search-dialog').open) $('search-dialog').close();
    else openSearchDialog();
  } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f' && $('chat-dialog')?.open) {
    event.preventDefault();
    openChatSearch();
  }
});

/* ---------- Platform Settings & CLI Engine Updater ---------- */
function renderSettingsTabs() {
  const isEngines = settingsTab === 'engines';
  const isKeyProxy = settingsTab === 'key-proxy';
  const isFeishu = settingsTab === 'feishu';
  const isRemote = settingsTab === 'remote';
  const isGeneral = settingsTab === 'general';
  $('settings-tab-engines').classList.toggle('is-active', isEngines);
  $('settings-tab-engines').setAttribute('aria-selected', String(isEngines));
  $('settings-tab-key-proxy').classList.toggle('is-active', isKeyProxy);
  $('settings-tab-key-proxy').setAttribute('aria-selected', String(isKeyProxy));
  $('settings-tab-feishu').classList.toggle('is-active', isFeishu);
  $('settings-tab-feishu').setAttribute('aria-selected', String(isFeishu));
  $('settings-tab-remote').classList.toggle('is-active', isRemote);
  $('settings-tab-remote').setAttribute('aria-selected', String(isRemote));
  $('settings-tab-general').classList.toggle('is-active', isGeneral);
  $('settings-tab-general').setAttribute('aria-selected', String(isGeneral));
  $('settings-panel-engines').hidden = !isEngines;
  $('key-proxy-form').hidden = !isKeyProxy;
  $('feishu-form').hidden = !isFeishu;
  $('remote-form').hidden = !isRemote;
  $('platform-settings-form').hidden = !isGeneral;
}

function formatModelsText(models) {
  return (models ?? [])
    .map(m => (m.label && m.label !== m.id ? `${m.id} | ${m.label}` : m.id))
    .join('\n');
}

function parseModelsText(text) {
  const seen = new Set();
  const models = [];
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const pipe = line.indexOf('|');
    const id = (pipe >= 0 ? line.slice(0, pipe) : line).trim();
    const label = (pipe >= 0 ? line.slice(pipe + 1) : '').trim();
    if (!id) continue;
    if (!/^[\w./:@+-]+$/.test(id)) throw new Error(`模型 ID 格式无效：${id}`);
    if (seen.has(id)) continue;
    seen.add(id);
    models.push(label && label !== id ? { id, label } : { id });
  }
  return models;
}

function buildKeyProxyDraft(data) {
  const providers = data?.providers ?? {};
  return Object.fromEntries(Object.entries(providers).map(([name, cfg]) => [name, {
    displayName: cfg.displayName ?? '',
    protocol: cfg.protocol ?? 'openai-compatible',
    upstreamBaseUrl: cfg.upstreamBaseUrl ?? '',
    cooldownMs: cfg.cooldownMs ?? 3600000,
    modelsText: formatModelsText(cfg.models),
    keys: (cfg.keys ?? []).map(k => ({
      id: k.id,
      label: k.label ?? '',
      maskedKey: k.maskedKey ?? '',
      apiKey: '',
      enabled: Boolean(k.enabled),
      status: k.status ?? 'active',
      requests: k.requests ?? 0,
      rateLimits: k.rateLimits ?? 0,
      cooldownUntil: k.cooldownUntil ?? null,
      cooldownRemainingMs: k.cooldownRemainingMs ?? 0,
      lastError: k.lastError ?? null,
      isNew: false,
    })),
  }]));
}

function resetFetchedModelsPicker() {
  keyProxyFetchedModels = [];
  keyProxySelectedFetched = new Set();
  $('kp-fetched-picker').hidden = true;
  $('kp-fetched-filter').value = '';
  $('kp-fetched-summary').textContent = '';
  $('kp-fetched-list').replaceChildren();
}

function renderFetchedModelsList() {
  const filter = $('kp-fetched-filter').value.trim().toLowerCase();
  const filtered = filter
    ? keyProxyFetchedModels.filter(m => m.id.toLowerCase().includes(filter) || (m.label || '').toLowerCase().includes(filter))
    : keyProxyFetchedModels;
  $('kp-fetched-summary').textContent = `共 ${keyProxyFetchedModels.length} 个，已选 ${keyProxySelectedFetched.size} 个`;
  const listEl = $('kp-fetched-list');
  if (!filtered.length) {
    listEl.replaceChildren(el('span', 'field-hint', '没有匹配的模型'));
    return;
  }
  const nodes = filtered.slice(0, 200).map(m => {
    const labelEl = el('label', 'kp-fetched-item');
    labelEl.title = m.label ? `${m.id} (${m.label})` : m.id;
    const chk = el('input');
    chk.type = 'checkbox';
    chk.checked = keyProxySelectedFetched.has(m.id);
    chk.onchange = () => {
      if (chk.checked) keyProxySelectedFetched.add(m.id);
      else keyProxySelectedFetched.delete(m.id);
      $('kp-fetched-summary').textContent = `共 ${keyProxyFetchedModels.length} 个，已选 ${keyProxySelectedFetched.size} 个`;
    };
    const text = el('span', '', m.label && m.label !== m.id ? `${m.id} · ${m.label}` : m.id);
    labelEl.append(chk, text);
    return labelEl;
  });
  if (filtered.length > 200) {
    nodes.push(el('span', 'field-hint', `仅展示前 200 项，请输入关键词缩小范围…`));
  }
  listEl.replaceChildren(...nodes);
}

function renderKeyProxyPresets() {
  const wrap = $('kp-presets');
  if (!wrap || wrap.childElementCount > 0) return;
  const label = el('span', 'field-hint', '快捷模板：');
  const chips = keyProxyPresets.map(preset => {
    const btn = el('button', 'kp-preset-chip', preset.displayName);
    btn.type = 'button';
    btn.onclick = () => addKeyProxyProvider(preset);
    return btn;
  });
  wrap.replaceChildren(label, ...chips);
}

function addKeyProxyProvider(presetOrId) {
  if (!keyProxyDraft) keyProxyDraft = buildKeyProxyDraft(keyProxyData);
  const preset = typeof presetOrId === 'string' ? null : presetOrId;
  const baseId = (preset ? preset.id : presetOrId).trim();
  if (!baseId || !/^[a-zA-Z0-9._-]+$/.test(baseId)) {
    report({ message: '供应商 ID 仅支持英文字母、数字、点、下划线或短横线' }, 'key-proxy-notice');
    return;
  }
  let id = baseId;
  if (preset && keyProxyDraft[id]) {
    let idx = 2;
    while (keyProxyDraft[`${baseId}-${idx}`]) idx++;
    id = `${baseId}-${idx}`;
  } else if (keyProxyDraft[id]) {
    keyProxyProvider = id;
    $('kp-new-provider-box').hidden = true;
    renderKeyProxyPanel();
    report({ message: `供应商「${id}」已存在，已自动切换过去` }, 'key-proxy-notice', 'success');
    return;
  }
  keyProxyDraft[id] = {
    displayName: preset?.displayName ?? '',
    protocol: preset?.protocol ?? 'openai-compatible',
    upstreamBaseUrl: preset?.upstreamBaseUrl ?? '',
    cooldownMs: 3600000,
    modelsText: formatModelsText(preset?.models ?? []),
    keys: [{
      id: 'key_' + Date.now().toString(36) + '_1',
      label: '主 Key',
      maskedKey: '',
      apiKey: '',
      enabled: true,
      status: 'active',
      requests: 0,
      rateLimits: 0,
      cooldownRemainingMs: 0,
      lastError: null,
      isNew: true,
    }],
  };
  keyProxyProvider = id;
  keyProxyDirty = true;
  $('kp-new-provider-box').hidden = true;
  $('kp-new-provider-id').value = '';
  resetFetchedModelsPicker();
  report(null, 'key-proxy-notice');
  renderKeyProxyPanel();
  if (!keyProxyDraft[id].upstreamBaseUrl) $('kp-upstream-url').focus();
  else $('key-proxy-list').querySelector('input[type="password"]')?.focus();
}

function formatCooldownDuration(ms) {
  const totalMins = Math.max(1, Math.ceil(ms / 60000));
  if (totalMins < 60) return `${totalMins}m`;
  const totalHours = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  if (totalHours < 24) return mins ? `${totalHours}h ${mins}m` : `${totalHours}h`;
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return hours ? `${days}天${hours}小时` : `${days}天`;
}

function renderKeyProxyPanel() {
  const statusWrap = $('key-proxy-status');
  const providerSelect = $('kp-provider-select');
  const list = $('key-proxy-list');
  if (!keyProxyData || !keyProxyDraft) {
    statusWrap.replaceChildren(el('span', 'field-hint', '正在读取本机密钥代理状态…'));
    list.replaceChildren();
    return;
  }

  const runningBadge = keyProxyData.running
    ? el('span', 'ver-badge is-update', `运行中 · 127.0.0.1:${keyProxyData.port}`)
    : el('span', 'ver-badge is-native', '待命（按需启动）');
  statusWrap.replaceChildren(
    runningBadge,
    el('span', 'field-hint', `活跃代理会话：${keyProxyData.activeTunnels ?? 0}`)
  );

  const names = Object.keys(keyProxyDraft);
  if (!names.length) {
    keyProxyDraft['opencode-go'] = {
      displayName: '', protocol: 'openai-compatible',
      upstreamBaseUrl: 'https://opencode.ai/inference/go/openai/v1', cooldownMs: 3600000, modelsText: '', keys: [],
    };
    names.push('opencode-go');
  }
  if (!keyProxyDraft[keyProxyProvider]) keyProxyProvider = names[0];
  providerSelect.replaceChildren(...names.map(name => {
    const item = keyProxyDraft[name];
    const label = item.displayName ? `${item.displayName} (${name})` : (name === 'opencode-go' ? 'opencode-go（内置）' : name);
    return new Option(label, name);
  }));
  providerSelect.value = keyProxyProvider;
  $('kp-del-provider').hidden = keyProxyProvider === 'opencode-go';
  renderKeyProxyPresets();

  const cfg = keyProxyDraft[keyProxyProvider];
  $('kp-display-name').value = cfg.displayName ?? '';
  $('kp-protocol').value = cfg.protocol || 'openai-compatible';
  $('kp-upstream-url').value = cfg.upstreamBaseUrl;
  $('kp-cooldown-min').value = String(Math.max(1, Math.round((cfg.cooldownMs || 3600000) / 60000)));
  $('kp-models-input').value = cfg.modelsText ?? '';

  if (!cfg.keys.length) {
    list.replaceChildren(el('div', 'drawer-empty', '尚未配置任何 API Key，点击右上角「+ 添加 Key」开始配置'));
    return;
  }

  const rows = cfg.keys.map((item, idx) => {
    const row = el('div', 'kp-row' + (item.enabled ? '' : ' is-disabled'));
    const top = el('div', 'kp-row-top');

    const orderBox = el('div', 'kp-order-btns');
    const upBtn = el('button', 'kp-order-btn', '↑');
    upBtn.type = 'button';
    upBtn.title = '提高优先级';
    upBtn.disabled = idx === 0;
    upBtn.onclick = () => {
      [cfg.keys[idx - 1], cfg.keys[idx]] = [cfg.keys[idx], cfg.keys[idx - 1]];
      keyProxyDirty = true;
      renderKeyProxyPanel();
    };
    const downBtn = el('button', 'kp-order-btn', '↓');
    downBtn.type = 'button';
    downBtn.title = '降低优先级';
    downBtn.disabled = idx === cfg.keys.length - 1;
    downBtn.onclick = () => {
      [cfg.keys[idx], cfg.keys[idx + 1]] = [cfg.keys[idx + 1], cfg.keys[idx]];
      keyProxyDirty = true;
      renderKeyProxyPanel();
    };
    orderBox.append(upBtn, downBtn);

    const labelInput = el('input');
    labelInput.type = 'text';
    labelInput.value = item.label;
    labelInput.placeholder = `Key #${idx + 1} 备注（如 主 Key）`;
    labelInput.oninput = () => { item.label = labelInput.value; keyProxyDirty = true; };

    const keyInput = el('input', 'mono-input');
    keyInput.type = 'password';
    keyInput.autocomplete = 'off';
    keyInput.value = item.apiKey;
    keyInput.placeholder = item.isNew ? '粘贴新 API Key（必填）' : `已保存 ${item.maskedKey || '****'}（留空保持不变）`;
    keyInput.oninput = () => { item.apiKey = keyInput.value; keyProxyDirty = true; };

    let badgeText = '可用';
    let badgeClass = 'is-latest';
    if (item.isNew) {
      badgeText = '待保存';
      badgeClass = 'is-update';
    } else if (!item.enabled) {
      badgeText = '已停用';
      badgeClass = 'is-native';
    } else if (item.status === 'cooldown' && item.cooldownRemainingMs > 0) {
      badgeText = `冷却中 · ${formatCooldownDuration(item.cooldownRemainingMs)}`;
      badgeClass = 'is-missing';
    }
    const badge = el('span', 'ver-badge ' + badgeClass, badgeText);
    if (item.status === 'cooldown' && item.cooldownUntil) {
      badge.title = '预计恢复：' + new Date(item.cooldownUntil).toLocaleString();
    }
    top.append(orderBox, labelInput, keyInput, badge);

    const foot = el('div', 'kp-row-foot');
    const meta = el('div', 'kp-row-meta');
    meta.append(el('span', '', `#${idx + 1}`), el('span', '', `请求 ${item.requests} · 429 ${item.rateLimits}`));
    if (item.lastError) meta.append(el('span', 'act-err', item.lastError));

    const actions = el('div', 'kp-row-actions');
    const toggle = el('label', 'toggle-label');
    const chk = el('input');
    chk.type = 'checkbox';
    chk.checked = item.enabled;
    chk.onchange = () => {
      item.enabled = chk.checked;
      keyProxyDirty = true;
      renderKeyProxyPanel();
    };
    const track = el('span', 'toggle-track');
    track.setAttribute('aria-hidden', 'true');
    toggle.append(chk, track, el('span', '', item.enabled ? '启用' : '停用'));

    const delBtn = el('button', 'kp-del-btn', '删除');
    delBtn.type = 'button';
    delBtn.onclick = () => {
      cfg.keys.splice(idx, 1);
      keyProxyDirty = true;
      renderKeyProxyPanel();
    };
    actions.append(toggle, delBtn);
    foot.append(meta, actions);
    row.append(top, foot);
    return row;
  });
  list.replaceChildren(...rows);
}

async function loadKeyProxy(forceReset = false) {
  const btn = $('refresh-key-proxy');
  btn.disabled = true;
  btn.classList.add('spinning');
  try {
    const res = await api('/key-proxy');
    keyProxyData = res;
    if (forceReset || !keyProxyDraft || !keyProxyDirty) {
      keyProxyDraft = buildKeyProxyDraft(res);
      keyProxyDirty = false;
    }
    if ($('settings-dialog').open && settingsTab === 'key-proxy') renderKeyProxyPanel();
  } catch (error) {
    report(error, 'key-proxy-notice');
  } finally {
    btn.disabled = false;
    btn.classList.remove('spinning');
  }
}

function renderFeishuPanel(resetInputs = false) {
  const statusWrap = $('feishu-status');
  const pairingBox = $('feishu-pairing-box');
  const testBtn = $('feishu-test-btn');
  if (!feishuData) {
    statusWrap.replaceChildren(el('span', 'field-hint', '正在读取飞书长连接状态…'));
    pairingBox.hidden = true;
    testBtn.disabled = true;
    return;
  }

  const stateMap = {
    connected: { text: '已连接', cls: 'is-latest' },
    connecting: { text: '连接中…', cls: 'is-update' },
    reconnecting: { text: '重连中…', cls: 'is-missing' },
    disconnected: { text: '未连接', cls: 'is-missing' },
    disabled: { text: '未启用', cls: 'is-native' },
  };
  const info = stateMap[feishuData.state] ?? { text: feishuData.state || '未知', cls: 'is-native' };
  const parts = [el('span', 'ver-badge ' + info.cls, info.text)];
  if (feishuData.lastError) {
    parts.push(el('span', 'act-err', feishuData.lastError));
  } else if (feishuData.state === 'connected') {
    const targetText = feishuData.targetAgentName ? `默认发给「${feishuData.targetAgentName}」` : '长连接正常';
    parts.push(el('span', 'field-hint', feishuData.allowedOpenId ? `已绑定白名单 · ${targetText}` : `等待绑定老板账号 · ${targetText}`));
  }
  statusWrap.replaceChildren(...parts);
  testBtn.disabled = !(feishuData.enabled && feishuData.allowedOpenId);

  if (feishuData.enabled && !feishuData.allowedOpenId && feishuData.pairingCode) {
    pairingBox.hidden = false;
    const cmd = `/bind ${feishuData.pairingCode}`;
    const codeEl = el('code', '', cmd);
    const copyBtn = el('button', 'btn btn-subtle', '复制配对指令');
    copyBtn.type = 'button';
    copyBtn.style.height = '26px';
    copyBtn.style.fontSize = '12px';
    copyBtn.onclick = async () => {
      try {
        await navigator.clipboard.writeText(cmd);
        notifyGlobal('已复制配对指令：' + cmd, 'success');
      } catch {
        notifyGlobal('请手动复制：' + cmd, 'info');
      }
    };
    const left = el('div', 'feishu-pairing-text');
    left.append(el('span', '', '尚未绑定老板账号，请在手机飞书私聊「OrgDeck」发送：'), codeEl);
    pairingBox.replaceChildren(left, copyBtn);
  } else {
    pairingBox.hidden = true;
    pairingBox.replaceChildren();
  }

  if (resetInputs || !feishuDirty) {
    $('feishu-enabled').checked = Boolean(feishuData.enabled);
    $('feishu-notify-all').checked = Boolean(feishuData.notifyAllAgents);
    $('feishu-app-id').value = feishuData.appId || '';
    $('feishu-app-secret').value = '';
    $('feishu-app-secret').placeholder = feishuData.hasSecret
      ? `已保存 ${feishuData.maskedSecret || '****'}（留空保持不变）`
      : '粘贴应用 App Secret';
    $('feishu-open-id').value = feishuData.allowedOpenId || '';
  }
}

async function loadFeishu(resetInputs = false) {
  const btn = $('refresh-feishu');
  btn.disabled = true;
  btn.classList.add('spinning');
  clearTimeout(feishuPollTimer);
  try {
    feishuData = await api('/feishu');
    if (resetInputs) feishuDirty = false;
    if ($('settings-dialog').open && settingsTab === 'feishu') renderFeishuPanel(resetInputs);
    if ($('settings-dialog').open && settingsTab === 'feishu' && feishuData.enabled && feishuData.state === 'connecting') {
      feishuPollTimer = setTimeout(() => loadFeishu(false), 1500);
    }
  } catch (error) {
    report(error, 'feishu-notice');
  } finally {
    btn.disabled = false;
    btn.classList.remove('spinning');
  }
}

function updateSettingsBadges() {
  const updates = engineVersions.filter(item => item.hasUpdate).length;
  $('settings-update-dot').hidden = updates === 0;
  const badge = $('settings-updates-count');
  badge.hidden = updates === 0;
  badge.textContent = String(updates);
}

function renderEngineVersions() {
  updateSettingsBadges();
  const list = $('engine-version-list');
  const summary = $('engine-version-summary');
  if (!engineVersions.length) {
    summary.textContent = '尚未获取到引擎版本信息';
    list.replaceChildren(el('div', 'drawer-empty', '点击右上角「重新检查」扫描本机 CLI 版本'));
    return;
  }

  const installedCount = engineVersions.filter(e => e.installed).length;
  const updateCount = engineVersions.filter(e => e.hasUpdate).length;
  summary.textContent = `已安装 ${installedCount} / ${engineVersions.length} 个本地 CLI` +
    (updateCount > 0 ? ` · 发现 ${updateCount} 个新版本可升级` : ' · 已知版本均已同步');

  const cards = engineVersions.map(item => {
    const card = el('div', 'engine-card' + (item.hasUpdate ? ' has-update' : ''));

    const top = el('div', 'engine-card-top');
    const title = el('div', 'engine-card-title');
    const engPill = el('span', 'pill pill-engine', item.engine);
    engPill.dataset.engine = item.engine;
    const methodLabel = !item.installed ? '未安装' : item.installMethod === 'npm' ? 'npm 全局' : '原生二进制';
    title.append(engPill, el('span', 'engine-card-label', item.label || item.engine), el('span', 'engine-method-tag', methodLabel));

    let badgeText = '未安装';
    let badgeClass = 'is-missing';
    if (item.upgrading) {
      badgeText = '正在升级…';
      badgeClass = 'is-update';
    } else if (!item.installed) {
      badgeText = '未安装';
      badgeClass = 'is-missing';
    } else if (item.hasUpdate) {
      badgeText = '可升级 v' + item.latestVersion;
      badgeClass = 'is-update';
    } else if (item.canCheckLatest && item.latestVersion) {
      badgeText = '已是最新';
      badgeClass = 'is-latest';
    } else {
      badgeText = '原生更新';
      badgeClass = 'is-native';
    }
    top.append(title, el('span', 'ver-badge ' + badgeClass, badgeText));
    card.append(top);

    const mid = el('div', 'engine-card-mid');
    const verRow = el('div', 'engine-ver-row');
    verRow.append(
      el('span', '', '当前：'),
      el('span', 'engine-ver-current', item.currentVersion ? 'v' + item.currentVersion : (item.installed ? '未知' : '未检测到'))
    );
    if (item.canCheckLatest) {
      verRow.append(
        el('span', '', '→ 最新：'),
        el('span', item.hasUpdate ? 'engine-ver-latest' : '', item.latestVersion ? 'v' + item.latestVersion : '检查失败')
      );
    } else if (item.installed) {
      verRow.append(el('span', 'field-hint', '（点击右侧按钮运行原生 update 检查并升级）'));
    }

    const actionWrap = el('div', 'act-actions');
    if (item.canUpgrade) {
      const btnText = item.upgrading
        ? '正在升级…'
        : !item.installed
          ? (item.latestVersion ? '⬇ 立即安装 v' + item.latestVersion : '⬇ 立即安装')
          : item.hasUpdate
            ? '⬆ 立即升级到 v' + item.latestVersion
            : item.canCheckLatest ? '重新安装最新' : '↻ 检查并升级';
      const upBtn = el('button', 'btn ' + ((!item.installed || item.hasUpdate) ? 'btn-primary' : 'btn-subtle'), btnText);
      upBtn.type = 'button';
      upBtn.style.height = '28px';
      upBtn.style.fontSize = '12px';
      upBtn.disabled = Boolean(item.upgrading);
      upBtn.onclick = () => triggerEngineUpgrade(item.engine);
      actionWrap.append(upBtn);
    }
    mid.append(verRow, actionWrap);
    card.append(mid);

    if (item.binaryPath) {
      const pathEl = el('div', 'engine-path', item.binaryPath);
      pathEl.title = item.binaryPath;
      card.append(pathEl);
    }
    if (item.checkError) {
      card.append(el('div', 'act-err', item.checkError));
    }

    const log = upgradeLogs.get(item.engine);
    if (log) {
      const details = el('details', 'upgrade-log ' + (log.ok ? 'is-ok' : 'is-fail'));
      details.open = !log.ok || log.upgraded;
      const summaryRow = el('summary');
      const resultText = log.ok
        ? (log.upgraded
          ? (log.beforeVersion ? `升级成功：v${log.beforeVersion} → v${log.afterVersion ?? '?'}` : `安装成功：v${log.afterVersion ?? '?'}`)
          : `执行完成：当前版本 v${log.afterVersion ?? log.beforeVersion ?? '?'}（已是最新）`)
        : `升级失败：${log.error || '退出码 ' + log.status}`;
      const cmdStr = log.command ? [log.command.command, ...(log.command.args ?? [])].join(' ') : '';
      summaryRow.append(el('span', '', resultText), el('code', '', cmdStr));
      details.append(summaryRow, el('pre', '', (log.output || '').trim() || '（无命令输出）'));
      card.append(details);
    }

    return card;
  });

  list.replaceChildren(...cards);
}

async function loadEngineVersions(refresh = false) {
  const btn = $('check-engine-versions');
  btn.disabled = true;
  btn.classList.add('spinning');
  try {
    const res = await api('/engines/versions' + (refresh ? '?refresh=1' : ''));
    engineVersions = Array.isArray(res?.engines) ? res.engines : [];
    renderEngineVersions();
  } catch (error) {
    $('engine-version-summary').textContent = '检查版本失败：' + error.message;
  } finally {
    btn.disabled = false;
    btn.classList.remove('spinning');
  }
}

async function triggerEngineUpgrade(engine) {
  const target = engineVersions.find(e => e.engine === engine);
  if (target) target.upgrading = true;
  renderEngineVersions();
  try {
    const res = await api('/engines/' + encodeURIComponent(engine) + '/upgrade', 'POST');
    upgradeLogs.set(engine, res);
    if (res.ok) {
      notifyGlobal(
        res.upgraded
          ? `${engine} 已升级：v${res.beforeVersion ?? '?'} → v${res.afterVersion ?? '?'}`
          : `${engine} 检查完成，当前已是最新 v${res.afterVersion ?? res.beforeVersion ?? '?'}`,
        'success'
      );
      loadEngineOptions(true).catch(() => {});
    } else {
      notifyGlobal(`${engine} 升级失败：${res.error || '请展开日志查看'}`);
    }
    await loadEngineVersions(true);
  } catch (error) {
    notifyGlobal(error.message);
    if (target) target.upgrading = false;
    renderEngineVersions();
  }
}

function renderPlatformSettingsForm() {
  if (!platformSettings) return;
  const form = $('platform-settings-form');
  form.elements.max_chain_depth.value = String(platformSettings.max_chain_depth ?? 12);
  form.elements.idle_session_minutes.value = String(platformSettings.idle_session_minutes ?? 10);
  form.elements.approval_escalation_minutes.value = String(platformSettings.approval_escalation_minutes ?? 0);
  form.elements.auto_handoff_tokens.value = String(platformSettings.auto_handoff_tokens ?? 0);
  form.elements.auto_handoff_turns.value = String(platformSettings.auto_handoff_turns ?? 0);
  form.elements.default_cwd.value = platformSettings.default_cwd ?? '';

  const infoBox = $('platform-runtime-info');
  if (platformRuntime) {
    const mk = (k, v) => {
      const d = el('div', 'runtime-info-item');
      const strong = el('strong', '', String(v ?? '—'));
      strong.title = String(v ?? '');
      d.append(el('span', '', k), strong);
      return d;
    };
    infoBox.replaceChildren(
      mk('Node.js 运行时', platformRuntime.nodeVersion),
      mk('监听端口', platformRuntime.port ? '127.0.0.1:' + platformRuntime.port : '—'),
      mk('数据目录', platformRuntime.dataDir)
    );
  }
}

async function loadPlatformSettings(forceRender = false) {
  try {
    const res = await api('/settings');
    platformSettings = res?.settings ?? null;
    platformRuntime = res?.runtime ?? null;
    if ($('settings-dialog').open && (forceRender || !settingsFormDirty)) renderPlatformSettingsForm();
  } catch { /* ignore on background load */ }
}

function openSettingsDialog(tab = 'engines') {
  settingsTab = tab;
  settingsFormDirty = false;
  keyProxyDirty = false;
  feishuDirty = false;
  remoteDirty = false;
  renderSettingsTabs();
  report(null, 'settings-notice');
  report(null, 'key-proxy-notice');
  report(null, 'feishu-notice');
  report(null, 'remote-notice');
  if (!$('settings-dialog').open) $('settings-dialog').showModal();
  if (platformSettings) renderPlatformSettingsForm();
  loadPlatformSettings(false);
  loadEngineVersions(false);
  if (tab === 'key-proxy') loadKeyProxy(true);
  if (tab === 'feishu') loadFeishu(true);
  if (tab === 'remote') loadRemoteAccess(true);
}

$('open-settings').onclick = () => openSettingsDialog('engines');
$('close-settings-x').onclick = () => $('settings-dialog').close();
$('cancel-settings').onclick = () => $('settings-dialog').close();
$('cancel-key-proxy').onclick = () => $('settings-dialog').close();
$('cancel-feishu').onclick = () => $('settings-dialog').close();
$('cancel-remote').onclick = () => $('settings-dialog').close();
$('settings-dialog').onclose = () => {
  nativeRequest?.abort();
  clearTimeout(feishuPollTimer);
  clearTimeout(remotePollTimer);
};
bindBackdropClose($('settings-dialog'));
$('settings-tab-engines').onclick = () => { settingsTab = 'engines'; renderSettingsTabs(); };
$('settings-tab-key-proxy').onclick = () => {
  settingsTab = 'key-proxy';
  renderSettingsTabs();
  report(null, 'key-proxy-notice');
  if (keyProxyData && keyProxyDraft) renderKeyProxyPanel();
  loadKeyProxy(false);
};
$('settings-tab-feishu').onclick = () => {
  settingsTab = 'feishu';
  renderSettingsTabs();
  report(null, 'feishu-notice');
  if (feishuData) renderFeishuPanel(false);
  loadFeishu(!feishuDirty);
};
$('settings-tab-remote').onclick = () => {
  settingsTab = 'remote';
  renderSettingsTabs();
  report(null, 'remote-notice');
  if (remoteData) renderRemotePanel(false);
  loadRemoteAccess(!remoteDirty);
};
$('settings-tab-general').onclick = () => {
  settingsTab = 'general';
  renderSettingsTabs();
  if (!settingsFormDirty) renderPlatformSettingsForm();
};

/* ---------- Remote Access & SSH Reverse Tunnel Settings ---------- */
function renderRemotePanel(resetInputs = false) {
  const statusWrap = $('remote-status');
  if (!remoteData) {
    statusWrap.replaceChildren(el('span', 'field-hint', '正在读取远程访问状态…'));
    return;
  }
  const stateMap = {
    connected: { text: '隧道已连接', cls: 'is-latest' },
    connecting: { text: '隧道连接中…', cls: 'is-update' },
    reconnecting: { text: '隧道重连中…', cls: 'is-missing' },
    disconnected: { text: '隧道未连接', cls: 'is-missing' },
    disabled: { text: '隧道未启用', cls: 'is-native' },
  };
  const info = stateMap[remoteData.tunnelState] ?? { text: remoteData.tunnelState || '未知', cls: 'is-native' };
  const parts = [el('span', 'ver-badge ' + info.cls, info.text)];
  parts.push(el('span', 'ver-badge ' + (remoteData.feishuOtpAvailable ? 'is-latest' : 'is-native'),
    remoteData.feishuOtpAvailable ? '飞书验证码可用' : '飞书验证码未就绪'));
  if (remoteData.tunnelError) {
    parts.push(el('span', 'act-err', remoteData.tunnelError));
  } else if (remoteData.publicUrl) {
    const link = el('a', 'remote-url-link', remoteData.publicUrl);
    link.href = remoteData.publicUrl;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    parts.push(link);
  }
  statusWrap.replaceChildren(...parts);

  const datalist = $('remote-ssh-hosts');
  if (datalist && Array.isArray(sshHosts)) {
    datalist.replaceChildren(...sshHosts.map(h => {
      const opt = document.createElement('option');
      opt.value = h.name || h;
      return opt;
    }));
  }

  if (resetInputs || !remoteDirty) {
    $('remote-tunnel-enabled').checked = Boolean(remoteData.tunnelEnabled);
    $('remote-public-url').value = remoteData.publicUrl || '';
    $('remote-ssh-host').value = remoteData.sshHost || '';
    $('remote-port').value = String(remoteData.remotePort || 18800);
    $('remote-session-days').value = String(remoteData.sessionDays || 30);
    $('remote-password').value = '';
    $('remote-password').placeholder = remoteData.hasPassword
      ? '已设置备用密码（留空保持不变）'
      : '设置 6 位以上备用密码（可选）';
  }
}

async function loadRemoteAccess(resetInputs = false) {
  const btn = $('refresh-remote');
  btn.disabled = true;
  btn.classList.add('spinning');
  clearTimeout(remotePollTimer);
  try {
    remoteData = await api('/remote-access');
    if (resetInputs) remoteDirty = false;
    if ($('settings-dialog').open && settingsTab === 'remote') renderRemotePanel(resetInputs);
    if ($('settings-dialog').open && settingsTab === 'remote' && remoteData.tunnelEnabled && remoteData.tunnelState === 'connecting') {
      remotePollTimer = setTimeout(() => loadRemoteAccess(false), 2000);
    }
  } catch (error) {
    report(error, 'remote-notice');
  } finally {
    btn.disabled = false;
    btn.classList.remove('spinning');
  }
}

$('refresh-remote').onclick = () => loadRemoteAccess(false);
$('remote-form').addEventListener('input', () => { remoteDirty = true; });
$('remote-form').addEventListener('change', () => { remoteDirty = true; });
$('remote-rotate-btn').onclick = async () => {
  if (!confirm('确定立即注销所有手机和外网浏览器的已登录会话？注销后需要重新输入验证码或密码登录。')) return;
  try {
    remoteData = await api('/remote-access', 'PUT', { rotateSessions: true });
    renderRemotePanel(false);
    report({ message: '已注销全部远程设备的登录状态' }, 'remote-notice', 'success');
    notifyGlobal('已注销全部远程设备', 'success');
  } catch (error) {
    report(error, 'remote-notice');
  }
};
$('remote-form').onsubmit = async event => {
  event.preventDefault();
  const saveBtn = $('save-remote');
  saveBtn.disabled = true;
  report(null, 'remote-notice');
  const payload = {
    tunnelEnabled: $('remote-tunnel-enabled').checked,
    publicUrl: $('remote-public-url').value.trim(),
    sshHost: $('remote-ssh-host').value.trim(),
    remotePort: Number($('remote-port').value),
    sessionDays: Number($('remote-session-days').value),
  };
  const pwd = $('remote-password').value;
  if (pwd) payload.password = pwd;
  try {
    remoteData = await api('/remote-access', 'PUT', payload);
    remoteDirty = false;
    renderRemotePanel(true);
    report({ message: remoteData.tunnelEnabled ? '远程配置已保存，正在维护 SSH 反向隧道' : '远程配置已保存' }, 'remote-notice', 'success');
    notifyGlobal('远程访问配置已保存', 'success');
    if (remoteData.tunnelEnabled && remoteData.tunnelState === 'connecting') {
      clearTimeout(remotePollTimer);
      remotePollTimer = setTimeout(() => loadRemoteAccess(false), 2600);
    }
  } catch (error) {
    report(error, 'remote-notice');
  } finally {
    saveBtn.disabled = false;
  }
};

/* ---------- Mobile Adaptive Team View & Navigation ---------- */
function buildHierarchicalAgents(list) {
  const byId = new Map(list.map(a => [a.id, a]));
  const children = new Map();
  const roots = [];
  for (const agent of list) {
    const parentId = agent.parent_agent_id && byId.has(agent.parent_agent_id) && agent.parent_agent_id !== agent.id
      ? agent.parent_agent_id : null;
    if (parentId) {
      if (!children.has(parentId)) children.set(parentId, []);
      children.get(parentId).push(agent);
    } else {
      roots.push(agent);
    }
  }
  const roleRank = { gm: 0, manager: 1, worker: 2 };
  const sortAgents = arr => arr.sort((a, b) => (roleRank[a.role] ?? 9) - (roleRank[b.role] ?? 9) || a.name.localeCompare(b.name, 'zh-CN'));
  sortAgents(roots);
  const ordered = [];
  const visited = new Set();
  const walk = (agent, depth) => {
    if (visited.has(agent.id)) return;
    visited.add(agent.id);
    ordered.push({ agent, depth });
    const kids = children.get(agent.id);
    if (kids) {
      sortAgents(kids);
      for (const kid of kids) walk(kid, Math.min(depth + 1, 3));
    }
  };
  for (const r of roots) walk(r, 0);
  for (const a of list) if (!visited.has(a.id)) walk(a, 0);
  return ordered;
}

function renderMobileTeamList() {
  const container = $('mobile-team-list');
  if (!container) return;
  const query = ($('mobile-search')?.value || '').trim().toLowerCase();
  const ordered = buildHierarchicalAgents(agents).filter(({ agent }) => {
    if (!query) return true;
    const hay = [agent.name, agent.engine, agent.model || '', roleNames[agent.role] || '', agentStates[agent.status] || ''].join(' ').toLowerCase();
    return hay.includes(query);
  });

  if (!ordered.length) {
    container.replaceChildren(el('div', 'drawer-empty', query ? '没有匹配的角色' : '暂无在岗角色，点击右上角「+ 新建」创建'));
    return;
  }

  const cards = ordered.map(({ agent, depth }) => {
    const pendingCount = (agent.pending_approvals ?? 0) + (agent.pending_interactions ?? 0) + (agent.pending_decisions ?? 0);
    const busy = agent.status === 'running' || agent.status === 'stopping';
    const card = el('div', 'm-agent-card' + (busy ? ' is-running' : '') + (pendingCount ? ' has-approval' : '') + (agent.status === 'error' ? ' is-error' : ''));
    card.dataset.depth = String(depth);
    card.onclick = () => openChatModal(agent.id);

    const avatar = el('div', 'm-agent-avatar', roleShort[agent.role] ?? '角');
    avatar.dataset.role = agent.role;

    const main = el('div', 'm-agent-main');
    const titleRow = el('div', 'm-agent-title-row');
    titleRow.append(el('span', 'm-agent-name', agent.name));
    if (pendingCount > 0) {
      titleRow.append(el('span', 'pill pill-approval', `待审 ${pendingCount}`));
    }
    const statusText = (busy && agent.active_started_at)
      ? `${agentStates[agent.status] ?? agent.status} · ${formatElapsed(agent.active_started_at)}`
      : (agentStates[agent.status] ?? agent.status);
    const statusPill = el('span', 'pill pill-status', statusText);
    statusPill.dataset.state = agent.status;
    titleRow.append(statusPill);

    const metaRow = el('div', 'm-agent-meta');
    const eng = el('span', 'pill pill-engine', agent.engine);
    eng.dataset.engine = agent.engine;
    metaRow.append(eng);
    if (agent.model) metaRow.append(el('span', 'm-agent-model', agent.model));
    if (agent.queued_runs > 0) metaRow.append(el('span', 'm-agent-queue', `排队 ${agent.queued_runs}`));
    if (agent.total_tokens > 0) metaRow.append(el('span', 'm-agent-tok', formatTokens(agent.total_tokens)));

    main.append(titleRow, metaRow);

    const right = el('div', 'm-agent-right');
    if (busy) {
      const stopBtn = el('button', 'm-stop-btn', '停止');
      stopBtn.type = 'button';
      stopBtn.disabled = agent.status === 'stopping';
      stopBtn.onclick = async e => {
        e.stopPropagation();
        stopBtn.disabled = true;
        try { await api('/agents/' + agent.id + '/stop', 'POST', {}); }
        catch (err) { notifyGlobal(err.message); stopBtn.disabled = false; }
      };
      right.append(stopBtn);
    } else {
      right.append(el('span', 'm-chevron', '›'));
    }

    card.append(avatar, main, right);
    return card;
  });

  container.replaceChildren(...cards);
}

function setMobileMode(mode) {
  mobileMode = mode;
  document.body.classList.toggle('mobile-canvas-mode', mode === 'canvas');
  $('mnav-team')?.classList.toggle('is-active', mode === 'team' && !$('activity-drawer').classList.contains('is-open'));
  $('mnav-canvas')?.classList.toggle('is-active', mode === 'canvas' && !$('activity-drawer').classList.contains('is-open'));
  $('mnav-activity')?.classList.toggle('is-active', $('activity-drawer').classList.contains('is-open'));
  if (mode === 'canvas') {
    setTimeout(() => canvas.fitView(), 80);
  }
}

$('mobile-search')?.addEventListener('input', renderMobileTeamList);
$('mobile-new-agent')?.addEventListener('click', () => openAgentDialog());
$('toggle-chat-config')?.addEventListener('click', () => {
  const drawer = $('chat-config-drawer');
  setChatConfigDrawerOpen(Boolean(drawer?.hidden));
});
$('mnav-team')?.addEventListener('click', () => {
  $('activity-drawer').classList.remove('is-open');
  setMobileMode('team');
});
$('mnav-activity')?.addEventListener('click', () => {
  const drawer = $('activity-drawer');
  if (drawer.classList.contains('is-open')) {
    drawer.classList.remove('is-open');
    setMobileMode(mobileMode);
  } else {
    const hasPending = allAgents.some(a => (a.pending_approvals ?? 0) + (a.pending_interactions ?? 0) + (a.pending_decisions ?? 0) > 0);
    openActivityDrawer(hasPending ? 'approvals' : 'all');
    $('mnav-team')?.classList.remove('is-active');
    $('mnav-canvas')?.classList.remove('is-active');
    $('mnav-activity')?.classList.add('is-active');
  }
});
$('mnav-canvas')?.addEventListener('click', () => {
  $('activity-drawer').classList.remove('is-open');
  setMobileMode('canvas');
});
$('mnav-settings')?.addEventListener('click', () => {
  $('activity-drawer').classList.remove('is-open');
  openSettingsDialog('remote');
});
$('close-drawer')?.addEventListener('click', () => {
  setTimeout(() => setMobileMode(mobileMode), 0);
});
$('refresh-feishu').onclick = () => loadFeishu(false);
$('feishu-form').addEventListener('input', () => { feishuDirty = true; });
$('feishu-form').addEventListener('change', () => { feishuDirty = true; });
$('feishu-test-btn').onclick = async () => {
  const btn = $('feishu-test-btn');
  btn.disabled = true;
  report(null, 'feishu-notice');
  try {
    await api('/feishu/test', 'POST');
    report({ message: '测试卡片已发送到你的飞书，请查收！' }, 'feishu-notice', 'success');
    notifyGlobal('测试消息已发送到飞书', 'success');
  } catch (error) {
    report(error, 'feishu-notice');
  } finally {
    btn.disabled = !(feishuData?.enabled && feishuData?.allowedOpenId);
  }
};
$('feishu-form').onsubmit = async event => {
  event.preventDefault();
  const saveBtn = $('save-feishu');
  saveBtn.disabled = true;
  report(null, 'feishu-notice');
  const payload = {
    enabled: $('feishu-enabled').checked,
    notifyAllAgents: $('feishu-notify-all').checked,
    appId: $('feishu-app-id').value.trim(),
    allowedOpenId: $('feishu-open-id').value.trim(),
  };
  const typedSecret = $('feishu-app-secret').value.trim();
  if (typedSecret) payload.appSecret = typedSecret;
  try {
    feishuData = await api('/feishu', 'PUT', payload);
    feishuDirty = false;
    renderFeishuPanel(true);
    report({ message: feishuData.enabled ? '飞书配置已保存，正在维护长连接' : '飞书机器人已停用并保存' }, 'feishu-notice', 'success');
    notifyGlobal('飞书机器人配置已保存', 'success');
    if (feishuData.enabled && feishuData.state === 'connecting') {
      clearTimeout(feishuPollTimer);
      feishuPollTimer = setTimeout(() => loadFeishu(false), 1500);
    }
  } catch (error) {
    report(error, 'feishu-notice');
  } finally {
    saveBtn.disabled = false;
  }
};
$('refresh-key-proxy').onclick = () => loadKeyProxy(false);
$('kp-provider-select').onchange = event => {
  keyProxyProvider = event.currentTarget.value;
  resetFetchedModelsPicker();
  renderKeyProxyPanel();
};
$('kp-add-provider').onclick = () => {
  const box = $('kp-new-provider-box');
  box.hidden = !box.hidden;
  if (!box.hidden) {
    renderKeyProxyPresets();
    $('kp-new-provider-id').focus();
  }
};
$('kp-cancel-add-provider').onclick = () => {
  $('kp-new-provider-box').hidden = true;
  $('kp-new-provider-id').value = '';
};
$('kp-confirm-add-provider').onclick = () => addKeyProxyProvider($('kp-new-provider-id').value);
$('kp-new-provider-id').addEventListener('keydown', event => {
  if (event.key === 'Enter') {
    event.preventDefault();
    addKeyProxyProvider(event.currentTarget.value);
  }
});
$('kp-del-provider').onclick = () => {
  if (!keyProxyDraft || keyProxyProvider === 'opencode-go') return;
  const label = keyProxyDraft[keyProxyProvider]?.displayName || keyProxyProvider;
  if (!confirm(`确定删除第三方供应商「${label}」？（点击保存后生效）`)) return;
  delete keyProxyDraft[keyProxyProvider];
  keyProxyProvider = Object.keys(keyProxyDraft)[0] ?? 'opencode-go';
  keyProxyDirty = true;
  resetFetchedModelsPicker();
  renderKeyProxyPanel();
};
$('kp-display-name').addEventListener('input', event => {
  if (keyProxyDraft?.[keyProxyProvider]) {
    keyProxyDraft[keyProxyProvider].displayName = event.currentTarget.value;
    keyProxyDirty = true;
  }
});
$('kp-protocol').addEventListener('change', event => {
  if (keyProxyDraft?.[keyProxyProvider]) {
    keyProxyDraft[keyProxyProvider].protocol = event.currentTarget.value;
    keyProxyDirty = true;
  }
});
$('kp-upstream-url').addEventListener('input', event => {
  if (keyProxyDraft?.[keyProxyProvider]) {
    keyProxyDraft[keyProxyProvider].upstreamBaseUrl = event.currentTarget.value.trim();
    keyProxyDirty = true;
  }
});
$('kp-cooldown-min').addEventListener('input', event => {
  const mins = Number(event.currentTarget.value);
  if (keyProxyDraft?.[keyProxyProvider] && Number.isFinite(mins) && mins > 0) {
    keyProxyDraft[keyProxyProvider].cooldownMs = Math.round(mins * 60000);
    keyProxyDirty = true;
  }
});
$('kp-models-input').addEventListener('input', event => {
  if (keyProxyDraft?.[keyProxyProvider]) {
    keyProxyDraft[keyProxyProvider].modelsText = event.currentTarget.value;
    keyProxyDirty = true;
  }
});
$('kp-fetch-models').onclick = async () => {
  const cfg = keyProxyDraft?.[keyProxyProvider];
  if (!cfg) return;
  const upstreamBaseUrl = cfg.upstreamBaseUrl.trim();
  if (!upstreamBaseUrl) {
    report({ message: '请先填写上游 API 地址（Base URL）' }, 'key-proxy-notice');
    return;
  }
  const typedKey = cfg.keys.find(k => k.enabled && k.apiKey.trim())?.apiKey.trim()
    ?? cfg.keys.find(k => k.apiKey.trim())?.apiKey.trim()
    ?? '';
  const btn = $('kp-fetch-models');
  btn.disabled = true;
  const origText = btn.textContent;
  btn.textContent = '拉取中…';
  report(null, 'key-proxy-notice');
  try {
    const res = await api('/key-proxy/fetch-models', 'POST', {
      provider: keyProxyProvider,
      upstreamBaseUrl,
      protocol: cfg.protocol || 'openai-compatible',
      ...(typedKey ? { apiKey: typedKey } : {}),
    });
    keyProxyFetchedModels = res.models ?? [];
    let existingIds = new Set();
    try { existingIds = new Set(parseModelsText(cfg.modelsText).map(m => m.id)); } catch { /* ignore */ }
    keyProxySelectedFetched = new Set(keyProxyFetchedModels.filter(m => existingIds.has(m.id)).map(m => m.id));
    if (!keyProxyFetchedModels.length) {
      resetFetchedModelsPicker();
      report({ message: '连接成功，但上游未返回模型列表，请在下方手动逐行填写模型 ID' }, 'key-proxy-notice');
      return;
    }
    $('kp-fetched-picker').hidden = false;
    $('kp-fetched-filter').value = '';
    renderFetchedModelsList();
    report({ message: `连接成功！拉取到 ${keyProxyFetchedModels.length} 个模型，勾选需要使用的模型后点「导入已选」` }, 'key-proxy-notice', 'success');
  } catch (error) {
    report(error, 'key-proxy-notice');
  } finally {
    btn.disabled = false;
    btn.textContent = origText;
  }
};
$('kp-fetched-filter').addEventListener('input', renderFetchedModelsList);
$('kp-close-fetched').onclick = resetFetchedModelsPicker;
$('kp-import-fetched').onclick = () => {
  const cfg = keyProxyDraft?.[keyProxyProvider];
  if (!cfg) return;
  if (!keyProxySelectedFetched.size) {
    report({ message: '请先勾选至少一个模型' }, 'key-proxy-notice');
    return;
  }
  let existing = [];
  try { existing = parseModelsText(cfg.modelsText); } catch { /* ignore invalid draft lines */ }
  const merged = new Map(existing.map(m => [m.id, m]));
  for (const m of keyProxyFetchedModels) {
    if (keyProxySelectedFetched.has(m.id) && !merged.has(m.id)) merged.set(m.id, m);
  }
  cfg.modelsText = formatModelsText([...merged.values()]);
  $('kp-models-input').value = cfg.modelsText;
  keyProxyDirty = true;
  resetFetchedModelsPicker();
  report({ message: `已导入模型列表（共 ${merged.size} 个），请点击右下角「保存代理配置」生效` }, 'key-proxy-notice', 'success');
};
$('kp-add-key').onclick = () => {
  if (!keyProxyDraft) keyProxyDraft = buildKeyProxyDraft(keyProxyData);
  const cfg = keyProxyDraft[keyProxyProvider];
  if (!cfg) return;
  const seq = cfg.keys.length + 1;
  cfg.keys.push({
    id: 'key_' + Date.now().toString(36) + '_' + seq,
    label: `备用 Key ${seq}`,
    maskedKey: '',
    apiKey: '',
    enabled: true,
    status: 'active',
    requests: 0,
    rateLimits: 0,
    cooldownRemainingMs: 0,
    lastError: null,
    isNew: true,
  });
  keyProxyDirty = true;
  renderKeyProxyPanel();
  const inputs = $('key-proxy-list').querySelectorAll('input[type="password"]');
  inputs[inputs.length - 1]?.focus();
};
$('key-proxy-form').onsubmit = async event => {
  event.preventDefault();
  if (!keyProxyDraft) return;
  const saveBtn = $('save-key-proxy');
  const providers = {};
  for (const [name, cfg] of Object.entries(keyProxyDraft)) {
    const upstreamBaseUrl = cfg.upstreamBaseUrl.trim();
    const cooldownMs = Math.round(Number(cfg.cooldownMs));
    if (!upstreamBaseUrl) {
      report({ message: `供应商「${name}」尚未填写上游 API 地址` }, 'key-proxy-notice');
      return;
    }
    if (!Number.isSafeInteger(cooldownMs) || cooldownMs <= 0) {
      report({ message: `供应商「${name}」的 429 冷却时长必须为正整数分钟` }, 'key-proxy-notice');
      return;
    }
    let models = [];
    try {
      models = parseModelsText(cfg.modelsText);
    } catch (error) {
      report({ message: `供应商「${name}」${error.message}` }, 'key-proxy-notice');
      return;
    }
    const keys = [];
    for (let i = 0; i < cfg.keys.length; i++) {
      const k = cfg.keys[i];
      const typed = k.apiKey.trim();
      if (k.isNew && !typed) {
        report({ message: `供应商「${name}」第 ${i + 1} 条新增 Key 尚未填写 API Key` }, 'key-proxy-notice');
        return;
      }
      keys.push({
        id: k.id,
        label: k.label.trim() || `Key ${i + 1}`,
        enabled: Boolean(k.enabled),
        ...(typed ? { apiKey: typed } : {}),
      });
    }
    const displayName = (cfg.displayName ?? '').trim();
    const protocol = cfg.protocol || 'openai-compatible';
    const entry = { upstreamBaseUrl, cooldownMs, keys };
    if (displayName) entry.displayName = displayName;
    if (protocol !== 'openai-compatible' || name !== 'opencode-go') entry.protocol = protocol;
    if (models.length) entry.models = models;
    providers[name] = entry;
  }
  saveBtn.disabled = true;
  report(null, 'key-proxy-notice');
  try {
    const res = await api('/key-proxy', 'PUT', { providers });
    keyProxyData = res;
    keyProxyDraft = buildKeyProxyDraft(res);
    keyProxyDirty = false;
    resetFetchedModelsPicker();
    renderKeyProxyPanel();
    loadEngineOptions(false).catch(() => {});
    report({ message: '供应商与密钥配置已保存，OpenCode 模型列表已同步更新' }, 'key-proxy-notice', 'success');
    notifyGlobal('供应商与密钥配置已保存', 'success');
  } catch (error) {
    report(error, 'key-proxy-notice');
  } finally {
    saveBtn.disabled = false;
  }
};
$('check-engine-versions').onclick = () => loadEngineVersions(true);
$('platform-settings-form').addEventListener('input', () => { settingsFormDirty = true; });

const settingsDirInput = $('platform-settings-form').elements.default_cwd;
$('settings-pick-dir').onclick = async () => {
  const btn = $('settings-pick-dir');
  nativeRequest?.abort();
  const request = nativeRequest = new AbortController();
  btn.disabled = true;
  try {
    const result = await api('/fs/pick-directory', 'POST', { initialDir: settingsDirInput.value.trim() }, request.signal);
    if (!result.cancelled && !request.signal.aborted && $('settings-dialog').open) {
      settingsDirInput.value = result.path;
      settingsFormDirty = true;
    }
  } catch (error) {
    if (!request.signal.aborted) report(error, 'settings-notice');
  } finally {
    if (nativeRequest === request) nativeRequest = undefined;
    btn.disabled = false;
  }
};
$('settings-browse-dir').onclick = () => {
  nativeRequest?.abort();
  activeDirInput = settingsDirInput;
  directoryListing = undefined;
  $('directory-path').textContent = '正在读取…';
  $('directory-list').replaceChildren();
  $('directory-dialog').showModal();
  browseDirectories(settingsDirInput.value.trim(), true);
};

$('platform-settings-form').onsubmit = async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const patch = {
    max_chain_depth: Number(form.elements.max_chain_depth.value),
    idle_session_minutes: Number(form.elements.idle_session_minutes.value),
    approval_escalation_minutes: Number(form.elements.approval_escalation_minutes.value),
    auto_handoff_tokens: Number(form.elements.auto_handoff_tokens.value),
    auto_handoff_turns: Number(form.elements.auto_handoff_turns.value),
    default_cwd: form.elements.default_cwd.value.trim(),
  };
  try {
    const res = await api('/settings', 'PATCH', patch);
    platformSettings = res.settings;
    platformRuntime = res.runtime;
    settingsFormDirty = false;
    renderPlatformSettingsForm();
    report({ message: '平台配置已保存并热生效' }, 'settings-notice', 'success');
    notifyGlobal('平台配置已保存并生效', 'success');
  } catch (error) {
    report(error, 'settings-notice');
  }
};

loadAgents().catch(err => notifyGlobal(err.message));
loadEngineOptions().catch(err => notifyGlobal(err.message));
loadPlatformSettings();
loadEngineVersions(false);
loadSshHosts();
