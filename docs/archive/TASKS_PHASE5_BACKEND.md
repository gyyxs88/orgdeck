# Agent Hub Phase 5 后端任务清单（定时任务 Cron + 一键全局急停 + 上级连线校验）

目标：在保持 **零第三方依赖（纯 Node.js 22 ESM + 内置 `node:sqlite` / `node:test`）** 和**精简代码**的前提下，为 `<project-root>` 补齐以下三项后端能力及单元测试。

**严禁修改任何前端文件（`src/public/*` 由主控另行设计实现）**，且严禁改动本机 CLI 全局配置。

---

## 1. 一键全局急停（Stop All）

### 1.1 `src/db.mjs`
- 新增 `cancelQueuedRuns()` 方法（在 `transaction` 中执行）：
  - 将所有 `status = 'queued'` 的 `runs` 更新为 `status = 'stopped'`，`finished_at = now()`（使用 `RETURNING *`）。
  - 为每条被取消的 run 写入一条 `status` 事件（`{ status: 'stopped', agentStatus: agent.status, source: run.source, reason: 'stop_all' }`）。
  - 返回 `{ cancelledRuns, events }`，以便 `scheduler` 发布 SSE 事件。
- 在 `listAgents(includeArchived = false)` 的 SELECT 中新增两个聚合计数列（便于前端 HUD 和卡片徽章展示）：
  - `(SELECT count(*) FROM runs WHERE agent_id = agents.id AND status = 'queued') AS queued_runs`
  - `(SELECT count(*) FROM schedules WHERE agent_id = agents.id AND enabled = 1) AS active_schedules`

### 1.2 `src/scheduler.mjs`
- 新增 `async stopAll({ includeQueued = true } = {})`：
  1. 若 `includeQueued` 为 true，**先**调用 `this.db.cancelQueuedRuns()` 并通过 `#publish` 广播所有取消事件（必须在杀进程之前清理队列，避免运行中进程退出时 `#startNext()` 把排队任务拉起来）。
  2. 收集当前 `this.activeRuns` 中所有 `agentId`，并发调用 `this.stopAgent(agentId)`（用 `Promise.allSettled`，忽略已自动结束导致的 `NOT_RUNNING` 竞态，其他错误记录到 `errors` 数组）。
  3. 返回 `{ stoppedRunning, cancelledQueued, total: stoppedRunning + cancelledQueued, errors }`。
- 注意：`stopAll()` 不会把 `#closing` 置为 true，急停后服务依然可继续正常派发新任务。

### 1.3 `src/server.mjs`
- 新增路由 `POST /api/stop-all`：
  - 允许空请求体（`allowEmpty: true`）；支持可选布尔参数 `includeQueued`（默认 `true`，非布尔返回 `400 INVALID_INPUT`）。
  - 调用 `await scheduler.stopAll({ includeQueued })` 并返回 `200` + 结果 JSON。

---

## 2. 定时任务引擎（Cron Schedules）

### 2.1 新建 `src/cron.mjs`（零依赖标准 5 段 Cron 解析 + 轻量调度器）
- `parseCron(expr)`：
  - 去除首尾空白；支持标准 5 段本地时间表达式：`分(0-59) 时(0-23) 日(1-31) 月(1-12) 周(0-7，0和7均为周日)`。
  - 也支持常用别名：`@hourly` (`0 * * * *`)、`@daily` (`0 0 * * *`)、`@weekly` (`0 0 * * 0`)、`@monthly` (`0 0 1 * *`)。
  - 每段支持 `*`、`*/step`、`n`、`a-b`、`a-b/step` 及逗号组合；step 必须为正整数，数字不能越界。非法表达式抛出 `HubError(400, 'INVALID_CRON', ...)`。
  - DOM 与 DOW 遵守标准 Cron 语义：两者都非 `*` 时取并集（满足其一即可），否则取交集。
  - 返回 `{ expr, matches(date), nextRun(fromDate = new Date()) }`：
    - `nextRun(fromDate)` 返回严格晚于 `fromDate` 的下一次匹配 `Date`（秒和毫秒归零）；搜索时按月/日/时/分快速跳过不匹配区间（最多向前搜索 4 年以兼容 2 月 29 日），找不到返回 `null`。
- `class CronService`：
  - 构造参数 `(db, scheduler, { intervalMs = 15000, now = () => new Date(), enabled = true } = {})`。
  - `start()`：若 `enabled` 为 true，启动 `setInterval(() => this.tick(), intervalMs)`（调用 `.unref?.()` 不阻塞进程退出，并在 `stop()` 时 `clearInterval`）。
  - `stop()`：清除定时器。
  - `async tick(referenceDate = this.now())`：
    - 查询所有 `enabled = 1` 的 schedules。
    - 对每条 schedule：如果 `next_run_at` 为空，先计算并回写 `next_run_at`；如果 `Date.parse(schedule.next_run_at) <= referenceDate.getTime()`：
      - 构造分钟级幂等键 `'cron:' + schedule.id + ':' + minuteStamp(dueDate)`，避免同一分钟重复触发。
      - 计算该次之后的下一次 `next_run_at`（严格晚于 `referenceDate`）。
      - 尝试调用 `scheduler.sendTask(schedule.agent_id, schedule.prompt, { source: 'cron', queue: true, idempotencyKey })`。
      - 成功时更新 `last_run_at`, `last_run_id: result.run.id`, `last_error: null`, `next_run_at`；失败（如目标角色已归档或缺失）时更新 `last_run_at`, `last_error: error.message`, `next_run_at`，绝不抛出未捕获异常中断其他定时任务。
  - `triggerNow(scheduleId)`：
    - 校验 schedule 存在（否则 `404 NOT_FOUND`）。
    - 调用 `scheduler.sendTask(schedule.agent_id, schedule.prompt, { source: 'cron', queue: true })`（不加分钟幂等锁，允许人工随时点击立即执行）。
    - 更新 `last_run_at`, `last_run_id: result.run.id`, `last_error: null`（不改变原本的 `next_run_at`），返回 `{ schedule: updatedSchedule, run: result.run }`。

