# Phase 12 Shard 2 — 懒换班交接引擎、临时隔离会话、审批原线程回查与服务端集成

**前置条件**：Shard 1（`src/db.mjs`、`src/cron.mjs`、`src/notifier.mjs`、`src/mcp-server.mjs`）已落地。
**严格文件边界（你只能修改以下文件，绝不碰其他文件）**：
- `src/scheduler.mjs`
- `src/approval-router.mjs`
- `src/coordinator.mjs`
- `src/server.mjs`
- 新建测试：`tests/phase12-context-handoff.test.mjs`
- 同步默认配置断言：`tests/phase9-settings.test.mjs`（仅更新默认设置包含 `auto_handoff_tokens: 100000, auto_handoff_turns: 20`）

**用户明确约束**：
- **保持「上级可全权配置下级」**（不限制 `require_approval` 与下级 `permission_mode`）。
- **严禁修改 `src/public/*`、本机全局 CLI 配置，不要新增第三方依赖。**

---

## 核心设计与实现要求

### 1. 懒换班交接 & 4 种 `sessionMode`（`src/scheduler.mjs`）
- 新增可热更新的自动换班兜底阈值配置：
  - 默认 `autoHandoffTokens = 100000`、`autoHandoffTurns = 20`（`0` 表示关闭对应维度）；
  - 暴露 `setAutoHandoff({ tokens, turns })` 供 `server.mjs` 启动与热更新调用。
- `sendTask(agentId, prompt, options)` 与 `#acceptTask`：
  - 接收 `sessionMode = 'continue'`（允许 `'continue' | 'fresh' | 'handoff' | 'ephemeral'`），保存到 `runs.session_mode`。
- 新增 `handoffAgent(agentId, { source = 'handoff', priority = 15 } = {})`：
  - 校验角色存在且未归档、当前引擎未暂停；
  - 若 `!agent.session_id` 抛出 `HubError(409, 'NO_ACTIVE_SESSION', '当前角色尚未建立会话，无需换班')`；
  - 创建并派发一条 `source: 'handoff', sessionMode: 'continue', queue: true, priority` 的内部换班任务，提示词简明要求用 800 字以内输出结构化《工作交接单》（①当前目标与最新状态 ②已修改的关键文件与结论 ③踩过的坑/硬性约束 ④明确未完成的下一步，不要贴大段历史日志），返回 `{ run }`。
- **核心：懒换班与模式执行时机（在 `#start(agent, run)` / `#execute(agent, active)` 真正启动轮次前判断，零浪费 Token！）**：
  1. **判断是否需要先插队执行换班交接**：
     - 条件：`run.source !== 'handoff'` && `agent.session_id` 存在 && (`run.session_mode === 'handoff'` || (`run.session_mode === 'continue'` && `#needsAutoHandoff(agent)`)) && `!this.#handoffAttempted.has(run.id)`。
     - 其中 `#needsAutoHandoff(agent)` 为：
       `(this.#autoHandoffTokens > 0 && (agent.session_input_tokens ?? 0) >= this.#autoHandoffTokens) || (this.#autoHandoffTurns > 0 && (agent.session_turns ?? 0) >= this.#autoHandoffTurns)`。
     - 满足条件时：
       - 记录 `this.#handoffAttempted.add(run.id)`（防万一换班失败陷入死循环！）；
       - 把原 `run` 保持/保留在 `queued` 状态（若原 `run.session_mode === 'handoff'` 可在 DB 更新为 `'continue'` 或依靠 `#handoffAttempted` 避免二次换班）；
       - 立刻创建并启动一条 `source: 'handoff', priority: 20` 的换班轮次！
       - 换班轮次正常完成（`status === 'completed'` 且 `final?.text?.trim()` 非空）时：
         - 在 `#finish` 事务内保存 `handoff_summary = final.text.trim()`、`handoff_updated_at = now`、`handoff_pending = 1`；
         - 清零 `session_id = null, session_turns = 0, session_input_tokens = 0`；
         - 异步调用 `void this.evictSession(agentId)`（或让下次新会话因 `session_id: null` 自动重建）；
         - 紧接着 `#startNext(agentId)` 自动取出排在后面的原 `run`，带着全新干净会话 + 刚写好的《工作交接单》直接开工！
       - 若换班轮次失败或被中止：**绝对不清空 `agent.session_id`**（零丢失），随后继续（若非 stopAll）放行原 `run`（因为 `#handoffAttempted` 已记过，不会死循环）！
  2. **`session_mode === 'fresh'`**：
     - 启动前清零该角色的 `session_id = null, session_turns = 0, session_input_tokens = 0, handoff_pending = 0`（并确保不注入旧交接单），用完全空白的新会话执行（只带岗位说明书 `system_prompt`）。
  3. **`session_mode === 'ephemeral'`**：
     - 执行时传给适配器的角色对象强制覆盖 `session_id: null`（不读旧会话）；
     - 提示词只注入岗位说明书（如有），**绝不注入也不消耗 `handoff_summary` / `handoff_pending`**；
     - `#finish` 时**绝不覆盖** `agents.session_id`、`session_turns`、`session_input_tokens`、`handoff_pending`！
     - 注意：如果是交互式适配器（Codex / Agy），在 `ephemeral` 轮次结束后、若原本 `agent.session_id` 与适配器里当前会话不同，下次主线轮次会自动按 `agent.session_id` 恢复原会话（已有逻辑已覆盖，请用测试确认）。
  4. **正常主线轮次（`continue` / `fresh`）的交接单注入与水位更新**：
     - 当 `!effectiveAgent.session_id` 且 `session_mode !== 'ephemeral'` 且 `session_mode !== 'fresh'` 且 `agent.handoff_pending === 1` 且 `agent.handoff_summary?.trim()` 时：
       - 在 `effectivePrompt` 中位于 `【角色岗位说明书】` 之后、`【本轮任务】` 之前自动拼入：
         `'【上一班次工作交接单（请无缝衔接）】\n' + agent.handoff_summary.trim()`
     - 在 `#finish` 中（针对非 `ephemeral` 且非 `handoff` 的主线轮次）：
       - 当 `saveSession` 为 true（`status === 'completed'` 或 `status === 'stopped' && active.hasModelActivity`）：
         - `session_id` 持久化；
         - `session_turns = (latestAgent.session_turns ?? 0) + 1`；
         - 若 `usage.input_tokens != null` 则更新 `session_input_tokens = usage.input_tokens`；
         - `handoff_pending = 0`（交接单已注入并生效，但保留 `handoff_summary` 供随时查看）。
     - 轮次完成后清理 `this.#handoffAttempted.delete(active.run.id)`。

