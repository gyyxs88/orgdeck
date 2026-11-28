# Phase 11 Shard 1 — 数据库优先级与审批路由字段、企微通知扩展、MCP 审批工具声明

**严格文件边界（你只能修改以下文件，绝不碰其他文件）**：
- `src/db.mjs`
- `src/notifier.mjs`
- `src/mcp-server.mjs`
- 新建测试：`tests/phase11-storage-mcp.test.mjs`

**严禁修改 `src/public/*`、本机全局 CLI 配置，不要新增第三方依赖。**

---

## 精确接口契约（供 Shard 2 与前端直接对接，请逐字对齐字段名）

### 1. `src/db.mjs`
- 在 `runs` 表建表 SQL 与构造函数 `#addColumns('runs', ...)` 中新增 3 个列（确保旧库自动迁移无损）：
  - `priority INTEGER NOT NULL DEFAULT 0`
  - `approval_assignee_id TEXT`
  - `escalation_trail_json TEXT`
- 将 `'priority'`, `'approval_assignee_id'`, `'escalation_trail_json'` 加入 `runFields` 允许更新列表。
- `createRun` 参数扩展支持 `priority = 0, approval_assignee_id = null, escalation_trail_json = null` 并写入 `runs` 表。
- **审批高优先级插队**：`nextQueued(agentId)` SQL 改为：
  ```sql
  SELECT * FROM runs WHERE agent_id = ? AND status = 'queued' ORDER BY priority DESC, created_at, rowid LIMIT 1
  ```
- **`listAgents(includeArchived = false)`**：
  - `pending_approvals` 改为**仅统计待人工审批的记录**：
    ```sql
    (SELECT count(*) FROM runs WHERE agent_id = agents.id AND status = 'pending_approval' AND approval_assignee_id IS NULL) AS pending_approvals
    ```
  - 新增 `internal_approvals` 字段（统计属于该角色、当前正由上级 Agent 内部审理的 `pending_approval` 数量）：
    ```sql
    (SELECT count(*) FROM runs WHERE agent_id = agents.id AND status = 'pending_approval' AND approval_assignee_id IS NOT NULL) AS internal_approvals
    ```
- **`listApprovals()`**：
  - 增加 `LEFT JOIN agents AS assignee ON assignee.id = run.approval_assignee_id`，在 `SELECT` 中附加：
    `assignee.name AS assignee_name, assignee.role AS assignee_role`
  - 仍返回所有 `status = 'pending_approval'` 的记录（前端与 MCP 按 `approval_assignee_id` 区分人工 vs 内部审理）。
- **`deleteAgent(id)`**：
  - 在原有事务内追加一句清理，防止审批人被删后审批单悬空：
    ```sql
    UPDATE runs SET approval_assignee_id = NULL WHERE approval_assignee_id = ?
    ```
- 新增便捷查询 `listQueuedApprovalReviews(agentId)` 或无需专用方法（`nextQueued` + 现有方法已足够；如新增取消指定 `queued` 轮次的方法，提供一个小巧的 `cancelQueuedRun(id, reason = 'resolved')` 供 Shard 2 在人工越级直批后取消尚未启动的排队审批任务即可）：
  - `cancelQueuedRun(id, reason = 'resolved')`：在事务中仅当 `status = 'queued'` 时将其更新为 `status = 'stopped', finished_at = now()`，写入一条 `status` 事件并返回 `{ run, event }`；若已不是 `queued` 则返回 `null`。

### 2. `src/notifier.mjs`
- 在 `createWecomNotifier` 返回的通知函数 `(agent, run, warning, interaction)` 中：
  - 若 `interaction` 存在且 `interaction.assignee_type === 'agent'`（内部上级审理中，尚未升级给人工），直接 `return` 不发企微！
  - 若 `run.status === 'pending_approval'` 且 `!warning` 且 `!interaction` 且 `run.approval_assignee_id` 非空（派发审批正由上级审理中），直接 `return` 不发企微！
  - 若 `run.source === 'approval'` 且 `!warning` 且 `!interaction`（上级内部审理任务的完成/失败终态），直接 `return` 不发企微（避免内部审批静默完成时刷屏打扰老板）！
  - 若有升级链意见（`interaction?.escalation_trail?.length` 或 `run.escalation_trail_json` 解析后非空数组），在企微 Markdown 内容末尾追加一行简明升级摘要，例如：
    `\n> 审批意见：${trail.map(t => `${t.from_name || t.from_role}：${excerpt(t.note, 80)}`).join(' → ')}`
  - 其余原有行为（HTTPS + `qyapi.weixin.qq.com` 校验、链深熔断、普通完成/失败、人工审批等）完全保持兼容。

