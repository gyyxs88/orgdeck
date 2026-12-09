const SVG_NS = 'http://www.w3.org/2000/svg';
const POS_KEY = 'agent_hub_node_positions_v1';
const COLLAPSE_KEY = 'agent_hub_collapsed_managers_v1';

const NODE_W = 286;
const NODE_H = 152;
const START_X = 100;
const COL_GAP = 420;
const ROW_GAP = 36;
const GROUP_GAP = 56;

const roleNames = { gm: '总经理', manager: '项目主管', worker: '员工' };
const stateNames = { idle: '空闲待命', running: '运行中', stopping: '正在停止', error: '运行异常' };

function trimFractionZeros(text) {
  return text.replace(/\.0+$|(\.\d*[1-9])0+$/, '$1');
}

export function formatTokens(n) {
  if (!n || n <= 0) return '';
  if (n < 1000) return String(n);
  if (n < 999_500) return trimFractionZeros((n / 1000).toFixed(n >= 100_000 ? 0 : 1)) + 'k';
  if (n < 999_995_000) return trimFractionZeros((n / 1_000_000).toFixed(2)) + 'M';
  if (n < 999_995_000_000) return trimFractionZeros((n / 1_000_000_000).toFixed(2)) + 'B';
  return trimFractionZeros((n / 1_000_000_000_000).toFixed(2)) + 'T';
}