### 2. 审批审理走独立临时会话 + 原线程按需回查（`src/approval-router.mjs`、`src/coordinator.mjs`）
- **`src/approval-router.mjs`**：
  - `#startReview` 调用 `scheduler.sendTask` 时新增 `sessionMode: 'ephemeral'`！
  - `#prompt(target, reviewer)` 中增加原线程指引字段：
    - `下属当前轮次 ID（可按需调 read_run 查阅执行上下文）：${target.run.id}`
    - `你的角色 ID（可按需调 read_agent 查阅自己主线背景）：${reviewer.id}`
    - 若 `db.latestMainRun(reviewer.id)` 存在，附上：`你主线程最近一轮 ID（可按需调 read_run 查阅）：${mainRun.id}`
    - 若 `reviewer.handoff_summary` 存在，附上精炼提示（截断前 400 字）或提示可 `read_agent` 查看；
    - 明确说明：「本次审理运行在独立临时会话中（不会污染你的主线程）。明显安全的常规操作可直接拍板；若需核对项目背景或前因后果，请先按上述 ID 调用 `read_run` / `read_agent` 按需查阅，再决定放行或升级。」
- **`src/coordinator.mjs`**：
  - `listFields` 追加 `'session_turns'`, `'session_input_tokens'`, `'handoff_updated_at'`，让总经理与主管在 `list_agents` 中一眼看到下属上下文水位！
  - 修复 `target(caller, id, action)`：允许 `action === 'read_agent' && target.id === caller.id` 对 **总经理（`gm`）** 同样生效（这样总经理在独立临时审批会话里可以调 `read_agent(gm.id)` 回查自己的主线记录！）。
  - `send(caller, parent, target, { prompt, queue, idempotencyKey, sessionMode })` 将 `sessionMode` 透传给 `scheduler.sendTask(...)`！
  - `report(run)` 第一行改为：`if (run.source === 'approval' || run.source === 'handoff') return;` —— 换班交接轮次完成后绝不触发自动汇报！

### 3. 服务端 API、配置项与 MCP 对接（`src/server.mjs`）
- **平台设置**：
  - `defaults` 新增 `auto_handoff_tokens: 100000`、`auto_handoff_turns: 20`。
  - `settingsPatch` 校验：`auto_handoff_tokens`（整数 `0..2000000`）、`auto_handoff_turns`（整数 `0..500`）。
  - 启动初始化及 `PATCH /api/settings` 热更新时调用 `scheduler.setAutoHandoff({ tokens: settings.auto_handoff_tokens, turns: settings.auto_handoff_turns })`。
