# Phase 11 Shard 2 — 逐级审批路由引擎、调度集成、MCP 端点与配置项

**前置条件**：Shard 1（`src/db.mjs`、`src/notifier.mjs`、`src/mcp-server.mjs`）已落地。
**严格文件边界（你只能修改以下文件，绝不碰其他文件）**：
- 新建：`src/approval-router.mjs`
- `src/scheduler.mjs`
- `src/coordinator.mjs`
- `src/server.mjs`
- 新建测试：`tests/phase11-hierarchical-approval.test.mjs`
- 同步默认配置断言：`tests/phase9-settings.test.mjs`（仅更新默认设置包含 `approval_escalation_minutes: 0`）

**用户明确约束**：
- **保持「上级可全权配置下级」**（不限制 `require_approval` 与下级 `permission_mode`）。
- **严禁修改 `src/public/*`、本机全局 CLI 配置，不要新增第三方依赖。**

---

## 核心业务规则与设计要求

### 1. 审批路由规则（`src/approval-router.mjs`）
构建清晰的 `ApprovalRouter` 类，统一管理**两类审批**的逐级流转：
- **A 类：运行中交互（`interaction`）**
  - 触发者是 `agent`（员工 / 主管 / 总经理）。
  - **特例直达人工**：若 `kind === 'mcp_elicitation'` 且 `typeof params?.url === 'string' && params.url.trim()`（需要人工在浏览器中打开 OAuth 链接），直接路由给人工（`assignee_type: 'human'`, `assignee_agent_id: null`）。
  - 否则沿 `agent.parent_agent_id` 向上找第一个未归档（`!archived`）且角色为 `manager` 或 `gm` 的直属上级（防环 `visited` Set）：
    - 找到 → `assignee_type = 'agent'`, `assignee_agent_id = boss.id`, `assignee_name = boss.name`, `assignee_role = boss.role`；
    - 找不到（如总经理或孤立节点）→ `assignee_type = 'human'`, `assignee_agent_id = null`。
  - 交互对象的 `info` 扩展字段（同步给 `/api/interactions` 与 SSE）：
    ```js
    assignee_type: 'agent' | 'human',
    assignee_agent_id: string | null,
    assignee_name: string | null,
    assignee_role: string | null,
    escalation_trail: Array<{ from_agent_id, from_name, from_role, note, at, auto }>,
    ```
- **B 类：派发前审批（`dispatch`，即 `pending_approval` 轮次）**
  - 触发者是派发人 `sender`（通过 `run.parent_run_id` 查出 `parentRun.agent_id`）。
  - **禁止自批**：从 `sender?.parent_agent_id` 开始向上找第一个未归档的 `manager` 或 `gm`（不能等于 `sender.id`，也不能等于 `run.agent_id`）：
    - 主管派发高危任务 → 找主管的直属上级（总经理）；
    - 总经理派发高危任务（或找不到有效上级）→ 直接 `approval_assignee_id = null`（人工审批）。
  - 持久化 `approval_assignee_id` 与 `escalation_trail_json` 到 `runs` 表。

### 2. 派发高优先级审批任务给上级 Agent
- 当审批路由给某个 `reviewerAgent` 时：
  - 拼装简明清晰的中文审理提示词（含：请求类型、发起角色/引擎/目录、请求详情/命令/问题/参数、历史升级意见链 `escalation_trail`、明确指示调用 `decide_approval` 或 `escalate_approval` 及对应 `targetType` / `id` / 可用参数说明）。
  - 通过 `scheduler.sendTask(reviewerAgent.id, prompt, { source: 'approval', queue: true, priority: 10, idempotencyKey: ... })` 派发高优先级审批任务（插队到该上级队列最前面！）。
  - 记录该审理轮次 ID（`reviewRunId`）与目标审批项的映射关系。

### 3. 三重防卡死兜底（必须全部落地并单测验证）
1. **上级审理异常 / 忘调工具 → 零等待自动升级**：
   - 监听 `scheduler.onRunFinished(run)`（`includeStopAll: false`）：
   - 当某条 `run.source === 'approval'` 结束（`completed` / `failed` / `stopped`）时，检查它对应的审批项是否仍然待处理且仍分配给 `run.agent_id`：
     - 若是 → **立即自动升级一级**（主管 → 总经理 → 人工），在 `escalation_trail` 中追加 `auto: true` 与简明原因（如报错信息或「未调用审批工具给出结论，系统自动升级」）。
