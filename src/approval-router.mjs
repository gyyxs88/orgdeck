import { randomUUID } from 'node:crypto';
import { matchApprovalRule } from './approval-policy.mjs';
import { HubError } from './hub-error.mjs';

const reviewerRoles = new Set(['manager', 'gm']);
const responseHints = {
  command_approval: '{ decision: "accept" | "acceptForSession" | "decline" | "cancel" }',
  file_approval: '{ decision: "accept" | "acceptForSession" | "decline" | "cancel" }',
  permissions_approval: '{ accept: boolean, scope: "turn" | "session" }',
  user_input: '{ answers: { 问题ID: { answers: ["回答"] } } }',
  mcp_elicitation: '{ action: "accept" | "decline" | "cancel", content: 填写的对象（可选）, _meta: { persist: "session" }（可选；当请求 _meta.persist 包含 "session" 时，常规安全操作请优先带此项以免重复弹窗） }',
  acp_permission: '{ optionId: "请求中提供的选项 ID" }',
  claude_permission: '{ decision: "accept" | "acceptForSession" | "decline" | "cancel", message?: "拒绝原因（可选）" }',
};

export function approvalRouting(reviewer, escalation_trail = []) {
  return {
    assignee_type: reviewer ? 'agent' : 'human',
    assignee_agent_id: reviewer?.id ?? null,
    assignee_name: reviewer?.name ?? null,
    assignee_role: reviewer?.role ?? null,
    escalation_trail,
  };
}

export class ApprovalRouter {
  #reviews = new Map();
  #handledByRun = new Map();
  #attempt = randomUUID();
  #timeoutMs = 0;
  #unsubscribe;

  constructor(db, scheduler, { escalationTimeoutMs = 0 } = {}) {
    this.db = db;
    this.scheduler = scheduler;
    this.#timeoutMs = escalationTimeoutMs;
    scheduler.setApprovalHooks({
      resolveApprovalAssignee: (agentId, parentRunId) =>
        this.#findReviewer(this.db.getAgent(this.#senderId(parentRunId)), [agentId]),
      resolveInteractionAssignee: (agent, kind, params) => {
        if (kind === 'mcp_elicitation' && typeof params?.url === 'string' && params.url.trim()) return null;
        return this.#findReviewer(agent);
      },
      tryAutoApproveInteraction: (agent, kind, params, validateResponse) => {
        const rules = this.db.listApprovalRules({ agentId: agent.id, enabledOnly: true, kind });
        const hit = matchApprovalRule(rules, agent, kind, params);
        if (!hit) return null;
        try {
          if (validateResponse) validateResponse(hit.response);
        } catch {
          return null;
        }
        this.db.recordApprovalRuleHit(hit.rule.id);
        return hit;
      },
      onInteractionRegistered: info => this.#startReview('interaction', info.id),
      onDispatchRegistered: run => this.#startReview('dispatch', run.id),
      onInteractionResolved: id => this.#clearReview(id),
      onDispatchResolved: id => this.#clearReview(id),
    });
    this.#unsubscribe = scheduler.onRunFinished(run => this.#reviewFinished(run), { includeStopAll: false });
  }

  recover() {
    for (const run of this.db.listApprovals()) {
      if (run.approval_assignee_id) this.#startReview('dispatch', run.id);
    }
  }

