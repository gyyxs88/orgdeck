# Agent Hub Phase 6 任务清单（上级 MCP 全权管理下级）

目标：补齐上级（总经理 / 项目主管）通过 MCP 管理下级 Agent 的 6 项缺失能力，并修复项目主管越权修改下属 `parent_agent_id` 的边界问题。
**约束**：
- **保持 `require_approval` 现状不变**（允许上级按原样设置 `true`/`false`，不要限制解锁）。
- 零第三方依赖（纯 Node.js 22 ESM），保持代码简洁、命名清晰。
- 不修改任何前端文件（`src/public/*`），不修改本机 CLI 全局配置。

---

## 1. `update_agent` 支持切换 `engine` + 修复主管改 `parent_agent_id` 边界

### 1.1 `src/mcp-server.mjs` & `src/server.mjs`
- 将 `engine` 加入 `mcpUpdateFields`（`src/server.mjs`）和 `update_agent` 工具的 `inputSchema.properties`（`engine: { enum: engines }`）。
- 已有 `updateAgent()` 逻辑会在 `engine` 变化时自动重置 `session_id = null`、运行中报 `409 BUSY`、并按新引擎校验 `cwd` 和 `extra_config_json`（如切到 `opencode-ssh` 时必须有有效 `sshHost` 和 POSIX `cwd`）。确保这部分在 MCP `update_agent` 下完整生效。
- 人事归属权限边界：在 `coordinator.mjs` 新增 `checkParentTarget(caller, parentId)`（或复用在 `callMcp` `update_agent` 分支）：
  - 若 `caller.role === 'manager'` 且 `fields.parent_agent_id !== undefined` 且 `fields.parent_agent_id !== caller.id`，抛出 `403 FORBIDDEN`（只有总经理可跨主管调动员工归属）。
  - 总经理可自由调整非 GM 下级的 `parent_agent_id`（继续走 `validateParent` 层级校验）。

---

## 2. 总经理 `create_agent` 支持直接指定 `parent_agent_id`

- `src/mcp-server.mjs`：在 `create_agent` 工具的 `inputSchema.properties` 中加入 `parent_agent_id: nullableString`。
- `src/coordinator.mjs` 的 `create(caller, fields)`：
  - 若 `caller.role === 'gm'`：
    - 可建 `manager` 或 `worker`（仍不可建 `gm`）。
    - 若未传 `fields.parent_agent_id`（`undefined`），默认 `fields.parent_agent_id = caller.id`。
    - 若传了 `fields.parent_agent_id`（如建 `worker` 时传某 `manager` 的 ID，或显式传 `null`），保留传入值并在创建前做 `validateParent(fields.role, fields.parent_agent_id)` 层级校验（建议将 `validateParent` 抽到 `coordinator` 或由 `server.mjs` 在调用 `coordinator.create` 前校验）。
    - 若未传 `fields.auto_report_to`（`undefined`），默认 `fields.auto_report_to = fields.parent_agent_id ?? caller.id`（GM 建在某主管下的员工默认向该主管汇报）。
  - 若 `caller.role === 'manager'`：
    - 保持只可建 `worker`，且若传了 `parent_agent_id` 必须等于 `caller.id`（否则 `403 FORBIDDEN`）。

---

## 3. 新增 `delete_agent`（删除下级）

- `src/mcp-server.mjs`：新增工具 `delete_agent({ agentId })`。
- `src/coordinator.mjs`：`target(caller, id, 'delete_agent')` 规则与 `update_agent` 一致（GM 可删非 GM 角色、不能删自己或其他 GM；Manager 只能删自己的直属员工）。
- `src/server.mjs`：
  - 运行中角色禁止删除（`409 BUSY`，与 REST `DELETE /api/agents/:id` 一致）。
  - 删除成功返回 `{ deleted: true, agentId: target.id }`。

---

## 4. 新增只读查询工具 `list_engine_options` 与 `list_ssh_hosts`

- `src/mcp-server.mjs`：
  - `list_engine_options({ refresh?: boolean })`：查询当前 5 个 CLI 引擎可用的模型列表、思考强度与速度档位。
  - `list_ssh_hosts({})`：查询本机 `~/.ssh/config` 中可用的 SSH 主机别名（用于配置 `opencode-ssh` 下属）。
- `src/server.mjs`（`callMcp`）：
  - `list_engine_options`：校验 `refresh`（若提供须为 boolean），返回 `await engineOptions(args.refresh === true)`。
  - `list_ssh_hosts`：返回 `{ hosts: await listSshHosts(sshHome) }`。

---

## 5. 新增定时任务管理 MCP 工具（5 个）