2. **可选超时自动升级（`approval_escalation_minutes`，默认 `0` = 关闭）**：
   - 新增平台设置项 `approval_escalation_minutes`（整数 `0..120`，默认 `0`），通过 `PATCH /api/settings` 热生效并调用 `approvalRouter.setEscalationTimeoutMs(mins * 60 * 1000)`。
   - 当 `timeoutMs > 0` 且审批分配给上级 Agent 时启动定时器（`unref()` 避免阻止进程退出）；到期若仍未处理则自动升级一级（`auto: true`，`note: '等待上级审理超时，系统自动升级'`）。
   - 热修改该配置时，对所有当前正在由 Agent 审理的挂起项动态重算或清除定时器；`close()` 时清除所有定时器。
3. **人工随时越级直批**：
   - 人类通过 REST 接口（`POST /api/interactions/:id/respond`、`POST /api/runs/:id/approve`、`POST /api/runs/:id/reject`）随时可以直接处理任意待审批项（不论当前 `assignee_type` 是 `human` 还是 `agent`）。
   - 一旦人工越级处理，自动清理该项的超时定时器，并尝试调用 `db.cancelQueuedRun(reviewRunId)` 取消尚未启动的排队审批任务（省一轮无用 LLM 调用；如已取消则广播其 `status` 事件）。

### 4. 升级动作与 SSE 事件（`approval_escalated`）
- `escalate(targetType, id, { fromAgent, note, auto = false })`：
  - 将 `{ from_agent_id, from_name, from_role, note, at: new Date().toISOString(), auto }` 追加到 `escalation_trail`；
  - 找 `fromAgent.parent_agent_id` 沿汇报链向上的下一个未归档上级（跳过已走过的节点）：
    - 有下一级 Agent（例如总经理）→ 更新 assignee 为该 Agent，派发 `priority: 10` 审理任务，重设定时器；
    - 无下一级 Agent → 更新 assignee 为人工（`assignee_type: 'human'`, `assignee_agent_id: null`），清定时器。
  - 通过 `scheduler.publishEvent(...)`（或 `scheduler` 暴露的方法）广播实时 SSE 事件：
    - `type: 'approval_escalated'`
    - `payload`:
      ```js
      {
        targetType, // 'interaction' | 'dispatch'
        id,
        runId,
        agentId,
        agentName,
        kind, // interaction.kind or 'dispatch'
        fromAgentId,
        fromAgentName,
        toHuman: boolean,
        toAgentId: string | null,
        toAgentName: string | null,
        note,
        auto,
        escalation_trail,
      }
      ```
  - 当 `toHuman === true` 时，`server.mjs` 的通知订阅器触发企微通知（带上最新的 `escalation_trail`）！
  - 注意：`approval_required` / `interaction_required` 的 SSE 事件负载中也包含 `assignee_type`、`assignee_agent_id`、`assignee_name`、`assignee_role`、`escalation_trail`，方便前端与企微通知精准判断是否需打扰人工！

### 5. `src/scheduler.mjs`、`src/coordinator.mjs`、`src/server.mjs` 集成细节
- **`src/scheduler.mjs`**：
  - `sendTask` / `#acceptTask` 支持 `priority = 0` 参数，并在创建 `pending_approval` 轮次时允许通过可选回调（如 `resolveApprovalAssignee`）写入初始 `approval_assignee_id` 和 `escalation_trail_json`，同时在 `approval_required` 事件中附带 `assignee_type` / `assignee_agent_id` / `assignee_name` / `assignee_role`。
  - `#registerInteraction` 允许通过可选回调（如 `resolveInteractionAssignee`）为 `info` 注入初始 `assignee_type` / `assignee_agent_id` / `assignee_name` / `assignee_role` / `escalation_trail: []`。
  - 提供清晰的小方法供 `ApprovalRouter` 调用：
    - `getPendingInteraction(id)`（返回 `{ info, active }` 或 `entry`）
    - `updateInteractionRouting(id, patch)`（更新 `entry.info` 的 assignee 与 `escalation_trail`）
    - `publishEvent(event)`（向 `#stream` 广播实时事件）
    - `onInteractionRegistered(handler)` / `onInteractionResolved(handler)` 或直接传入 hook 回调，保持简洁。
  - `listPendingInteractions(agentId = null, { assigneeAgentId, onlyHuman } = {})` 保持原有签名 100% 向后兼容！
