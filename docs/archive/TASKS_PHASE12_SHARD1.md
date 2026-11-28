# Phase 12 Shard 1 — 上下文水位存储、定时任务会话模式、通知过滤与 MCP 协议声明

**严格文件边界（你只能修改以下文件，绝不碰其他文件）**：
- `src/db.mjs`
- `src/cron.mjs`
- `src/notifier.mjs`
- `src/mcp-server.mjs`
- 新建测试：`tests/phase12-storage-cron-mcp.test.mjs`

**严禁修改 `src/public/*`、本机全局 CLI 配置，不要新增第三方依赖。**

---

## 精确接口契约（供 Shard 2 与前端直接对接，请逐字对齐字段名）

### 1. `src/db.mjs`
- 在 `agents` 建表 SQL 与构造函数 `#addColumns('agents', ...)` 中新增 5 列（旧库无损迁移）：
  - `session_turns INTEGER NOT NULL DEFAULT 0`
  - `session_input_tokens INTEGER NOT NULL DEFAULT 0`
  - `handoff_summary TEXT`
  - `handoff_updated_at TEXT`
  - `handoff_pending INTEGER NOT NULL DEFAULT 0`
- 将以上 5 个字段加入 `agentFields`。
- 在 `runs` 建表 SQL 与 `#addColumns('runs', ...)` 中新增 1 列：
  - `session_mode TEXT NOT NULL DEFAULT 'continue'`
- 将 `'session_mode'` 加入 `runFields`（同时 `createRun` 参数支持 `session_mode = 'continue'` 并写入 `runs` 表）。
- `listActivity()` 的 `SELECT` 列表追加 `run.session_mode`。
- 在 `schedules` 建表 SQL 与 `#addColumns('schedules', ...)` 中新增 1 列：
  - `session_mode TEXT NOT NULL DEFAULT 'ephemeral'`
- 将 `'session_mode'` 加入 `scheduleFields`（同时 `createSchedule` 保持默认 `'ephemeral'`，如传入则保存）。
- 新增查询方法 `latestMainRun(agentId)`：
  ```sql
  SELECT * FROM runs
  WHERE agent_id = ? AND session_mode != 'ephemeral' AND source NOT IN ('approval', 'handoff')
  ORDER BY created_at DESC, rowid DESC LIMIT 1
  ```
  供逐级审批临时会话附带审理人自己最近一轮主线程 `runId` 以便按需回查！

### 2. `src/cron.mjs`
- 在 `tick()` 和 `triggerNow()` 调用 `this.scheduler.sendTask(...)` 时，传入：
  `sessionMode: schedule.session_mode ?? 'ephemeral'`
  （保持 `source: 'cron', queue: true` 等原有参数不变）。

### 3. `src/notifier.mjs`
- 在 `createWecomNotifier` 返回的通知函数中：
  - 除了原有跳过 `run.source === 'approval'` 外，当 `run.source === 'handoff'` 且 `!warning` 且 `!interaction` 时，也直接 `return` 不发企微通知（内部自动/手动压缩换班不打扰老板）。

### 4. `src/mcp-server.mjs`
- `configFields` 新增：`handoff_summary: { type: ['string', 'null'], maxLength: 16000, description: '上一班次工作交接单摘要。' }`。
- `scheduleFields` 新增：`session_mode: { enum: ['ephemeral', 'fresh', 'continue'], description: '定时任务会话模式：ephemeral 独立临时不污染主会话（默认）、fresh 清空主会话重开、continue 沿用主会话。' }`。
- `send_task` 参数新增：
  - `sessionMode: { enum: ['continue', 'fresh', 'handoff', 'ephemeral'], description: '会话模式：continue 沿用当前会话（默认）；fresh 直接清空旧会话接全新无关项目；handoff 先写工作交接单再换干净新会话接同项目下一阶段；ephemeral 独立临时跑一轮，不读也不覆盖原主会话。' }`
- 新增工具 `handoff_agent`：
  - description: `'让指定下属立即用当前会话写一份精炼工作交接单并换新干净会话，消除长会话上下文变笨。'`
  - properties: `{ agentId: string }`
  - required: `['agentId']`
- 更新 `instructions` 常量，简明追加两句指引：
  - 派活前可查看下属 `session_input_tokens` 与 `session_turns`：切无关新项目用 `sessionMode: "fresh"`，同项目进入下一阶段或上下文偏满时用 `sessionMode: "handoff"`，临时独立查询用 `"ephemeral"`；
  - 收到逐级审批（独立临时会话）时，常规安全操作可直接拍板，需要核对项目前因后果时再按提示里的 `runId`/`agentId` 调用 `read_run` 或 `read_agent` 按需查阅。

---

## 单元测试要求 (`tests/phase12-storage-cron-mcp.test.mjs`)
覆盖并全部通过：
1. 旧 SQLite 数据库无损迁移新增列（`agents` 5 列、`runs.session_mode`、`schedules.session_mode`），并验证 `latestMainRun(agentId)` 准确跳过 `ephemeral` / `approval` / `handoff` 轮次返回主线最近轮次。
2. `CronService.tick()` 和 `triggerNow()` 将 `schedule.session_mode`（默认 `'ephemeral'`，及自定义 `'fresh'` / `'continue'`）准确透传给 `scheduler.sendTask`。
3. `notifier.mjs` 静默跳过 `source === 'handoff'` 的终态通知，但不影响正常任务与告警通知。
4. `mcp-server.mjs`：`tools/list` 暴露 `handoff_agent`、`send_task.sessionMode`、`create_schedule/update_schedule.session_mode`、`update_agent.handoff_summary`。

完成后运行：
`node --test tests/db.test.mjs tests/notifier.test.mjs tests/mcp.test.mjs tests/phase5.test.mjs tests/phase11-storage-mcp.test.mjs tests/phase12-storage-cron-mcp.test.mjs`
确认 100% 通过后简洁汇报。