  setEscalationTimeoutMs(ms) {
    this.#timeoutMs = ms;
    for (const review of this.#reviews.values()) this.#armTimer(review);
  }

  close() {
    this.#unsubscribe();
    this.scheduler.setApprovalHooks({});
    for (const review of this.#reviews.values()) clearTimeout(review.timer);
    this.#reviews.clear();
  }

  reviewerArchived(agent) {
    for (const review of [...this.#reviews.values()]) {
      if (review.reviewerId === agent.id) this.#autoEscalate(review, '上级已归档，系统自动升级');
    }
  }

  listPending(caller, { includeSubordinateReviews = false } = {}) {
    return {
      interactions: this.scheduler.listPendingInteractions().filter(info =>
        this.#mayDecide(caller, info.assignee_agent_id, info.agent_id, includeSubordinateReviews)),
      dispatches: this.db.listApprovals().filter(run =>
        this.#mayDecide(caller, run.approval_assignee_id, run.from_agent_id, includeSubordinateReviews))
        .map(run => ({ ...run, ...approvalRouting(this.db.getAgent(run.approval_assignee_id), this.#dispatchTrail(run)) })),
    };
  }

  checkDecision(caller, targetType, id, callerRunId = null) {
    const target = this.#requirePending(targetType, id);
    if (!this.#mayDecide(caller, target.assigneeId, target.initiatorId, true)) this.#forbidden();
    if (callerRunId) this.#handledByRun.set(id, callerRunId);
  }

  escalate(targetType, id, { fromAgent, note, auto = false, callerRunId = null }) {
    const target = this.#requirePending(targetType, id);
    if (!fromAgent?.id || fromAgent.id !== target.assigneeId || (!auto && fromAgent.id === target.initiatorId)) {
      this.#forbidden();
    }
    const trail = [...target.trail, {
      from_agent_id: fromAgent.id, from_name: fromAgent.name ?? null, from_role: fromAgent.role ?? null,
      note, at: new Date().toISOString(), auto,
    }];
    const reviewer = this.#findReviewer(fromAgent, [
      target.agentId, target.initiatorId, ...trail.map(step => step.from_agent_id),
    ]);
    const routing = approvalRouting(reviewer, trail);
    if (targetType === 'interaction') this.scheduler.updateInteractionRouting(id, routing);
    else this.db.updateRun(id, { approval_assignee_id: routing.assignee_agent_id, escalation_trail_json: JSON.stringify(trail) });
    if (callerRunId && !auto) this.#handledByRun.set(id, callerRunId);
    this.#clearReview(id, 'escalated', { interruptRunning: auto });

    const payload = {
      targetType, id, runId: target.run.id, agentId: target.agentId, agentName: target.agentName, kind: target.kind,
      fromAgentId: fromAgent.id, fromAgentName: fromAgent.name ?? null,
      toHuman: !reviewer, toAgentId: routing.assignee_agent_id, toAgentName: routing.assignee_name,
      note, auto, escalation_trail: trail,
    };
    this.scheduler.recordRunEvent(target.run, 'approval_escalated', payload);
    if (reviewer) this.#startReview(targetType, id);
    return payload;
  }

  #senderId(parentRunId) {
    return parentRunId ? this.db.getRun(parentRunId)?.agent_id ?? null : null;
  }

  #findReviewer(agent, skipped = []) {
    if (!agent || agent.role === 'gm') return null;
    const visited = new Set([agent.id]);
    const excluded = new Set(skipped);
    let parentId = agent.parent_agent_id;
    while (parentId && !visited.has(parentId)) {
      visited.add(parentId);
      const boss = this.db.getAgent(parentId);
      if (!boss) break;
      if (!excluded.has(boss.id) && !boss.archived && reviewerRoles.has(boss.role)) return boss;
      parentId = boss.parent_agent_id;
    }
    return null;
  }

  #isAncestor(ancestorId, agent) {
    const visited = new Set([agent.id]);
    let parentId = agent.parent_agent_id;
    while (parentId && !visited.has(parentId)) {
      if (parentId === ancestorId) return true;
      visited.add(parentId);
      parentId = this.db.getAgent(parentId)?.parent_agent_id;
    }
    return false;
  }

  #mayDecide(caller, assigneeId, initiatorId, includeSubordinateReviews) {
    if (!assigneeId || caller.id === initiatorId) return false;
    if (caller.id === assigneeId) return true;
    if (!includeSubordinateReviews || !reviewerRoles.has(caller.role)) return false;
    const assignee = this.db.getAgent(assigneeId);
    if (!assignee || assignee.role !== 'manager') return false;
    return caller.role === 'gm' || this.#isAncestor(caller.id, assignee);
  }

  #forbidden() {
    throw new HubError(403, 'FORBIDDEN', '当前角色没有此审批权限');
  }

  #dispatchTrail(run) {
    return JSON.parse(run.escalation_trail_json ?? '[]') ?? [];
  }

  #pending(type, id) {
    if (type === 'interaction') {
      const entry = this.scheduler.getPendingInteraction(id);
      if (!entry) return;
      const { info, active } = entry;
      return {
        type, id, run: active.run, kind: info.kind, agentId: info.agent_id, agentName: info.agent_name,
        initiatorId: info.agent_id, assigneeId: info.assignee_agent_id, trail: info.escalation_trail,
        details: { method: info.method, params: info.params },
      };
    }
    const run = this.db.getRun(id);
    if (run?.status !== 'pending_approval') return;
    const agent = this.db.getAgent(run.agent_id);
    return {
      type, id, run, kind: 'dispatch', agentId: agent.id, agentName: agent.name,
      initiatorId: this.#senderId(run.parent_run_id), assigneeId: run.approval_assignee_id,
      trail: this.#dispatchTrail(run),
      details: { prompt: run.prompt, agent: agent.name, role: agent.role, engine: agent.engine, cwd: agent.cwd },
    };
  }

  #requirePending(type, id) {
    const target = this.#pending(type, id);
    if (!target) throw new HubError(404, 'NOT_FOUND', '审批请求不存在或已处理');
    return target;
  }