- **`src/coordinator.mjs`**：
  - `report(run)` 第一行追加：`if (run.source === 'approval') return;` —— 审批审理轮次完成后绝不触发 `auto_report_to` 自动汇报，彻底杜绝汇报-审批死循环！
  - `reject(runId, reason, { byAgent } = {})`：文案兼容人工或上级驳回（默认仍为 `'人工驳回'`，不破坏现有测试）。
- **`src/server.mjs`**：
  - 平台默认设置新增 `approval_escalation_minutes: 0`，`settingsPatch` 支持 `approval_escalation_minutes`（整数 `0..120`），热更新时调用 `approvalRouter.setEscalationTimeoutMs(...)`。
  - 接入 `ApprovalRouter`，并在 `close()` 中调用 `approvalRouter.close()`。
  - 通知订阅器监听 `approval_required`、`interaction_required` 和 `approval_escalated`（当 `toHuman === true` 时触发企微通知）；`onRunFinished` 保持现有逻辑（由 `notifier.mjs` 过滤 `source === 'approval'`）。
  - `GET /api/agents` 返回的 `pending_interactions` 改为**仅统计待人工处理的交互数**（`assignee_type !== 'agent'`），并新增 `internal_interactions`（由上级 Agent 审理中的交互数），确保顶栏红点与节点红点只提醒人类老板！
  - 在 `callMcp` 中实现 3 个新工具：
    - `list_pending_approvals`
    - `decide_approval`（严格校验权限：仅分配给 caller 的项，或 GM 可越级处理分配给下属主管的项；禁止审批自己发起的项！）
    - `escalate_approval`（仅分配给 caller 的项，要求非空字符串 `note`，调用 `approvalRouter.escalate(...)`）
  - 重启恢复：服务启动初始化 `ApprovalRouter` 时，若 DB 里已有重启前遗留的 `pending_approval` 且 `approval_assignee_id` 非空，自动为其重新派发审理（或若原审理人已归档则自动升级）。

---

## 单元测试要求 (`tests/phase11-hierarchical-approval.test.mjs`)
必须覆盖以下全部核心链路并 100% 通过：
1. **员工 → 主管直接拍板**：员工触发 `command_approval` → 自动路由给项目主管（`assignee_type: 'agent'`）、不发企微、`pending_interactions`（人工数）为 0、`internal_interactions` 为 1 → 主管收到 `source: 'approval', priority: 10` 任务 → 主管调 MCP `decide_approval` 选择 `acceptForSession` → 员工立即恢复完成，全程零人工打扰！
2. **员工 → 主管升级 → 总经理升级 → 人工老板**：员工触发 `user_input` → 主管调 `escalate_approval` 附主管意见 → 自动路由给总经理（仍不发企微）→ 总经理调 `escalate_approval` 附总经理建议 → 升级到人工（`assignee_type: 'human'`），此时触发企微通知且内容包含完整两级审批意见链，人工回复后员工完成！
3. **派发前审批不自批**：主管向开启 `require_approval` 的员工派发任务 → 跳过主管自己，直接路由给总经理 → 总经理可 `decide_approval(approve/reject)` 或 `escalate_approval` 给人工；总经理派发高危任务 → 直接给人工。
4. **防卡死兜底（3 种）**：
   - 上级审理轮次直接报错失败 → 立刻自动升级下一级；
   - 上级审理轮次正常结束但忘了调审批工具 → 立刻自动升级下一级；
   - 配置 `approval_escalation_minutes`（测试可用小毫秒数注入）超时 → 自动升级下一级；
   - 上级已归档 → 跳过归档节点直接找再上一级或人工。
5. **高优先级插队**：主管队列中已有普通排队任务时，新来的审批任务（`priority: 10`）排在前面优先执行；且审批轮次结束后不触发 `auto_report_to` 汇报循环。
6. **人工越级直批 & OAuth URL 特例**：
   - 主管还在排队未审时，人工直接调用 REST `respond` / `approve` 越级放行，同时自动取消尚未启动的排队审理任务；
   - `mcp_elicitation` 带 `url` 时直接路由给人工（不经过 Agent）。
7. **权限边界校验**：
   - 主管不能通过 `decide_approval` 越权批分配给总经理或其他主管的审批；
   - 保持「上级可全权配置下级」不受影响。

完成后运行 `npm test` 确认全量测试 100% 通过并简洁汇报！
