import { HubError } from './hub-error.mjs';

const listFields = [
  'id', 'name', 'role', 'engine', 'cwd', 'model', 'effort', 'permission_mode', 'status',
  'auto_report_to', 'parent_agent_id', 'last_error', 'session_turns', 'session_input_tokens', 'session_context_window', 'handoff_updated_at',
];
const summarize = (text, limit = 1000) => text?.length > limit ? text.slice(0, limit) + '…' : text ?? null;

function forbidden() {
  throw new HubError(403, 'FORBIDDEN', '当前角色没有此操作的权限');
}

export class HubCoordinator {
  #mergedCallbacks = new Set();
  #proactiveReportedSeq = new Map();
  #proactiveSeq = 0;

  constructor(db, scheduler, {
    maxChainDepth = Number(process.env.AGENT_HUB_MAX_CHAIN_DEPTH ?? 12), onChainDepthExceeded,
  } = {}) {
    if (!Number.isSafeInteger(maxChainDepth) || maxChainDepth < 0) {
      throw new RangeError('AGENT_HUB_MAX_CHAIN_DEPTH 必须是非负整数');
    }
    this.db = db;
    this.scheduler = scheduler;
    this.maxChainDepth = maxChainDepth;
    this.onChainDepthExceeded = onChainDepthExceeded;
    this.unsubscribe = scheduler.onRunFinished(run => this.report(run), { includeStopAll: false });
  }

  isDescendant(ancestorId, targetId) {
    if (!ancestorId || !targetId || ancestorId === targetId) return false;
    const visited = new Set([targetId]);
    let current = this.db.getAgent(targetId);
    while (current?.parent_agent_id) {
      if (current.parent_agent_id === ancestorId) return true;
      if (visited.has(current.parent_agent_id)) break;
      visited.add(current.parent_agent_id);
      current = this.db.getAgent(current.parent_agent_id);
    }
    return false;
  }

