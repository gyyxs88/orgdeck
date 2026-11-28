# Audit Fix Shard C — Scheduler、Server 生命周期与协调器

**严格文件边界（你只能修改以下文件，绝不碰其他文件，避免与并行 Agent 冲突）**：
- `src/scheduler.mjs`
- `src/server.mjs`
- `src/coordinator.mjs`
- 新建测试：`tests/phase10-runtime-audit.test.mjs`
- 如因 delta 事件改动必须同步微调断言，仅允许微调 `tests/phase7-codex-interactive.test.mjs` / `tests/phase8-agy-acp.test.mjs`（尽量保持向后兼容、非必要不动）

**用户明确约束（必须遵守）**：
- **保持「上级可全权配置下级」**：**严禁**改动 `require_approval` 在 MCP 中的可修改性，也**严禁**限制项目主管给下级设置 `permission_mode`（如 `full`）。
- **严禁修改 `src/public/*`、本机全局 CLI 配置，不要新增第三方依赖。**

---

## 修复项清单

1. **修复流式 `text` 事件 $O(N^2)$ 写入 SQLite 膨胀（`src/scheduler.mjs`）**：
   - 在交互式 `#execute` 的 `onEvent` 中，**不再**把每次 `payload.delta === true` 的 `text` 增量展开成完整全文快照写入 SQLite！直接原样保存并推送 `{ ...payload, delta: true }`（前端 `app.js` 已同步改为按 `itemId` 累加 `delta: true` 的片段）。
   - 同时检查 `tests/phase7-codex-interactive.test.mjs` 和 `tests/phase8-agy-acp.test.mjs` 中是否有断言依赖 `text` 事件是完整快照，若有则同步更新为验证增量片段拼接后等于完整文本。

2. **修复 Codex `can_steer` 状态同步断层（`src/scheduler.mjs`）**：
   - 当交互式 `onEvent` 收到 `{ type: 'steer_ready', payload }` 时，通过 `#publish` 广播一条实时事件（例如 `{ id: 0, run_id: active.run.id, agent_id: agent.id, seq: active.seq, type: 'steer_ready', payload, created_at: new Date().toISOString() }`，或记录事件并发布），让前端立刻得知该轮次 `can_steer` 已变为 `true` 并点亮「插话纠偏」按钮！

3. **修复首轮失败导致岗位说明书（`system_prompt`）永久丢失（`src/scheduler.mjs`）**：
   - 交互式引擎在收到 `session` 事件时，仅将 `sessionId` 记录在本次执行局部变量中，**不在空会话刚建立时提前写入 DB 的 `agents.session_id`**；改为仅在 `#finish` 中当本轮产生有效交互（`status === 'completed'`，或者本轮已至少发出正文/工具/思考后再被中断 `status === 'stopped' && hasModelActivity`）时才把 `session_id` 持久化到 `agents` 表！这样如果首轮在 `#configure`/`turn/start`/`session/prompt` 阶段直接报错失败，`agent.session_id` 依然为 `null`，用户重试时仍会正确注入岗位说明书 `system_prompt`！
   - 注意核对 `tests/phase7-codex-interactive.test.mjs` 和 `tests/phase8-agy-acp.test.mjs`，确保不破坏正常流程中的 session 恢复测试。

4. **修复引擎升级期间的竞态（`src/scheduler.mjs`、`src/server.mjs`）**：
   - 在 `scheduler` 中增加 `pauseEngine(engine)` / `resumeEngine(engine)`（维护 `#pausedEngines = new Set()`）：
     - `#startNext(agentId)` 遇到所属引擎在 `#pausedEngines` 中时直接返回（保留 `queued` 状态不拉起进程）。
     - `#acceptTask` 当目标引擎在 `#pausedEngines` 中时：若 `queue === true`（包括 `callback`、`cron`、勾选排队、驳回回调等），允许安全入队为 `queued` 而不抛 `409 BUSY`！只有 `queue === false` 的即时请求才提示 `409 BUSY`（该引擎正在升级，请稍候或勾选忙时排队）。
     - `resumeEngine(engine)` 移出 `#pausedEngines` 后，自动扫描该引擎下有 `queued` 任务的角色并调用 `#startNext(agent.id)` 自动拉起！
   - 在 `server.mjs` 的 `upgradeEngine(engine)` 中：先校验 `!scheduler.hasActiveEngine(engine)`，调用 `scheduler.pauseEngine(engine)` 和 `await scheduler.evictEngineSessions(engine)`，在 `finally` 中调用 `scheduler.resumeEngine(engine)`！
   - 在 `GET /api/engines/options` 中：若某引擎正在升级（`cliManager.isUpgrading?.(engine)`），不要触发刷新命令探测，防止 Windows 文件锁。
   - **顺带解决 `rejectRun` 无法驳回问题**：因为驳回回调传了 `queue: true`，升级期间可安全入队，事务不再回滚！