在 `src/mcp-server.mjs` 与 `src/server.mjs` / `src/coordinator.mjs` 中新增：
1. `list_schedules({ agentId?: string })`
2. `create_schedule({ agentId, name, cron_expr, prompt, enabled? })`
3. `update_schedule({ scheduleId, agentId?, name?, cron_expr?, prompt?, enabled? })`
4. `delete_schedule({ scheduleId })`
5. `run_schedule({ scheduleId })`

权限规则（在 `coordinator.mjs` 中集中校验）：
- `scheduleTarget(caller, agentId)`：
  - 角色不存在抛出 `404 NOT_FOUND`。
  - GM 可管理**自己及所有非其他 GM 的角色**（即 `target.id === caller.id || target.role !== 'gm'`，或者 GM 可管全部角色；推荐 `caller.role === 'gm' ? (target.id === caller.id || target.role !== 'gm') : (target.id === caller.id || subordinate(caller, target))`）。
  - Manager 仅可管理**自己和自己的直属员工**。
- `list_schedules`：
  - 若传 `agentId`，先校验 `scheduleTarget(caller, agentId)` 后返回该角色的定时任务；
  - 未传 `agentId` 时，返回所有 `db.listSchedules()` 中 caller 有权管理的条目。
- `create_schedule` / `update_schedule` / `delete_schedule` / `run_schedule`：
  - 统一复用 `scheduleFields(...)` 校验 Cron 表达式与字段（注意 MCP 侧参数名用 `agentId` 映射到内部 `agent_id`，与其他 MCP 工具保持命名一致；同时可清晰标注在 `inputSchema` 中）。
  - `update_schedule` / `delete_schedule` / `run_schedule` 找不到 schedule 时抛出 `404 NOT_FOUND`，无权操作原目标或新目标角色时抛出 `403 FORBIDDEN`。
  - `delete_schedule` 返回 `{ deleted: true, scheduleId }`；`run_schedule` 返回 `cron.triggerNow(scheduleId)`。

---

## 6. 新增单轮详情 `read_run` 与重试 `retry_run`

- `src/mcp-server.mjs`：
  - `read_run({ runId, includeEvents?: boolean })`：读取指定轮次的完整信息（不截断 `prompt` / `final_text`）及可选事件明细。
  - `retry_run({ runId, queue?: boolean })`：重新运行失败、已停止或已驳回的历史轮次。
- `src/server.mjs` / `src/scheduler.mjs` / `src/coordinator.mjs`：
  - `read_run`：查 `run = db.getRun(runId)`（不存在 `404 NOT_FOUND`），用 `coordinator.target(caller, run.agent_id, 'read_agent')` 校验读取权（GM 可读非自己；如果想也允许读自己则 `run.agent_id === caller.id || target`），返回 `{ run, ...(includeEvents ? { events: parsedEvents } : {}) }`。
  - `retry_run`：查 `run = db.getRun(runId)`（不存在 `404 NOT_FOUND`），用 `coordinator.target(caller, run.agent_id, 'send_task')` 校验派发权，通过 `coordinator` / `scheduler.retryRun` 发起重试：
    - `scheduler.retryRun(runId, queue, options)` 支持透传 `{ source, parentRunId, chainDepth }`（REST 默认 `source: 'user'`；MCP 传 `source: caller.role, parentRunId: callerRun.id, chainDepth: callerRun.chain_depth + 1` 并遵守 `maxChainDepth` 熔断上限）。
    - 返回 `{ runId: retried.id, status: retried.status }`。

---

## 7. 单元测试（`tests/phase6-mcp.test.mjs`）

新建 `tests/phase6-mcp.test.mjs` 全面验证：
1. `tools/list` 暴露全部新工具与 schema 字段（含 `update_agent.engine`、`create_agent.parent_agent_id` 等）。
2. GM 通过 MCP `update_agent` 成功切换下级 `engine`（并重置 `session_id`，且对 `opencode-ssh` 做完整配置校验）；`require_approval` 仍可由上级双向切换 `true`/`false`。
3. GM `create_agent` 一步指定 `parent_agent_id: managerId` 且默认 `auto_report_to` 指向该主管；Manager 不能把员工改挂到别人名下（`403`）。
4. `delete_agent`：GM/Manager 权限边界 + 运行中角色拒绝删除（`409`）。
5. `list_engine_options` 与 `list_ssh_hosts` 通过 MCP 正常返回结构化结果。
6. 定时任务 5 个 MCP 工具完整 CRUD + `run_schedule` + GM/Manager 权限隔离。
7. `read_run`（完整未截断 `final_text` + `includeEvents`）与 `retry_run`（含链深熔断校验与权限边界）。

完成后运行 `npm test` 确保全部测试通过，并确认 `src/public/*` 零改动。