### 3. `src/mcp-server.mjs`
- 新增 3 个审批管理工具（加到 `tools` 数组中）：
  1. `list_pending_approvals`:
     - description: `'列出当前分配给你审理的待审批事项（包含下属运行中权限/提问交互与高危派发审批）。'`
     - properties: `{ includeSubordinateReviews: boolean }`
  2. `decide_approval`:
     - description: `'直接拍板处理分配给你的审批请求（同意/拒绝/回答下属问题）。对于常规安全命令或文件操作，建议优先选 acceptForSession 减少重复打扰。'`
     - properties:
       - `targetType`: `{ enum: ['interaction', 'dispatch'] }`
       - `id`: `string`（`interaction` 为交互 ID，`dispatch` 为待审批的 `runId`）
       - `decision`: `{ enum: ['approve', 'reject'] }`（`dispatch` 必填）
       - `reason`: `string`（`dispatch` 可选备注）
       - `response`: `{ type: 'object' }`（`interaction` 必填，结构与运行时交互回复一致，如 `{ decision: 'accept' }` / `{ decision: 'acceptForSession' }` / `{ decision: 'decline' }` / `{ optionId: '...' }` / `{ answers: { qid: { answers: ['...'] } } }` / `{ action: 'accept', content: ... }`）
     - required: `['targetType', 'id']`
  3. `escalate_approval`:
     - description: `'当你无法自行决断（涉及高风险操作、生产改动、外部费用或需要更高层拍板）时，附上你的分析与建议，将审批请求升级给直属上级（项目主管升级给总经理，总经理升级给人工老板）。'`
     - properties:
       - `targetType`: `{ enum: ['interaction', 'dispatch'] }`
       - `id`: `string`
       - `note`: `string`（升级理由与建议方案）
     - required: `['targetType', 'id', 'note']`
- 更新 `instructions` 常量，简明追加一句审批指引：
  `'收到逐级审批任务时，能自行决断的直接调用 decide_approval 放行或驳回；涉及高风险或拿不准的，附清晰建议调用 escalate_approval 升级给上级，处理完立即结束本轮。'`

---

## 单元测试要求 (`tests/phase11-storage-mcp.test.mjs`)
覆盖并全部通过：
1. `runs` 表旧库自动迁移新列（`priority`, `approval_assignee_id`, `escalation_trail_json`），以及 `nextQueued` 按 `priority DESC` 优先出队（审批任务插队到普通排队任务之前）。
2. `listAgents()` 区分 `pending_approvals`（仅人工）与 `internal_approvals`（上级审理中）；`listApprovals()` 带出 `assignee_name` / `assignee_role`；`deleteAgent()` 清理 `approval_assignee_id` 回退为 `NULL`；`cancelQueuedRun()` 仅取消排队中任务。
3. `notifier.mjs`：跳过 `assignee_type === 'agent'` 的交互、跳过 `approval_assignee_id` 非空的派发审批、跳过 `source === 'approval'` 的完成通知；升级给人工后正常发送并附带 `escalation_trail` 意见摘要。
4. `mcp-server.mjs`：`tools/list` 暴露 `list_pending_approvals`、`decide_approval`、`escalate_approval` 且参数 schema 正确。

完成后运行：
`node --test tests/db.test.mjs tests/notifier.test.mjs tests/mcp.test.mjs tests/phase10-core-audit.test.mjs tests/phase11-storage-mcp.test.mjs`
确认 100% 通过后简洁汇报。