export function formatElapsed(startedAt) {
  const start = Date.parse(startedAt);
  if (!Number.isFinite(start)) return '00:00';
  const totalSec = Math.max(0, Math.floor((Date.now() - start) / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const pad = v => String(v).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function svgEl(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  return node;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function loadJson(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
}

export class FlowCanvas {
  constructor(viewport, { onOpenChat, onEditAgent, onAddSubordinate, onStopAgent, onOpenApprovals, onOpenSchedules, onReparent }) {
    this.viewport = viewport;
    this.world = viewport.querySelector('#canvas-world');
    this.edgesSvg = viewport.querySelector('#edges-layer');
    this.pulsesSvg = viewport.querySelector('#pulses-layer');
    this.nodesLayer = viewport.querySelector('#nodes-layer');
    this.zoomReadout = document.getElementById('zoom-readout');

    this.callbacks = { onOpenChat, onEditAgent, onAddSubordinate, onStopAgent, onOpenApprovals, onOpenSchedules, onReparent };
    this.agents = [];
    this.liveNotes = new Map();
    this.manualPositions = new Map(Object.entries(loadJson(POS_KEY, {})));
    this.positions = new Map(this.manualPositions);
    this.collapsed = new Set(loadJson(COLLAPSE_KEY, []));
    this.edgeFlashes = new Map();
    this.edges = [];
    this.nodeEls = new Map();
    this.nodeKeys = new Map();
    this.edgeEls = new Map();
    this.edgeKeys = new Map();

    this.tx = 60;
    this.ty = 40;
    this.scale = 1;
    this.hasFitted = false;
    this.interacting = false;
    this.pendingAgents = null;

    this.#bindViewportEvents();
  }

  #latestAgent(agentId, fallback = null) {
    return this.agents.find(a => a.id === agentId) ?? fallback;
  }

  setAgents(agents) {
    if (this.interacting) {
      this.pendingAgents = agents;
      return;
    }
    this.agents = agents;
    const byId = new Map(agents.map(a => [a.id, a]));
    for (const id of [...this.liveNotes.keys()]) {
      const a = byId.get(id);
      if (!a || (a.status !== 'running' && a.status !== 'stopping')) {
        this.liveNotes.delete(id);
        const card = this.nodeEls.get(id);
        if (card && a) {
          const noteEl = card.querySelector('.node-activity');
          if (noteEl) noteEl.textContent = this.#defaultActivity(a);
        }
      }
    }
    this.#layoutAndRender();
    if (!this.hasFitted && agents.length) {
      this.hasFitted = true;
      requestAnimationFrame(() => this.fitView(false));
    }
  }

  #finishInteraction() {
    this.interacting = false;
    if (this.pendingAgents) {
      const next = this.pendingAgents;
      this.pendingAgents = null;
      this.setAgents(next);
    }
  }

  setLiveNote(agentId, text) {
    if (text) this.liveNotes.set(agentId, text);
    else this.liveNotes.delete(agentId);
    const card = this.nodeEls.get(agentId);
    if (card) {
      const noteEl = card.querySelector('.node-activity');
      if (noteEl) noteEl.textContent = text || this.#defaultActivity(this.agents.find(a => a.id === agentId));
    }
  }

  updateTokens(agentId, { total_tokens, input_tokens, output_tokens } = {}) {
    const agent = this.agents.find(a => a.id === agentId);
    if (agent) {
      if (Number.isFinite(total_tokens)) agent.total_tokens = total_tokens;
      if (Number.isFinite(input_tokens)) agent.input_tokens = input_tokens;
      if (Number.isFinite(output_tokens)) agent.output_tokens = output_tokens;
    }
    const total = Number.isFinite(total_tokens) ? total_tokens : agent?.total_tokens ?? 0;
    if (total <= 0) return;
    const card = this.nodeEls.get(agentId);
    if (!card) return;
    const subRight = card.querySelector('.node-sub-right');
    if (!subRight) return;
    let tok = subRight.querySelector('.node-tokens');
    if (!tok) {
      tok = el('span', 'node-tokens', '');
      subRight.prepend(tok);
    }
    tok.textContent = formatTokens(total) + ' tok';
    const inp = Number.isFinite(input_tokens) ? input_tokens : agent?.input_tokens ?? 0;
    const out = Number.isFinite(output_tokens) ? output_tokens : agent?.output_tokens ?? 0;
    tok.title = `累计 Token：${total.toLocaleString()}（输入 ${inp.toLocaleString()} / 输出 ${out.toLocaleString()}）`;
  }

  tickTimers() {
    for (const card of this.nodeEls.values()) {
      const timerEl = card.querySelector('.node-timer[data-started-at]');
      if (timerEl) timerEl.textContent = formatElapsed(timerEl.dataset.startedAt);
    }
  }

  autoLayout() {
    this.manualPositions.clear();
    this.positions.clear();
    localStorage.removeItem(POS_KEY);
    this.#layoutAndRender();
    this.fitView(true);
  }

  zoomBy(factor, clientX, clientY) {
    const rect = this.viewport.getBoundingClientRect();
    const cx = clientX !== undefined ? clientX - rect.left : rect.width / 2;
    const cy = clientY !== undefined ? clientY - rect.top : rect.height / 2;
    const nextScale = Math.min(1.8, Math.max(0.15, this.scale * factor));
    const ratio = nextScale / this.scale;
    this.tx = cx - (cx - this.tx) * ratio;
    this.ty = cy - (cy - this.ty) * ratio;
    this.scale = nextScale;
    this.#applyTransform();
  }

  focusAgent(agentId) {
    const agent = this.agents.find(a => a.id === agentId);
    if (!agent) return;
    const byId = new Map(this.agents.map(a => [a.id, a]));
    let expanded = false;
    const visited = new Set([agentId]);
    let parentId = agent.parent_agent_id;
    while (parentId && !visited.has(parentId)) {
      if (this.collapsed.delete(parentId)) expanded = true;
      visited.add(parentId);
      parentId = byId.get(parentId)?.parent_agent_id;
    }
    if (expanded) {
      localStorage.setItem(COLLAPSE_KEY, JSON.stringify([...this.collapsed]));
      this.#layoutAndRender();
    }
    const pos = this.positions.get(agentId);
    if (!pos) return;
    const rect = this.viewport.getBoundingClientRect();
    const targetScale = Math.max(0.85, Math.min(1.15, this.scale));
    this.scale = targetScale;
    this.tx = rect.width / 2 - (pos.x + NODE_W / 2) * targetScale;
    this.ty = rect.height / 2 - (pos.y + NODE_H / 2) * targetScale;
    this.world.classList.add('smooth-transform');
    setTimeout(() => this.world.classList.remove('smooth-transform'), 320);
    this.#applyTransform();
    const card = this.nodeEls.get(agentId);
    if (card) {
      card.classList.remove('node-impact');
      void card.offsetWidth;
      card.classList.add('node-impact');
      setTimeout(() => card.classList.remove('node-impact'), 950);
    }
  }

  fitView(animate = true) {
    const visible = this.#visibleAgents();
    if (!visible.length) return;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const agent of visible) {
      const pos = this.positions.get(agent.id);
      if (!pos) continue;
      minX = Math.min(minX, pos.x);
      minY = Math.min(minY, pos.y);
      maxX = Math.max(maxX, pos.x + NODE_W);
      maxY = Math.max(maxY, pos.y + NODE_H);
    }
    if (!Number.isFinite(minX)) return;

    const rect = this.viewport.getBoundingClientRect();
    const padX = 96;
    const padY = 120;
    const bw = Math.max(maxX - minX, 320);
    const bh = Math.max(maxY - minY, 200);
    const scale = Math.min(1.08, Math.max(0.15, Math.min((rect.width - padX * 2) / bw, (rect.height - padY * 2) / bh)));

    this.scale = scale;
    this.tx = (rect.width - bw * scale) / 2 - minX * scale;
    this.ty = (rect.height - bh * scale) / 2 - minY * scale + 12;

    if (animate) {
      this.world.classList.add('smooth-transform');
      setTimeout(() => this.world.classList.remove('smooth-transform'), 320);
    }
    this.#applyTransform();
  }

  triggerSignal(fromId, toId, kind = 'dispatch') {
    const edge = this.edges.find(e =>
      (e.from === fromId && e.to === toId) || (e.from === toId && e.to === fromId)
    );
    const reverse = edge ? edge.from === toId : kind === 'callback';
    let pathD;

    if (edge) {
      const fromPos = this.positions.get(edge.from);
      const toPos = this.positions.get(edge.to);
      if (!fromPos || !toPos) return;
      pathD = this.#bezierPath(fromPos, toPos, reverse);
      const flashCls = kind === 'callback' ? 'flash-callback' : 'flash-dispatch';
      const until = Date.now() + 1550;
      this.edgeFlashes.set(edge.key, { flashCls, until });
      const edgeGroup = this.edgeEls.get(edge.key);
      if (edgeGroup) edgeGroup.classList.add('edge-flash', flashCls);
      setTimeout(() => {
        if (this.edgeFlashes.get(edge.key)?.until === until) {
          this.edgeFlashes.delete(edge.key);
          this.edgeEls.get(edge.key)?.classList.remove('edge-flash', 'flash-callback', 'flash-dispatch');
        }
      }, 1550);
    } else {
      const p1 = this.positions.get(fromId);
      const p2 = this.positions.get(toId);
      if (!p1 || !p2) return;
      pathD = this.#bezierPath(p1, p2, false);
    }

    const color = kind === 'callback' ? '#34d399' : '#a5b4fc';
    const glowColor = kind === 'callback' ? '#6ee7b7' : '#f59e0b';
    const pathId = 'sig-' + Math.random().toString(36).slice(2, 9);
    const guide = svgEl('path', { id: pathId, d: pathD, fill: 'none', stroke: 'none' });
    this.pulsesSvg.append(guide);

    const particles = [];
    for (let i = 0; i < 3; i++) {
      const circle = svgEl('circle', {
        r: i === 0 ? 5.5 : 3.8 - i * 0.7,
        fill: i === 0 ? '#ffffff' : color,
        stroke: glowColor,
        'stroke-width': i === 0 ? 2 : 1,
        opacity: String(1 - i * 0.26),
        filter: 'url(#signal-glow)',
      });
      const motion = svgEl('animateMotion', {
        dur: '1.15s',
        begin: 'indefinite',
        fill: 'freeze',
        calcMode: 'spline',
        keySplines: '0.25 0.1 0.25 1',
      });
      const mpath = svgEl('mpath');
      mpath.setAttributeNS('http://www.w3.org/1999/xlink', 'xlink:href', '#' + pathId);
      mpath.setAttribute('href', '#' + pathId);
      motion.append(mpath);
      circle.append(motion);
      this.pulsesSvg.append(circle);
      if (typeof motion.beginElementAt === 'function') motion.beginElementAt(i * 0.09);
      else if (typeof motion.beginElement === 'function') motion.beginElement();
      particles.push(circle);
    }

    setTimeout(() => {
      const targetCard = this.nodeEls.get(toId);
      if (targetCard) {
        targetCard.classList.remove('node-impact');
        void targetCard.offsetWidth;
        targetCard.classList.add('node-impact');
        setTimeout(() => targetCard.classList.remove('node-impact'), 900);
      }
    }, 1050);

    setTimeout(() => {
      guide.remove();
      for (const p of particles) p.remove();
    }, 1600);
  }

  #defaultActivity(agent) {
    if (!agent) return '';
    if (agent.status === 'running') return '正在执行任务…';
    if (agent.status === 'stopping') return '正在终止进程…';
    if (agent.status === 'error') return agent.last_error || '最近一轮执行异常';
    return agent.session_id ? '会话就绪 · 点击卡片沟通' : '全新空闲 · 点击卡片开始对话';
  }

  #isDescendant(ancestorId, nodeId, byId = new Map(this.agents.map(a => [a.id, a]))) {
    if (!ancestorId || !nodeId || ancestorId === nodeId) return false;
    const visited = new Set([nodeId]);
    let cur = byId.get(nodeId);
    while (cur?.parent_agent_id) {
      if (cur.parent_agent_id === ancestorId) return true;
      if (visited.has(cur.parent_agent_id)) break;
      visited.add(cur.parent_agent_id);
      cur = byId.get(cur.parent_agent_id);
    }
    return false;
  }

  #effectiveParentId(agent, byId, primaryGm) {
    if (agent.role === 'gm') return null;
    if (agent.parent_agent_id && agent.parent_agent_id !== agent.id && byId.has(agent.parent_agent_id) &&
        !this.#isDescendant(agent.id, agent.parent_agent_id, byId)) {
      return agent.parent_agent_id;
    }
    return primaryGm && primaryGm.id !== agent.id ? primaryGm.id : null;
  }

  #visibleAgents() {
    const byId = new Map(this.agents.map(a => [a.id, a]));
    return this.agents.filter(agent => {
      const visited = new Set([agent.id]);
      let parentId = agent.parent_agent_id;
      while (parentId && !visited.has(parentId)) {
        const parent = byId.get(parentId);
        if (!parent) break;
        if (this.collapsed.has(parentId)) return false;
        visited.add(parentId);
        parentId = parent.parent_agent_id;
      }
      return true;
    });
  }

  #computeTopology() {
    const byId = new Map(this.agents.map(a => [a.id, a]));
    const primaryGm = this.agents.find(a => a.role === 'gm') ?? null;
    const childrenByParent = new Map();
    const roots = [];

    for (const agent of this.agents) {
      const parentId = this.#effectiveParentId(agent, byId, primaryGm);
      if (parentId) {
        if (!childrenByParent.has(parentId)) childrenByParent.set(parentId, []);
        childrenByParent.get(parentId).push(agent);
      } else {
        roots.push(agent);
      }
    }

    const roleOrder = { gm: 0, manager: 1, worker: 2 };
    for (const list of childrenByParent.values()) {
      list.sort((a, b) => (roleOrder[a.role] ?? 9) - (roleOrder[b.role] ?? 9));
    }
    roots.sort((a, b) => (roleOrder[a.role] ?? 9) - (roleOrder[b.role] ?? 9));

    const descendantCounts = new Map();
    const countDescendants = (id, stack = new Set()) => {
      if (descendantCounts.has(id)) return descendantCounts.get(id);
      if (stack.has(id)) return 0;
      stack.add(id);
      let total = 0;
      for (const child of childrenByParent.get(id) ?? []) {
        total += 1 + countDescendants(child.id, stack);
      }
      stack.delete(id);
      descendantCounts.set(id, total);
      return total;
    };
    for (const agent of this.agents) countDescendants(agent.id);

    const visibleChildren = id => (this.collapsed.has(id) ? [] : (childrenByParent.get(id) ?? []));
    const heights = new Map();
    const measureHeight = (id, stack = new Set()) => {
      if (heights.has(id)) return heights.get(id);
      if (stack.has(id)) return NODE_H;
      stack.add(id);
      const kids = visibleChildren(id);
      let h = NODE_H;
      if (kids.length) {
        let sum = 0;
        for (let i = 0; i < kids.length; i++) {
          const ch = measureHeight(kids[i].id, stack);
          if (i > 0) {
            const prevHasKids = visibleChildren(kids[i - 1].id).length > 0;
            const curHasKids = visibleChildren(kids[i].id).length > 0;
            sum += (prevHasKids || curHasKids) ? GROUP_GAP : ROW_GAP;
          }
          sum += ch;
        }
        h = Math.max(NODE_H, sum);
      }
      stack.delete(id);
      heights.set(id, h);
      return h;
    };

    const autoPos = new Map();
    const place = (id, depth, topY, stack = new Set()) => {
      if (stack.has(id)) return;
      stack.add(id);
      const blockH = measureHeight(id);
      autoPos.set(id, { x: START_X + depth * COL_GAP, y: topY + (blockH - NODE_H) / 2 });
      const kids = visibleChildren(id);
      let y = topY;
      for (let i = 0; i < kids.length; i++) {
        const kid = kids[i];
        if (i > 0) {
          const prevHasKids = visibleChildren(kids[i - 1].id).length > 0;
          const curHasKids = visibleChildren(kid.id).length > 0;
          y += (prevHasKids || curHasKids) ? GROUP_GAP : ROW_GAP;
        }
        place(kid.id, depth + 1, y, stack);
        y += measureHeight(kid.id);
      }
      stack.delete(id);
    };

    let rootY = 120;
    for (const root of roots) {
      const h = measureHeight(root.id);
      place(root.id, 0, rootY);
      rootY += h + GROUP_GAP;
    }

    this.positions = new Map(autoPos);
    for (const [id, pos] of this.manualPositions) {
      if (byId.has(id)) this.positions.set(id, pos);
    }

    const visible = this.#visibleAgents();
    const visibleIds = new Set(visible.map(a => a.id));
    const edges = [];
    for (const agent of visible) {
      const bossId = this.#effectiveParentId(agent, byId, primaryGm);
      if (bossId && bossId !== agent.id && visibleIds.has(bossId)) {
        edges.push({
          key: bossId + '->' + agent.id,
          from: bossId,
          to: agent.id,
          tier: agent.role === 'manager' ? 'gm-manager' : 'manager-worker',
        });
      }
    }

    return { descendantCounts, edges };
  }

  #bezierPath(fromPos, toPos, reverse = false) {
    const x1 = fromPos.x + NODE_W;
    const y1 = fromPos.y + NODE_H / 2;
    const x2 = toPos.x;
    const rawY2 = toPos.y + NODE_H / 2;
    // Keep a non-zero SVG bounding-box height so objectBoundingBox linearGradients render on horizontal edges.
    const y2 = rawY2 === y1 ? rawY2 + 0.1 : rawY2;
    const dx = Math.max(70, Math.abs(x2 - x1) * 0.48);
    if (!reverse) {
      return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
    }
    return `M ${x2} ${y2} C ${x2 - dx} ${y2}, ${x1 + dx} ${y1}, ${x1} ${y1}`;
  }

  #nodeRenderKey(agent, descendantCount, pos) {
    return JSON.stringify([
      pos?.x ?? 100, pos?.y ?? 120, agent.name, agent.role, agent.engine, agent.status,
      agent.archived ? 1 : 0, agent.require_approval ? 1 : 0, agent.cwd, agent.model ?? '',
      agent.effort ?? '', agent.service_tier ?? '', agent.session_id ? 1 : 0, agent.last_error ?? '',
      agent.pending_approvals ?? 0, agent.pending_interactions ?? 0, agent.pending_decisions ?? 0,
      agent.queued_runs ?? 0, agent.active_schedules ?? 0, agent.active_started_at ?? '',
      agent.total_tokens ?? 0, agent.input_tokens ?? 0, agent.output_tokens ?? 0,
      descendantCount, this.collapsed.has(agent.id) ? 1 : 0,
      agent.engine === 'opencode-ssh' ? (agent.extra_config_json ?? '') : '',
    ]);
  }

  #layoutAndRender() {
    const { descendantCounts, edges } = this.#computeTopology();
    this.edges = edges;

    const visible = this.#visibleAgents();
    const visibleIds = new Set(visible.map(a => a.id));

    for (const [id, oldCard] of [...this.nodeEls]) {
      if (!visibleIds.has(id)) {
        oldCard.remove();
        this.nodeEls.delete(id);
        this.nodeKeys.delete(id);
      }
    }

    for (const agent of visible) {
      const descCount = descendantCounts.get(agent.id) ?? 0;
      const pos = this.positions.get(agent.id) ?? { x: 100, y: 120 };
      const key = this.#nodeRenderKey(agent, descCount, pos);
      const existing = this.nodeEls.get(agent.id);
      if (existing && this.nodeKeys.get(agent.id) === key) {
        continue;
      }
      const card = this.#buildNodeCard(agent, descCount);
      if (existing) existing.replaceWith(card);
      else this.nodesLayer.append(card);
      this.nodeEls.set(agent.id, card);
      this.nodeKeys.set(agent.id, key);
    }

    this.#renderEdges();
    this.#applyTransform();
  }

  #renderEdges() {
    const byId = new Map(this.agents.map(a => [a.id, a]));
    const nextEdgeKeys = new Set();

    for (const edge of this.edges) {
      const fromPos = this.positions.get(edge.from);
      const toPos = this.positions.get(edge.to);
      if (!fromPos || !toPos) continue;
      nextEdgeKeys.add(edge.key);

      const d = this.#bezierPath(fromPos, toPos, false);
      const target = byId.get(edge.to);
      const source = byId.get(edge.from);
      const active = target?.status === 'running' || target?.status === 'stopping';
      const errored = target?.status === 'error';

      const activeFlash = this.edgeFlashes.get(edge.key);
      const flashClasses = activeFlash && activeFlash.until > Date.now() ? ['edge-flash', activeFlash.flashCls] : [];
      const cls = [
        'flow-edge',
        'tier-' + edge.tier,
        active ? 'is-active' : '',
        errored ? 'is-error' : '',
        source?.status === 'running' ? 'source-active' : '',
        ...flashClasses,
      ].filter(Boolean).join(' ');

      const sig = d + '|' + cls;
      const existing = this.edgeEls.get(edge.key);
      if (existing) {
        if (this.edgeKeys.get(edge.key) !== sig) {
          existing.setAttribute('class', cls);
          for (const pathEl of existing.children) pathEl.setAttribute('d', d);
          this.edgeKeys.set(edge.key, sig);
        }
        continue;
      }

      const g = svgEl('g', { class: cls });
      const base = svgEl('path', { d, class: 'edge-base' });
      const flow = svgEl('path', { d, class: 'edge-flow' });
      g.append(base, flow);
      this.edgesSvg.append(g);
      this.edgeEls.set(edge.key, g);
      this.edgeKeys.set(edge.key, sig);
    }

    for (const [key, oldEdge] of [...this.edgeEls]) {
      if (!nextEdgeKeys.has(key)) {
        oldEdge.remove();
        this.edgeEls.delete(key);
        this.edgeKeys.delete(key);
      }
    }
  }

  #buildNodeCard(agent, descendantCount) {
    const pos = this.positions.get(agent.id) ?? { x: 100, y: 120 };
    const card = el('div', 'flow-node role-' + agent.role);
    card.dataset.id = agent.id;
    card.dataset.role = agent.role;
    card.dataset.state = agent.status;
    const pendingCount = (agent.pending_approvals ?? 0) + (agent.pending_interactions ?? 0) + (agent.pending_decisions ?? 0);
    if (agent.archived) card.classList.add('is-archived');
    if (pendingCount > 0) card.classList.add('has-approval');
    card.style.left = pos.x + 'px';
    card.style.top = pos.y + 'px';

    // Animated border glow layer for running state
    card.append(el('div', 'node-glow-ring'));

    // Interactive drag-to-connect ports
    if (agent.role !== 'gm') {
      const portIn = el('span', 'node-port port-in');
      portIn.title = '拖拽此端口连到上级节点，更改直属上级';
      this.#bindPortConnect(portIn, agent, 'in');
      card.append(portIn);
    }
    if (agent.role !== 'worker') {
      const portOut = el('span', 'node-port port-out');
      portOut.title = '拖拽此端口连到下属节点，调整汇报连线';
      this.#bindPortConnect(portOut, agent, 'out');
      card.append(portOut);
    }

    const inner = el('div', 'node-inner');

    // Header row: role badge + engine + status + quick action buttons
    const head = el('div', 'node-head');
    const tags = el('div', 'node-tags');
    const roleTag = el('span', 'pill pill-role', roleNames[agent.role] ?? agent.role);
    roleTag.dataset.role = agent.role;
    const engTag = el('span', 'pill pill-engine', agent.engine);
    engTag.dataset.engine = agent.engine;
    tags.append(roleTag, engTag);
    const totalPending = (agent.pending_approvals ?? 0) + (agent.pending_interactions ?? 0) + (agent.pending_decisions ?? 0);
    if (totalPending > 0) {
      const label = (agent.pending_decisions ?? 0) > 0 && !(agent.pending_approvals ?? 0) && !(agent.pending_interactions ?? 0)
        ? '待拍板 ' + totalPending
        : (agent.pending_interactions ?? 0) > 0 && !(agent.pending_approvals ?? 0) && !(agent.pending_decisions ?? 0)
          ? '待确认 ' + totalPending
          : '待审 ' + totalPending;
      const apprBtn = el('button', 'pill pill-approval', label);
      apprBtn.type = 'button';
      apprBtn.title = '点击打开审批与交互确认列表';
      apprBtn.onclick = e => { e.stopPropagation(); this.callbacks.onOpenApprovals?.(this.#latestAgent(agent.id, agent)); };
      tags.append(apprBtn);
    } else if (agent.require_approval) {
      const guard = el('span', 'pill pill-guard', '审批');
      guard.title = '已开启上级派发人工审批';
      tags.append(guard);
    }
    if (agent.active_schedules > 0) {
      const cronBtn = el('button', 'pill pill-cron');
      cronBtn.type = 'button';
      cronBtn.title = `已启用 ${agent.active_schedules} 个定时任务（点击管理）`;
      cronBtn.innerHTML = '<svg class="pill-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15.5 14"/></svg>';
      cronBtn.append(document.createTextNode(String(agent.active_schedules)));
      cronBtn.onclick = e => { e.stopPropagation(); this.callbacks.onOpenSchedules?.(this.#latestAgent(agent.id, agent)); };
      tags.append(cronBtn);
    }
    if (agent.queued_runs > 0) {
      const qTag = el('span', 'pill pill-queued', '排队 ' + agent.queued_runs);
      qTag.title = `当前有 ${agent.queued_runs} 个任务排队等待执行`;
      tags.append(qTag);
    }

    const actions = el('div', 'node-actions');
    if (agent.role !== 'worker') {
      const addBtn = el('button', 'node-icon-btn');
      addBtn.type = 'button';
      addBtn.title = agent.role === 'gm' ? '在此总经理下新建项目主管' : '在此主管下新建下属（子主管或员工）';
      addBtn.innerHTML = '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>';
      addBtn.onclick = e => { e.stopPropagation(); this.callbacks.onAddSubordinate(this.#latestAgent(agent.id, agent)); };
      actions.append(addBtn);
    }
    const cfgBtn = el('button', 'node-icon-btn');
    cfgBtn.type = 'button';
    cfgBtn.title = '角色设置';
    cfgBtn.innerHTML = '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>';
    cfgBtn.onclick = e => { e.stopPropagation(); this.callbacks.onEditAgent(this.#latestAgent(agent.id, agent)); };
    actions.append(cfgBtn);
    head.append(tags, actions);

    // Body: title + live stop button + path + model
    const titleRow = el('div', 'node-title-row');
    const dot = el('span', 'status-dot');
    dot.dataset.state = agent.status;
    titleRow.append(dot, el('h3', 'node-name', agent.name));
    if (agent.status === 'running' || agent.status === 'stopping') {
      const stopBtn = el('button', 'node-stop-btn');
      stopBtn.type = 'button';
      stopBtn.disabled = agent.status === 'stopping';
      stopBtn.title = '停止当前运行';
      stopBtn.innerHTML = '<svg class="stop-icon" viewBox="0 0 24 24" fill="currentColor"><rect x="5" y="5" width="14" height="14" rx="2.5"/></svg>';
      stopBtn.append(document.createTextNode(agent.status === 'stopping' ? '停止中' : '停止'));
      stopBtn.onclick = e => { e.stopPropagation(); this.callbacks.onStopAgent(this.#latestAgent(agent.id, agent)); };
      titleRow.append(stopBtn);
    } else if (agent.status === 'error' && this.callbacks.onClearError) {
      const clearBtn = el('button', 'node-reset-err-btn', '复位');
      clearBtn.type = 'button';
      clearBtn.title = '确认已处理，将异常状态复位为空闲';
      clearBtn.onclick = e => { e.stopPropagation(); this.callbacks.onClearError(this.#latestAgent(agent.id, agent)); };
      titleRow.append(clearBtn);
    }

    const folder = agent.cwd.split(/[/\\]/).filter(Boolean).at(-1) ?? agent.cwd;
    let dirLabel = folder;
    if (agent.engine === 'opencode-ssh') {
      try {
        const host = JSON.parse(agent.extra_config_json ?? '{}')?.sshHost;
        if (host) dirLabel = host + ':' + folder;
      } catch { /* ignore */ }
    }
    const modelInfo = [agent.model || '默认模型', agent.effort, agent.service_tier].filter(Boolean).join(' · ');
    const subRow = el('div', 'node-sub');
    subRow.append(el('span', 'node-model', modelInfo));
    const subRight = el('div', 'node-sub-right');
    if (agent.total_tokens > 0) {
      const tok = el('span', 'node-tokens', formatTokens(agent.total_tokens) + ' tok');
      tok.title = `累计 Token：${agent.total_tokens.toLocaleString()}（输入 ${(agent.input_tokens ?? 0).toLocaleString()} / 输出 ${(agent.output_tokens ?? 0).toLocaleString()}）`;
      subRight.append(tok);
    }
    subRight.append(el('span', 'node-dir', dirLabel));
    subRow.append(subRight);
    subRow.title = modelInfo + '\n' + (agent.engine === 'opencode-ssh' ? dirLabel + ' · ' : '') + agent.cwd;

    // Footer: live activity + timer + status/subordinate toggle
    const foot = el('div', 'node-foot');
    const activity = el('span', 'node-activity', this.liveNotes.get(agent.id) || this.#defaultActivity(agent));
    foot.append(activity);

    const footRight = el('div', 'node-foot-right');
    const isActive = agent.status === 'running' || agent.status === 'stopping';
    if (isActive && agent.active_started_at) {
      const timer = el('span', 'node-timer', formatElapsed(agent.active_started_at));
      timer.dataset.startedAt = agent.active_started_at;
      timer.title = '本轮已运行时间';
      footRight.append(timer);
    }

    if (agent.role === 'manager' && descendantCount > 0) {
      const isCollapsed = this.collapsed.has(agent.id);
      const foldBtn = el('button', 'node-fold-btn', `${descendantCount} 下属 ${isCollapsed ? '▸' : '▾'}`);
      foldBtn.type = 'button';
      foldBtn.title = isCollapsed ? `展开名下 ${descendantCount} 个下属` : `折叠名下 ${descendantCount} 个下属`;
      foldBtn.onclick = e => {
        e.stopPropagation();
        if (this.collapsed.has(agent.id)) this.collapsed.delete(agent.id);
        else this.collapsed.add(agent.id);
        localStorage.setItem(COLLAPSE_KEY, JSON.stringify([...this.collapsed]));
        this.#layoutAndRender();
      };
      footRight.append(foldBtn);
    } else if (!isActive || !agent.active_started_at) {
      const statePill = el('span', 'node-state-text', stateNames[agent.status] ?? agent.status);
      statePill.dataset.state = agent.status;
      footRight.append(statePill);
    }
    foot.append(footRight);

    const progress = el('div', 'node-progress');
    inner.append(head, titleRow, subRow, foot, progress);
    card.append(inner);

    // Drag or click-to-open-chat handling
    this.#bindNodePointer(card, agent);
    return card;
  }

  #validConnectTargets(source, direction) {
    const byId = new Map(this.agents.map(a => [a.id, a]));
    return this.#visibleAgents().filter(target => {
      if (target.id === source.id) return false;
      if (direction === 'in') {
        if (source.role === 'gm' || source.parent_agent_id === target.id) return false;
        if (target.role !== 'gm' && target.role !== 'manager') return false;
        return !this.#isDescendant(source.id, target.id, byId);
      }
      if (source.role === 'worker' || target.role === 'gm' || target.parent_agent_id === source.id) return false;
      return !this.#isDescendant(target.id, source.id, byId);
    });
  }

  #connectCurve(x1, y1, x2, y2) {
    const dx = Math.max(64, Math.abs(x2 - x1) * 0.45);
    return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
  }

  #bindPortConnect(portEl, sourceAgent, direction) {
    const sourceAgentId = sourceAgent.id;
    portEl.addEventListener('pointerdown', event => {
      if (event.button !== 0) return;
      event.stopPropagation();
      event.preventDefault();

      const liveSource = this.#latestAgent(sourceAgentId, sourceAgent);
      const targets = this.#validConnectTargets(liveSource, direction);
      if (!targets.length) return;
      const targetIds = new Set(targets.map(t => t.id));
      const originPos = this.positions.get(liveSource.id);
      if (!originPos) return;

      const startX = direction === 'out' ? originPos.x + NODE_W : originPos.x;
      const startY = originPos.y + NODE_H / 2;

      this.interacting = true;
      this.viewport.classList.add('is-connecting');
      for (const [id, nodeEl] of this.nodeEls) {
        if (id === liveSource.id) nodeEl.classList.add('is-connect-source');
        else if (targetIds.has(id)) nodeEl.classList.add('is-connect-target');
        else nodeEl.classList.add('is-connect-dim');
      }

      const previewLine = svgEl('path', { class: 'connect-preview-line', d: `M ${startX} ${startY} L ${startX} ${startY}` });
      const previewDot = svgEl('circle', { class: 'connect-preview-dot', cx: startX, cy: startY, r: 5.5 });
      this.pulsesSvg.append(previewLine, previewDot);

      let hoveredTarget = null;
      portEl.setPointerCapture(event.pointerId);

      const hitTestTarget = (wx, wy) => {
        for (const t of targets) {
          const pos = this.positions.get(t.id);
          if (!pos) continue;
          if (wx >= pos.x - 18 && wx <= pos.x + NODE_W + 18 && wy >= pos.y - 14 && wy <= pos.y + NODE_H + 14) {
            return t;
          }
        }
        return null;
      };

      const onMove = e => {
        const rect = this.viewport.getBoundingClientRect();
        const wx = (e.clientX - rect.left - this.tx) / this.scale;
        const wy = (e.clientY - rect.top - this.ty) / this.scale;
        const nextHover = hitTestTarget(wx, wy);

        if (hoveredTarget?.id !== nextHover?.id) {
          if (hoveredTarget) this.nodeEls.get(hoveredTarget.id)?.classList.remove('is-connect-hover');
          if (nextHover) this.nodeEls.get(nextHover.id)?.classList.add('is-connect-hover');
          hoveredTarget = nextHover;
          previewLine.classList.toggle('is-snapped', Boolean(hoveredTarget));
          previewDot.classList.toggle('is-snapped', Boolean(hoveredTarget));
        }

        let endX = wx;
        let endY = wy;
        if (hoveredTarget) {
          const tPos = this.positions.get(hoveredTarget.id);
          endX = direction === 'out' ? tPos.x : tPos.x + NODE_W;
          endY = tPos.y + NODE_H / 2;
        }
        const d = direction === 'out'
          ? this.#connectCurve(startX, startY, endX, endY)
          : this.#connectCurve(endX, endY, startX, startY);
        previewLine.setAttribute('d', d);
        previewDot.setAttribute('cx', String(endX));
        previewDot.setAttribute('cy', String(endY));
      };

      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        previewLine.remove();
        previewDot.remove();
        this.viewport.classList.remove('is-connecting');
        for (const nodeEl of this.nodeEls.values()) {
          nodeEl.classList.remove('is-connect-source', 'is-connect-target', 'is-connect-dim', 'is-connect-hover');
        }
        portEl.removeEventListener('pointermove', onMove);
        portEl.removeEventListener('pointerup', onUp);
        portEl.removeEventListener('pointercancel', onCancel);
        portEl.removeEventListener('lostpointercapture', onCancel);
        this.#finishInteraction();
      };

      const onUp = e => {
        const rect = this.viewport.getBoundingClientRect();
        const wx = (e.clientX - rect.left - this.tx) / this.scale;
        const wy = (e.clientY - rect.top - this.ty) / this.scale;
        const chosen = hitTestTarget(wx, wy);
        cleanup();
        if (!chosen) return;
        const liveSource = this.#latestAgent(sourceAgentId, sourceAgent);
        const child = direction === 'in' ? liveSource : chosen;
        const boss = direction === 'in' ? chosen : liveSource;
        this.callbacks.onReparent?.(child, boss);
      };

      const onCancel = () => cleanup();

      portEl.addEventListener('pointermove', onMove);
      portEl.addEventListener('pointerup', onUp);
      portEl.addEventListener('pointercancel', onCancel);
      portEl.addEventListener('lostpointercapture', onCancel);
    });
  }

  #bindNodePointer(card, agent) {
    card.addEventListener('pointerdown', event => {
      if (event.button !== 0 || event.target.closest('button, .node-port')) return;
      event.stopPropagation();
      const startX = event.clientX;
      const startY = event.clientY;
      const origin = this.positions.get(agent.id) ?? { x: 0, y: 0 };
      let moved = false;

      card.setPointerCapture(event.pointerId);

      const onMove = e => {
        const dx = (e.clientX - startX) / this.scale;
        const dy = (e.clientY - startY) / this.scale;
        if (!moved && Math.hypot(e.clientX - startX, e.clientY - startY) > 5) {
          moved = true;
          this.interacting = true;
          card.classList.add('is-dragging');
        }
        if (!moved) return;
        const next = { x: Math.round(origin.x + dx), y: Math.round(origin.y + dy) };
        this.positions.set(agent.id, next);
        this.manualPositions.set(agent.id, next);
        card.style.left = next.x + 'px';
        card.style.top = next.y + 'px';
        this.#renderEdges();
      };

      let ended = false;
      const detach = () => {
        card.classList.remove('is-dragging');
        card.removeEventListener('pointermove', onMove);
        card.removeEventListener('pointerup', onUp);
        card.removeEventListener('pointercancel', onCancel);
        card.removeEventListener('lostpointercapture', onCancel);
      };

      const onUp = () => {
        if (ended) return;
        ended = true;
        detach();
        if (moved) {
          localStorage.setItem(POS_KEY, JSON.stringify(Object.fromEntries(this.manualPositions)));
          this.#finishInteraction();
        } else {
          this.callbacks.onOpenChat(agent.id);
        }
      };

      const onCancel = () => {
        if (ended) return;
        ended = true;
        detach();
        if (moved) {
          localStorage.setItem(POS_KEY, JSON.stringify(Object.fromEntries(this.manualPositions)));
          this.#finishInteraction();
        }
      };

      card.addEventListener('pointermove', onMove);
      card.addEventListener('pointerup', onUp);
      card.addEventListener('pointercancel', onCancel);
      card.addEventListener('lostpointercapture', onCancel);
    });
  }

  #bindViewportEvents() {
    // Pan canvas
    this.viewport.addEventListener('pointerdown', event => {
      if (event.button !== 0 || event.target.closest('.flow-node') || event.target.closest('.hud-control')) return;
      const startX = event.clientX;
      const startY = event.clientY;
      const ox = this.tx;
      const oy = this.ty;
      this.viewport.classList.add('is-panning');
      this.viewport.setPointerCapture(event.pointerId);

      const onMove = e => {
        this.tx = ox + (e.clientX - startX);
        this.ty = oy + (e.clientY - startY);
        this.#applyTransform();
      };
      const onUp = () => {
        this.viewport.classList.remove('is-panning');
        this.viewport.removeEventListener('pointermove', onMove);
        this.viewport.removeEventListener('pointerup', onUp);
        this.viewport.removeEventListener('pointercancel', onUp);
      };
      this.viewport.addEventListener('pointermove', onMove);
      this.viewport.addEventListener('pointerup', onUp);
      this.viewport.addEventListener('pointercancel', onUp);
    });

    // Zoom with wheel anchored at cursor (ignore HUD/drawer controls so drawers scroll cleanly)
    this.viewport.addEventListener('wheel', event => {
      if (event.target.closest('.hud-control')) return;
      event.preventDefault();
      const factor = event.deltaY < 0 ? 1.09 : 1 / 1.09;
      this.zoomBy(factor, event.clientX, event.clientY);
    }, { passive: false });
  }

  #applyTransform() {
    const tx = Math.round(this.tx);
    const ty = Math.round(this.ty);
    const scale = Math.round(this.scale * 1000) / 1000;
    this.world.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`;
    const grid = Math.max(14, 28 * this.scale);
    this.viewport.style.backgroundSize = `100% 100%, 100% 100%, 100% 100%, ${grid}px ${grid}px`;
    this.viewport.style.backgroundPosition = `0 0, 0 0, 0 0, ${tx}px ${ty}px`;
    if (this.zoomReadout) this.zoomReadout.textContent = Math.round(this.scale * 100) + '%';
  }
}