  #prompt(target, reviewer) {
    const initiator = target.initiatorId && this.db.getAgent(target.initiatorId);
    const mainRun = this.db.latestMainRun(reviewer.id);
    const summary = reviewer.handoff_summary?.trim();
    const args = { targetType: target.type, id: target.id };
    const decision = target.type === 'dispatch' ? 'decision 为 "approve" 或 "reject"，reason 可选。' :
      'response 按请求类型填写：' + (responseHints[target.kind] ?? '使用当前引擎要求的响应对象。');
    return [
      '请审理以下请求，给出结论后结束本轮。',
      '请求类型：' + target.kind,
      '发起方：' + (initiator ? [initiator.name, initiator.role, initiator.engine, initiator.cwd].join(' · ') : '未知'),
      '请求详情：' + JSON.stringify(target.details),
      '历史升级意见（escalation_trail）：' + JSON.stringify(target.trail),
      '下属当前轮次 ID（可按需调 read_run 查阅执行上下文）：' + target.run.id,
      '你的角色 ID（可按需调 read_agent 查阅自己主线背景）：' + reviewer.id,
      ...(mainRun ? ['你主线程最近一轮 ID（可按需调 read_run 查阅）：' + mainRun.id] : []),
      ...(summary ? ['你的主线交接摘要（完整内容可用 read_agent 查阅）：' + [...summary].slice(0, 400).join('')] : []),
      '本次审理运行在独立临时会话中（不会污染你的主线程）。明显安全的常规操作可直接拍板；' +
        '若需核对项目背景或前因后果，请先按上述 ID 调用 read_run / read_agent 按需查阅，再决定放行或升级。',
      '可直接决定时，调用 decide_approval，传入 ' + JSON.stringify(args) + '，' + decision,
      '需要上级拍板时，调用 escalate_approval，传入 ' + JSON.stringify(args) + ' 并在 note 中写明分析和建议。',
    ].join('\n');
  }

  #startReview(type, id) {
    const target = this.#pending(type, id);
    if (!target?.assigneeId || this.#reviews.has(id)) return;
    const reviewer = this.db.getAgent(target.assigneeId);
    if (!reviewer || reviewer.archived || !reviewerRoles.has(reviewer.role)) {
      this.escalate(type, id, {
        fromAgent: reviewer ?? { id: target.assigneeId },
        note: '上级已归档或不可用，系统自动升级', auto: true,
      });
      return;
    }
    let run;
    try {
      ({ run } = this.scheduler.sendTask(reviewer.id, this.#prompt(target, reviewer), {
        source: 'approval', queue: true, priority: 10, sessionMode: 'ephemeral',
        idempotencyKey: ['approval', type, id, target.trail.length, reviewer.id, this.#attempt].join(':'),
      }));
    } catch (error) {
      this.escalate(type, id, { fromAgent: reviewer, note: '无法派发审理，系统自动升级：' + error.message, auto: true });
      return;
    }
    const review = { id, type, reviewerId: reviewer.id, reviewRunId: run.id, assignedAt: Date.now() };
    this.#reviews.set(id, review);
    this.#armTimer(review);
  }

  #armTimer(review) {
    clearTimeout(review.timer);
    review.timer = this.#timeoutMs > 0 ? setTimeout(() => {
      this.#autoEscalate(review, '等待上级审理超时，系统自动升级');
    }, Math.max(0, this.#timeoutMs - (Date.now() - review.assignedAt))).unref() : undefined;
  }

  #autoEscalate(review, note) {
    if (this.#reviews.get(review.id) !== review) return;
    const target = this.#pending(review.type, review.id);
    if (target?.assigneeId !== review.reviewerId) {
      this.#clearReview(review.id);
      return;
    }
    const fromAgent = this.db.getAgent(review.reviewerId) ?? { id: review.reviewerId };
    this.escalate(review.type, review.id, { fromAgent, note, auto: true });
  }

  #reviewFinished(run) {
    if (run.source !== 'approval' || !['completed', 'failed', 'stopped'].includes(run.status)) return;
    const review = this.#reviews.values().find(item => item.reviewRunId === run.id && item.reviewerId === run.agent_id);
    if (!review) return;
    const note = run.error_message ? '上级审理失败，系统自动升级：' + run.error_message :
      '未调用审批工具给出结论，系统自动升级';
    this.#autoEscalate(review, note);
  }

  #clearReview(id, reason, { interruptRunning } = {}) {
    const handledBy = this.#handledByRun.get(id);
    this.#handledByRun.delete(id);
    const review = this.#reviews.get(id);
    if (!review) return;
    clearTimeout(review.timer);
    this.#reviews.delete(id);
    const shouldInterrupt = interruptRunning ?? (handledBy !== review.reviewRunId);
    if (shouldInterrupt) {
      void this.scheduler.cancelApprovalRun(review.reviewRunId, reason).catch(console.error);
    } else {
      const cancelled = this.db.cancelQueuedRun(review.reviewRunId, reason);
      if (cancelled) this.scheduler.publishEvent(cancelled.event);
    }
  }
}