  #isSubordinate(caller, target) {
    return target.role !== 'gm' && this.isDescendant(caller.id, target.id);
  }

  #canManageSchedules(caller, target) {
    return target.id === caller.id || (caller.role === 'gm' ? target.role !== 'gm' : this.#isSubordinate(caller, target));
  }

  caller(callerId, runId, { allowWorker = false } = {}) {
    const agent = this.db.getAgent(callerId);
    const parallel = runId !== 'active' ? this.scheduler.activeApprovals?.get(runId) : undefined;
    const active = parallel && parallel.run.agent_id === callerId ? parallel : this.scheduler.activeRuns.get(callerId);
    const roleAllowed = agent && (agent.role === 'gm' || agent.role === 'manager' || (allowWorker && agent.role === 'worker'));
    if (!agent || agent.archived || !roleAllowed ||
        !active || active.stopping || (runId !== 'active' && active.run.id !== runId)) forbidden();
    return { agent, run: active.run };
  }

  list(caller, includeArchived) {
    return this.db.listAgents(includeArchived)
      .filter(agent => caller.role === 'gm' || agent.id === caller.id || this.#isSubordinate(caller, agent))
      .map(agent => Object.fromEntries(listFields.map(key => [key, agent[key]])));
  }

  create(caller, fields) {
    if (fields.role !== 'worker' && fields.role !== 'manager') forbidden();
    if (fields.parent_agent_id === undefined) fields.parent_agent_id = caller.id;
    this.checkParentTarget(caller, fields.parent_agent_id);
    this.validateParent(fields.role, fields.parent_agent_id);
    if (fields.auto_report_to === undefined) fields.auto_report_to = fields.parent_agent_id ?? caller.id;
    this.checkReportTarget(caller, fields.auto_report_to);
    return this.db.createAgent(fields);
  }

  checkParentTarget(caller, parentId) {
    if (caller.role !== 'manager' || parentId === undefined) return;
    if (parentId === caller.id) return;
    const parent = parentId ? this.db.getAgent(parentId) : null;
    if (!parent || parent.role !== 'manager' || !this.#isSubordinate(caller, parent)) forbidden();
  }

  validateParent(role, parentId, selfId = null) {
    if (parentId == null) return;
    if (parentId === selfId) throw new HubError(400, 'INVALID_PARENT', '不能将自己设为直属上级');
    if (role === 'gm') throw new HubError(400, 'INVALID_PARENT', '总经理不能设置直属上级');
    const parent = this.db.getAgent(parentId);
    if (!parent) throw new HubError(400, 'INVALID_PARENT', '指定的直属上级不存在');
    if (parent.role !== 'manager' && parent.role !== 'gm') {
      const message = role === 'manager'
        ? '项目主管的直属上级只能是总经理或其他项目主管'
        : '员工的直属上级只能是项目主管或总经理';
      throw new HubError(400, 'INVALID_PARENT', message);
    }
    if (selfId && this.isDescendant(selfId, parentId)) {
      throw new HubError(400, 'INVALID_PARENT', '不能将下属设为直属上级（会产生循环层级）');
    }
  }

  checkReportTarget(caller, id) {
    if (id == null || caller.role === 'gm' || id === caller.id) return;
    const target = this.db.getAgent(id);
    if (!target || !this.#isSubordinate(caller, target)) forbidden();
  }

  validateReportTarget(id, selfId = null) {
    if (id == null) return;
    if (id === selfId || !this.db.getAgent(id)) {
      throw new HubError(400, 'INVALID_INPUT', '汇报对象必须是其他已存在的角色');
    }
  }

  target(caller, id, action) {
    const target = this.db.getAgent(id);
    if (!target) throw new HubError(404, 'NOT_FOUND', '角色不存在');
    if (action === 'read_agent' && target.id === caller.id) return target;
    const changesAgent = action === 'update_agent' || action === 'delete_agent';
    const allowed = caller.role === 'gm'
      ? target.id !== caller.id && (!changesAgent || target.role !== 'gm')
      : this.#isSubordinate(caller, target);
    if (!allowed) forbidden();
    return target;
  }

  scheduleTarget(caller, agentId) {
    const target = this.db.getAgent(agentId);
    if (!target) throw new HubError(404, 'NOT_FOUND', '角色不存在');
    if (!this.#canManageSchedules(caller, target)) forbidden();
    return target;
  }

  listSchedules(caller, agentId) {
    if (agentId !== undefined) {
      this.scheduleTarget(caller, agentId);
      return this.db.listSchedules(agentId);
    }
    const allowedIds = new Set(this.db.listAgents(true)
      .filter(agent => this.#canManageSchedules(caller, agent)).map(agent => agent.id));
    return this.db.listSchedules().filter(schedule => allowedIds.has(schedule.agent_id));
  }

  read(target, limit) {
    const recentRuns = this.db.recentRuns(target.id, limit).map(run => ({
      runId: run.id, source: run.source, status: run.status, prompt: summarize(run.prompt),
      final_text: summarize(run.final_text), error_message: summarize(run.error_message), log_path: run.log_path,
    }));
    return { agent: target, recentRuns };
  }

  searchHistory(caller, { agentId, query, source, status, since, until, includeEvents = false, limit = 20, offset = 0 } = {}) {
    let agentIds;
    if (caller.role === 'worker') {
      if (agentId !== undefined && agentId !== caller.id) forbidden();
      agentIds = [caller.id];
    } else if (agentId !== undefined) {
      const target = this.target(caller, agentId, 'read_agent');
      agentIds = [target.id];
    } else {
      agentIds = this.db.listAgents(true)
        .filter(agent => caller.role === 'gm' || agent.id === caller.id || this.#isSubordinate(caller, agent))
        .map(agent => agent.id);
    }
    return this.db.searchRuns({ agentIds, query, source, status, since, until, includeEvents, limit, offset });
  }

  send(caller, parent, target, { prompt, queue, idempotencyKey, sessionMode }) {
    const { run, duplicate } = this.scheduler.sendTask(target.id, prompt, {
      ...this.#dispatchOptions(caller, parent), queue, sessionMode,
      idempotencyKey: idempotencyKey === undefined ? undefined : 'mcp:' + caller.id + ':' + idempotencyKey,
    });
    return { runId: run.id, status: run.status, duplicate };
  }

  retry(caller, parent, run, queue) {
    this.target(caller, run.agent_id, 'send_task');
    const retried = this.scheduler.retryRun(run.id, queue, this.#dispatchOptions(caller, parent));
    return { runId: retried.id, status: retried.status };
  }

  #findActiveSuperior(agent, visited = new Set()) {
    if (!agent) return null;
    const seen = new Set(visited);
    seen.add(agent.id);
    const queue = [agent.auto_report_to, agent.parent_agent_id].filter(Boolean);
    while (queue.length) {
      const nextId = queue.shift();
      if (!nextId || seen.has(nextId)) continue;
      seen.add(nextId);
      const candidate = this.db.getAgent(nextId);
      if (!candidate) continue;
      if (!candidate.archived) return candidate;
      if (candidate.auto_report_to) queue.push(candidate.auto_report_to);
      if (candidate.parent_agent_id) queue.push(candidate.parent_agent_id);
    }
    return null;
  }

  #findSuperior(agent) {
    return this.#findActiveSuperior(agent);
  }

  #rememberMerged(key) {
    this.#mergedCallbacks.add(key);
    if (this.#mergedCallbacks.size > 500) {
      const oldest = this.#mergedCallbacks.values().next().value;
      this.#mergedCallbacks.delete(oldest);
    }
  }

  #notifySuperiorChainLimit(agent, triggerRun, { action, attemptedDepth, target = null, includeOutput = false, summary = null }) {
    if (!agent || !triggerRun || this.maxChainDepth <= 0) return null;
    if (triggerRun.source === 'system' || triggerRun.idempotency_key?.startsWith('chain_limit:')) return null;
    const superior = (target && !target.archived && target.id !== agent.id) ? target : this.#findSuperior(agent);
    if (!superior) return null;
    const idempotencyKey = 'chain_limit:' + triggerRun.id;
    if (this.#mergedCallbacks.has(idempotencyKey) || this.db.findRunByKey(idempotencyKey)) return null;

    const payload = {
      agent_name: agent.name, agent_id: agent.id, role: agent.role, cwd: agent.cwd, engine: agent.engine,
      run_id: triggerRun.id, status: triggerRun.status, action,
      chain_depth: triggerRun.chain_depth, attempted_depth: attemptedDepth, max_chain_depth: this.maxChainDepth,
      ...(includeOutput && {
        final_text: summarize(triggerRun.final_text, 2000),
        error_message: summarize(triggerRun.error_message),
        log_path: triggerRun.log_path,
      }),
      ...(summary ? { summary: summarize(summary.trim(), 2000) } : {}),
    };
    const notice = JSON.stringify(payload, null, 2);
    const header = superior.role === 'gm'
      ? `【自动调度链深熔断通知】下属触及平台链深上限（${this.maxChainDepth}），为防死循环已暂停自动链路。本轮已锁定链深上限不可继续自动派发；请核查下属产出与状态，若需继续长流水线或调整上限，请直接回复老板或调用 create_decision 请老板拍板复位。`
      : `【自动调度链深熔断通知】下属触及平台链深上限（${this.maxChainDepth}），自动汇报已被熔断拦截。本轮已锁定链深上限不可再自动派发下属任务；请仅验收/记录下属已完成成果并做收尾总结，等待老板或上级手动介入复位。`;

    const coalesced = this.db.mergeQueuedSystemNotice(superior.id, {
      notice, runId: triggerRun.id, chainDepth: this.maxChainDepth, keyPrefix: 'chain_limit:', header,
    });
    if (coalesced) {
      this.#rememberMerged(idempotencyKey);
      return coalesced.merged;
    }

    const { run } = this.scheduler.sendTask(superior.id, header + '\n' + notice, {
      source: 'system', queue: true, priority: 2,
      idempotencyKey, parentRunId: triggerRun.id, chainDepth: this.maxChainDepth,
    });
    return run;
  }

  #escalateFailedChainLimitAlert(failedSuperior, failedAlertRun) {
    if (!failedSuperior || !failedAlertRun || this.maxChainDepth <= 0) return null;
    const visited = new Set([failedSuperior.id]);
    let cursorId = failedAlertRun.parent_run_id;
    for (let depth = 0; cursorId && depth < 8; depth++) {
      const ancestorRun = this.db.getRun(cursorId);
      if (!ancestorRun) break;
      visited.add(ancestorRun.agent_id);
      cursorId = ancestorRun.parent_run_id;
    }
    const nextSuperior = this.#findActiveSuperior(failedSuperior, visited);
    if (!nextSuperior) return null;
    const idempotencyKey = 'chain_limit:esc:' + failedAlertRun.id;
    if (this.#mergedCallbacks.has(idempotencyKey) || this.db.findRunByKey(idempotencyKey)) return null;

    const payload = {
      escalated_from_agent_name: failedSuperior.name,
      escalated_from_agent_id: failedSuperior.id,
      escalated_from_role: failedSuperior.role,
      failed_alert_run_id: failedAlertRun.id,
      run_id: failedAlertRun.id,
      status: failedAlertRun.status,
      error_message: summarize(failedAlertRun.error_message, 1000),
      original_run_id: failedAlertRun.parent_run_id,
      original_notice: summarize(failedAlertRun.prompt, 1500),
    };
    const notice = JSON.stringify(payload, null, 2);
    const header = nextSuperior.role === 'gm'
      ? `【自动调度链深熔断升级告警】下级「${failedSuperior.name}」在处理链深熔断通知时执行失败，已自动升级给你。本轮已锁定链深上限不可自动派发；请核查故障原因与原始下属产出，必要时直接回复老板或调用 create_decision 请老板拍板复位。`
      : `【自动调度链深熔断升级告警】下级「${failedSuperior.name}」在处理链深熔断通知时执行失败，已自动升级给你。本轮已锁定链深上限不可自动派发；请核查并做好收尾记录，等待上级或老板介入。`;

    const coalesced = this.db.mergeQueuedSystemNotice(nextSuperior.id, {
      notice, runId: failedAlertRun.id, chainDepth: this.maxChainDepth, keyPrefix: 'chain_limit:', header,
    });
    if (coalesced) {
      this.#rememberMerged(idempotencyKey);
      return coalesced.merged;
    }

    const { run } = this.scheduler.sendTask(nextSuperior.id, header + '\n' + notice, {
      source: 'system', queue: true, priority: 2,
      idempotencyKey, parentRunId: failedAlertRun.id, chainDepth: this.maxChainDepth,
    });
    return run;
  }

  #dispatchOptions(caller, parent) {
    const chainDepth = parent.chain_depth + 1;
    if (chainDepth > this.maxChainDepth) {
      const message = this.depthMessage(chainDepth);
      this.onChainDepthExceeded?.(parent, message);
      this.#notifySuperiorChainLimit(caller, parent, { action: 'dispatch', attemptedDepth: chainDepth });
      throw new HubError(409, 'CHAIN_DEPTH_EXCEEDED', message);
    }
    return { source: caller.role, parentRunId: parent.id, chainDepth };
  }

  depthMessage(depth) {
    return '自动调度链深度 ' + depth + ' 超过上限 ' + this.maxChainDepth + '，请人工介入。';
  }

  reject(runId, reason, { byAgent } = {}) {
    const reviewer = byAgent ? '上级「' + byAgent.name + '」' : '人工';
    reason ??= reviewer + '驳回';
    return this.scheduler.rejectRun(runId, reason, run => {
      const parent = run.parent_run_id && this.db.getRun(run.parent_run_id);
      const sender = parent && this.db.getAgent(parent.agent_id);
      const chainDepth = run.chain_depth + 1;
      if (!sender || sender.archived || chainDepth > this.maxChainDepth) return;
      const target = this.db.getAgent(run.agent_id);
      return {
        agentId: sender.id,
        prompt: '派发给 ' + target.name + ' 的任务被' + reviewer + '驳回（原因：' + reason + '），请调整方案或等待指示。',
        options: { source: 'callback', queue: true, idempotencyKey: 'reject:' + run.id, parentRunId: run.id, chainDepth },
      };
    });
  }

  reportToSuperior(caller, parentRun, { summary, urgent = false }) {
    if (typeof summary !== 'string' || !summary.trim()) {
      throw new HubError(400, 'INVALID_INPUT', '请填写汇报内容 summary');
    }
    const targetId = caller.auto_report_to || caller.parent_agent_id;
    if (!targetId || targetId === caller.id) {
      throw new HubError(400, 'NO_SUPERIOR', '当前角色没有配置上级汇报对象');
    }
    const target = this.db.getAgent(targetId);
    if (!target || target.archived) {
      throw new HubError(409, 'SUPERIOR_UNAVAILABLE', '上级汇报对象不存在或已归档');
    }
    const chainDepth = parentRun.chain_depth + 1;
    if (chainDepth > this.maxChainDepth) {
      const message = this.depthMessage(chainDepth);
      this.onChainDepthExceeded?.(parentRun, message);
      this.#notifySuperiorChainLimit(caller, parentRun, {
        action: 'proactive_report', attemptedDepth: chainDepth, target, summary,
      });
      throw new HubError(409, 'CHAIN_DEPTH_EXCEEDED', message);
    }

    const reportId = `${parentRun.id}:proactive:${++this.#proactiveSeq}`;
    const report = JSON.stringify({
      agent_name: caller.name, agent_id: caller.id, cwd: caller.cwd, engine: caller.engine,
      run_id: parentRun.id, report_id: reportId, status: 'in_progress', proactive: true, urgent: Boolean(urgent),
      summary: summarize(summary.trim(), 3000),
    }, null, 2);

    this.#proactiveReportedSeq.set(parentRun.id, this.db.nextEventSeq(parentRun.id) - 1);
    if (this.#proactiveReportedSeq.size > 500) {
      const oldest = this.#proactiveReportedSeq.keys().next().value;
      this.#proactiveReportedSeq.delete(oldest);
    }

    if (!urgent) {
      const coalesced = this.db.mergeQueuedCallback(target.id, { report, runId: reportId, chainDepth });
      if (coalesced) {
        return {
          ok: true, targetAgentId: target.id, targetAgentName: target.name,
          runId: coalesced.merged.id, status: coalesced.merged.status, merged: true, urgent: false,
        };
      }
    }

    const header = urgent
      ? '收到下属的主动紧急汇报，请优先查阅或拍板。'
      : '收到下属的主动阶段汇报，请查阅或决定后续安排。';
    const { run } = this.scheduler.sendTask(target.id, header + '\n' + report, {
      source: 'callback', queue: true, priority: urgent ? 3 : 0,
      idempotencyKey: (urgent ? 'urgent:' : 'callback:') + reportId,
      parentRunId: parentRun.id, chainDepth,
    });
    return {
      ok: true, targetAgentId: target.id, targetAgentName: target.name,
      runId: run.id, status: run.status, merged: false, urgent: Boolean(urgent),
    };
  }

  #acknowledgeHandledFailures(run) {
    const runIds = new Set();
    if (run.parent_run_id) runIds.add(run.parent_run_id);
    if (typeof run.prompt === 'string') {
      for (const match of run.prompt.matchAll(/"run_id":\s*"([^"]+)"/g)) runIds.add(match[1]);
    }
    for (const subRunId of runIds) {
      const subRun = this.db.getRun(subRunId);
      if (!subRun || subRun.status !== 'failed') continue;
      const subAgent = this.db.getAgent(subRun.agent_id);
      if (!subAgent || subAgent.status !== 'error') continue;
      if (subAgent.auto_report_to !== run.agent_id && subAgent.parent_agent_id !== run.agent_id) continue;
      if (this.scheduler.activeRuns.has(subAgent.id)) continue;
      const latest = this.db.recentRuns(subAgent.id, 1)[0];
      if (latest && latest.id !== subRun.id) continue;
      this.db.updateAgent(subAgent.id, { status: 'idle' });
      this.scheduler.publishEvent?.({
        id: 0, run_id: null, agent_id: subAgent.id, seq: 0,
        type: 'agent_updated', payload: { status: 'idle', reason: 'error_acknowledged' },
        created_at: new Date().toISOString(),
      });
    }
  }

  report(run) {
    if (run.source === 'approval' || run.source === 'handoff' || run.source === 'compact') return;
    if (run.source === 'system') {
      if (run.status === 'failed' && run.idempotency_key?.startsWith('chain_limit:')) {
        const failedAgent = this.db.getAgent(run.agent_id);
        if (failedAgent) this.#escalateFailedChainLimitAlert(failedAgent, run);
      }
      return;
    }
    if (run.source === 'callback' && run.status === 'completed') this.#acknowledgeHandledFailures(run);
    const agent = this.db.getAgent(run.agent_id);
    if (!agent) return;
    let target = null;
    if (agent.auto_report_to && agent.auto_report_to !== agent.id) {
      const configured = this.db.getAgent(agent.auto_report_to);
      if (configured && !configured.archived) target = configured;
    }
    if (!target && run.status === 'failed') {
      target = this.#findActiveSuperior(agent);
    }
    if (!target) return;

    const reportedAtSeq = this.#proactiveReportedSeq.get(run.id);
    this.#proactiveReportedSeq.delete(run.id);

    // A superior that just completed a turn while its reporting subordinates still have
    // active/queued/pending work will wake again when they finish; avoid bubbling intermediate noise.
    if (run.status === 'completed' && this.db.hasActiveReportingSubordinates(agent.id)) return;

    // If this turn already sent a proactive report and did no further tool work before ending,
    // skip the redundant end-of-turn automatic callback.
    if (run.status === 'completed' && reportedAtSeq !== undefined) {
      if (!this.db.hasEventAfterSeq(run.id, reportedAtSeq, 'tool_call')) return;
    }

    const idempotencyKey = 'callback:' + run.id;
    if (this.#mergedCallbacks.has(idempotencyKey) || this.db.findRunByKey(idempotencyKey)) return;
    const chainDepth = run.chain_depth + 1;
    if (chainDepth > this.maxChainDepth) {
      const message = this.depthMessage(chainDepth);
      this.scheduler.warnRun(run, 'CHAIN_DEPTH_EXCEEDED', message);
      this.onChainDepthExceeded?.(run, message);
      this.#notifySuperiorChainLimit(agent, run, {
        action: 'auto_report', attemptedDepth: chainDepth, target, includeOutput: true,
      });
      return;
    }
    const report = JSON.stringify({
      agent_name: agent.name, agent_id: agent.id, cwd: agent.cwd, engine: agent.engine,
      run_id: run.id, status: run.status, final_text: summarize(run.final_text, 3000),
      error_message: summarize(run.error_message), log_path: run.log_path,
    }, null, 2);

    const coalesced = this.db.mergeQueuedCallback(target.id, { report, runId: run.id, chainDepth });
    if (coalesced) {
      this.#rememberMerged(idempotencyKey);
      return;
    }

    this.scheduler.sendTask(target.id, '收到下属轮次的自动汇报，请验收或决定后续安排。\n' + report, {
      source: 'callback', queue: true, idempotencyKey, parentRunId: run.id, chainDepth,
    });
  }
}