- **角色接口**：
  - `agentFields` 支持 `handoff_summary`（`string | null`，最大 16000 字符）；当在 `PATCH /api/agents/:id` 更新 `handoff_summary` 时：
    - 若设为非空字符串，写入 `handoff_summary`、`handoff_updated_at = now`（若角色当前 `!current.session_id` 同时设 `handoff_pending = 1`）；
    - 若设为 `null` 或空串，清空 `handoff_summary = null, handoff_updated_at = null, handoff_pending = 0`。
  - `PATCH /api/agents/:id` 当 `resetSession === true` 时，同步重置 `session_turns = 0, session_input_tokens = 0, handoff_pending = 0`。
  - 新增 `POST /api/agents/:id/handoff`：触发手动压缩换班（调用 `scheduler.handoffAgent(id)`），返回 `202` 与新创建的换班 `run`。
  - `POST /api/agents/:id/send`：支持可选 `sessionMode`（校验属于 `['continue', 'fresh', 'handoff', 'ephemeral']`），透传给 `scheduler.sendTask`。
- **定时任务接口**：
  - `scheduleFields` 支持可选 `session_mode`（属于 `['ephemeral', 'fresh', 'continue']`，新建默认 `'ephemeral'`）。
- **MCP `callMcp`**：
  - `mcpUpdateFields` 追加 `'handoff_summary'`；
  - `taskFields` 支持可选 `sessionMode`（属于 `['continue', 'fresh', 'handoff', 'ephemeral']`）并透传；
  - `create_schedule` / `update_schedule` 透传校验 `session_mode`；
  - 新增 `handoff_agent` 工具处理：校验 `agentId` 权限（`coordinator.target(caller, args.agentId, 'update_agent')`），调用 `scheduler.handoffAgent(target.id)` 返回 `{ runId: run.id, status: run.status }`。

---

## 单元测试要求 (`tests/phase12-context-handoff.test.mjs`)
必须覆盖以下全部关键场景并 100% 通过：
1. **手动 & MCP `handoff_agent` 压缩换班**：角色运行若干轮后触发 `POST /api/agents/:id/handoff`（及 MCP `handoff_agent`）→ 在旧 `session_id` 上执行 `source: 'handoff'` 轮次 → 成功后保存 `handoff_summary`、设 `handoff_pending = 1`、清零 `session_id / session_turns / session_input_tokens`、不发企微不触发 `auto_report_to` → 下一轮新会话首轮自动注入《工作交接单》，完成后 `handoff_pending` 归 0 且 `handoff_summary` 保留可查。
2. **懒自动换班兜底（`auto_handoff_tokens` 与 `auto_handoff_turns`）**：
   - 轮次完成后超阈值时**不立刻**消耗换班 Token（验证零多余轮次）；
   - 当下一条 `sessionMode: 'fresh'` 到来时直接清干净重开（验证零浪费换班）；
   - 当下一条 `continue`（包括 `user` 或 `callback` 自动汇报）到来时，自动先跑 `handoff` 轮次再带着交接单启动新会话！
   - 若换班轮次失败，绝不清空原有 `session_id`，且原任务继续执行不陷入死循环！
3. **`send_task` 的 4 种 `sessionMode`（`continue` / `fresh` / `handoff` / `ephemeral`）**：
   - `fresh` 清空旧会话且不注入旧交接单；
   - `handoff` 主动先交接换新会话再执行该派发任务；
   - `ephemeral` 独立执行且完全不修改 `agent.session_id / session_turns / session_input_tokens / handoff_pending`，且之后下一轮 `continue` 仍准确恢复原 `session_id`！
4. **定时任务 `session_mode`**：默认 `'ephemeral'` 执行后完全不污染或覆盖角色原有主会话；也可切换为 `'fresh'` 或 `'continue'`。
5. **审批审理走独立临时会话 + 原线程回查**：
   - 主管/总经理已有主会话 `main-sess` 时收到逐级审批 → 审理轮次以 `ephemeral` 运行（不污染也不覆盖 `main-sess`），审理提示词包含下属 `runId` 与审理人自己主线 `runId`；
   - 总经理在独立临时审批轮次中成功调用 MCP `read_agent(gm.id)` 与 `read_run(mainRunId)` 查阅自己原线程上下文！
6. **平台设置热更新 & 人工编辑交接单**：`PATCH /api/settings` 热生效 `auto_handoff_tokens / auto_handoff_turns`（含 `0` 关闭）；`PATCH /api/agents/:id` 可手动编辑/清空 `handoff_summary`。

完成后运行 `npm test` 确认全量测试 100% 通过并简洁汇报！