### 2.2 `src/db.mjs`
- 初始化建表 `schedules`：
  ```sql
  CREATE TABLE IF NOT EXISTS schedules (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    cron_expr TEXT NOT NULL,
    prompt TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    next_run_at TEXT,
    last_run_at TEXT,
    last_run_id TEXT,
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS schedules_by_agent ON schedules(agent_id);
  ```
- 新增方法：`createSchedule(fields)`, `getSchedule(id)`, `listSchedules(agentId = null)`（JOIN `agents` 带出 `agent_name`, `agent_role`, `agent_engine`, `agent_archived`）, `updateSchedule(id, fields)`, `deleteSchedule(id)`。

### 2.3 `src/server.mjs`
- 在 `createHubServer` 中实例化 `CronService`（支持传入可选参数 `cronIntervalMs`、`enableCron = true`），并在 `server` 创建后调用 `cron.start()`，在 `close()` 中第一时间调用 `cron.stop()`，并随返回值暴露 `{ server, scheduler, coordinator, cron, db, close }`。
- 新增 REST 接口：
  - `GET /api/schedules`（支持可选 `?agentId=...`）：返回定时任务列表。
  - `POST /api/schedules`：校验 `agent_id`（对应角色必须存在）、`name`（非空字符串）、`cron_expr`（通过 `parseCron`）、`prompt`（非空字符串）、`enabled`（可选布尔/0/1，默认 1）；根据 `enabled` 计算 `next_run_at`（禁用时 `next_run_at = null`），返回 `201`。
  - `PATCH /api/schedules/:id`：校验存在与局部更新字段；当 `cron_expr` 或 `enabled` 变更时重新计算 `next_run_at`（禁用时置 `null`），返回 `200`。
  - `DELETE /api/schedules/:id`：不存在返回 `404`，成功返回 `204`。
  - `POST /api/schedules/:id/run`：调用 `cron.triggerNow(id)`，返回 `202`。

---

## 3. 上级连线层级校验（Reparenting Validation）

### 3.1 `src/server.mjs`
- 新增 `validateParent(role, parentId, selfId = null)`，在 `POST /api/agents` 和 `PATCH /api/agents/:id`（包括 MCP `update_agent` 如果传入）生效：
  - 若 `parentId == null`：直接通过（允许解除上级绑定）。
  - 若 `selfId && parentId === selfId`：抛出 `HubError(400, 'INVALID_PARENT', '不能将自己设为直属上级')`。
  - 若 `role === 'gm'`：抛出 `HubError(400, 'INVALID_PARENT', '总经理不能设置直属上级')`。
  - 查询 `parent = db.getAgent(parentId)`：不存在抛出 `HubError(400, 'INVALID_PARENT', '指定的直属上级不存在')`。
  - 若 `role === 'manager' && parent.role !== 'gm'`：抛出 `HubError(400, 'INVALID_PARENT', '项目主管的直属上级只能是总经理')`。
  - 若 `role === 'worker' && parent.role !== 'manager' && parent.role !== 'gm'`：抛出 `HubError(400, 'INVALID_PARENT', '员工的直属上级只能是项目主管或总经理')`。
- 注意确认不破坏已有 68 个测试用例！

---

## 4. 单元测试（`tests/phase5.test.mjs`）

请新建 `tests/phase5.test.mjs` 全面覆盖：
1. `parseCron`：常规表达式、步长、范围、列表、别名、`0` 与 `7` 周日等价、DOM+DOW 并集规则、跨年/跨月 `nextRun`、非法表达式抛 `INVALID_CRON`。
2. `CronService` & `/api/schedules` CRUD：创建/列表/修改/启停/删除/立即执行；到点 `tick()` 自动触发目标 Agent 且同分钟幂等不重复触发；归档角色触发失败记录 `last_error` 不崩溃；`listAgents()` 返回 `active_schedules` 计数。
3. `POST /api/stop-all`：同时存在运行中进程 + 排队任务时，一键急停会先取消所有排队任务并终止所有运行中进程，且排队任务**不会被拉起**；无运行任务时安全返回 `total: 0`；急停后仍可正常发送新任务。
4. 上级连线校验：员工从主管 A 改挂到主管 B 成功；禁止自连、禁止总经理设上级、禁止主管挂到员工或另一个主管下、禁止挂到不存在的 ID。

完成后运行 `npm test` 确保全部测试通过（包含已有 68 个用例和新增用例）。