5. **修复热更新 `idle_session_minutes` 调用适配器重设定时器（`src/scheduler.mjs`）**：
   - `setIdleTimeoutMs(ms)` 中优先调用 `adapter.setIdleTimeoutMs?.(ms)`，若无则回退 `adapter.idleTimeoutMs = ms`。

6. **修复 HTTP 响应 `ERR_HTTP_HEADERS_SENT` 与关闭时序（`src/server.mjs`、`src/scheduler.mjs`）**：
   - `server.mjs` 顶层 `route(req, res).catch(...)`：
     - 对 `error?.code === 'ERR_STREAM_PREMATURE_CLOSE'` 静默返回；
     - 若 `res.destroyed || res.headersSent`，不再调用 `reply(...)`（若未销毁则 `res.end()`）。
   - `server.mjs` 的 `unsubscribeApprovalNotifier` 回调中，对 `const run = db.getRun(event.run_id)` 判空（`if (run) void notifyRun(run)`），防止空指针中断 SSE 广播。
   - `server.mjs` 的 `close()` 时序：在调用 `scheduler.close()` 和 `db.close()` **之前**先取消 `unsubscribeNotifier?.()` 和 `unsubscribeApprovalNotifier?.()`；调用 `server.closeIdleConnections?.()`；并在 `scheduler.close()` 中对等待 `turn.done` 加上 5 秒超时兜底防止挂死。

7. **禁止误删唯一总经理 + `extra_config_json` 参数与 `auto_report_to` 校验（`src/server.mjs`）**：
   - `deleteAgent(id)`：若待删角色是 `gm` 且它是当前库中最后一个未归档（或唯一）的 `gm`，抛出 `HubError(409, 'LAST_GM', '不能删除唯一的总经理角色')`。
   - `agentFields` 中校验 `extra_config_json`：
     - `extra.agent`（若提供）须为非空字符串、不含 `\0\r\n` 且不以 `-` 开头；
     - `extra.project`（若提供）不含 `\0\r\n` 且不以 `-` 开头；
     - `extra.addDirs` 各项不含 `\0\r\n` 且不以 `-` 开头。
   - REST `POST /api/agents` 和 `PATCH /api/agents/:id` 校验 `auto_report_to`（若非空）：目标角色必须存在且不能是自身（先核对已有测试确保没有测试刻意写入不存在的 `auto_report_to`！若已有 `coordinator.test.mjs` 测试了“跳过缺失的 `auto_report_to`”，那是直接走 `db.createAgent` 还是 REST？请先检查 `tests/` 再确定，不要破坏任何已有测试！）。

8. **单元测试（`tests/phase10-runtime-audit.test.mjs`）**：
   - 覆盖流式增量落库（不再 $O(N^2)$ 重复全文）、`steer_ready` 广播、首轮失败不丢 `system_prompt`、升级期队列暂存 + 升级后自动拉起（含 `rejectRun` 不回滚）、禁止删唯一总经理、`extra_config_json` 防 `-` 注入、优雅关闭不抛 `database is not open`。
   - 完成后运行 `node --test tests/phase7-codex-interactive.test.mjs tests/phase8-agy-acp.test.mjs tests/phase9-settings.test.mjs tests/phase10-runtime-audit.test.mjs` 验证全部通过！
