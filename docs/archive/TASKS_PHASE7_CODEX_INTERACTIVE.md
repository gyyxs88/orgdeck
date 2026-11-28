# Agent Hub Phase 7 后端任务清单（Codex 交互式 `codex app-server` 引擎 + 默认上下文瘦身 + 中途插话 & 运行时审批）

目标：将 `<project-root>` 的 **Codex 引擎升级为常驻双向交互式 `codex app-server --stdio` 会话**，实现：
1. **默认上下文瘦身（零污染）**：默认屏蔽桌面管道专属插件 + 外部 `codex-thread-control-*` MCP，**默认保留 Gmail / Stripe 等官方云端连接器**（支持角色级 `disableApps: true` 可选关闭连接器）。
2. **中途插话纠偏（`turn/steer`）**与**优雅中断（`turn/interrupt`）**。
3. **运行时实时交互审批与提问**（命令审批、文件改动审批、提权审批、Gmail/Stripe 等 MCP Elicitation、Agent 提问 `requestUserInput`）。
4. **常驻进程生命周期管理**（每活跃 Codex Agent 独立长连接、空闲自动回收、配置变更自动重建、`close()` 彻底释放无句柄泄漏）。
5. **常驻 `agent_hub` MCP 鉴权适配**，保持总经理/主管 16 个管理工具与原有 90 个单元测试全部通过。

**严格约束**：
- **零第三方依赖**（纯 Node.js 22 ESM）。
- **严禁修改 `src/public/*` 下任何前端文件**（前端由主控亲自设计实现）。
- **严禁修改本机 `~/.codex/config.toml` 或任何全局 CLI 配置**。
- 本机 Codex v0.172.0 的官方 TS 协议定义已导出在 `<local-codex-protocol-export>/`，需要核对字段名时可直接读取。

---

## 1. 上下文瘦身与单次启动配置覆盖（`src/adapters/codex-app-server.mjs`）

### 1.1 读取外部冗余 MCP（只读）
- 提供辅助函数 `discoverThreadControlMcps(codexHome)`：只读扫描 `join(codexHome, 'config.toml')`（不存在时返回 `[]`），匹配所有 `[mcp_servers.<name>]` / `[mcp_servers."<name>"]` 中以 `codex-thread-control` 开头的 MCP 名称。
- 构建 `buildAppServerArgs(agent, { hubContext, codexHome })`：
  - 基础命令：`['app-server', '--stdio']`
  - 读取 `extra = JSON.parse(agent.extra_config_json ?? '{}')`：
    - **默认瘦身（除非 `extra.keepDesktopPlugins === true`）**：
      - 禁用桌面专属特性：`--disable computer_use --disable browser_use`
      - 禁用桌面专属插件（通过 `-c`）：
        - `plugins."codex-app-tools@openai-bundled".enabled=false`
        - `plugins."computer-use@openai-bundled".enabled=false`
        - `plugins."unified-computer-use@openai-bundled".enabled=false`
        - `plugins."browser@openai-bundled".enabled=false`
        - `plugins."chrome@openai-bundled".enabled=false`
      - 禁用桌面管道 MCP：`-c mcp_servers.node_repl.enabled=false`
    - **默认屏蔽外部 `codex-thread-control*` MCP**（逐个传 `-c mcp_servers.<name>.enabled=false`，避免多 Agent 重复加载 9 份线程控制工具暴涨 Token；合法 TOML 键含 `-` 时确保加引号或用合规点路径，例如 `mcp_servers."codex-thread-control-208".enabled=false`，并在本地 `codex app-server --print-startup-config` 或单测验证语法被 Codex CLI 接受！）。
    - **默认保留云端连接器（Gmail / Stripe 等）**：只有当 `extra.disableApps === true` 时才传 `--disable apps`。
    - 若 `Array.isArray(extra.disabledMcps)`：逐个传 `-c mcp_servers."<name>".enabled=false`。
  - 若 `hubContext && (agent.role === 'gm' || agent.role === 'manager')`：
    - 注入 `mcp_servers.agent_hub.{command,args,env_vars,default_tools_approval_mode}`（同原 `codex.mjs`，注意 `default_tools_approval_mode="approve"`）。

### 1.2 权限模式映射
- `readonly` → `sandbox: 'read-only'`, `approvalPolicy: 'on-request'`
- `workspace` → `sandbox: 'workspace-write'`, `approvalPolicy: 'on-request'`
- `auto` → `sandbox: 'danger-full-access'`, `approvalPolicy: 'on-request'`
- `full` → `sandbox: 'danger-full-access'`, `approvalPolicy: 'never'`

---

## 2. 常驻双向 JSON-RPC 会话管理（`src/adapters/codex-app-server.mjs`）

新建 `CodexAppServerAdapter`（可在 `src/adapters/index.mjs` 默认用于 `'codex'` 引擎；同时保留原 `src/adapters/codex.mjs` 的 `CodexAdapter` 导出供 `tests/adapters.test.mjs` 原有单测继续通过，不要破坏旧测试！）：

- 标记 `interactive = true`。
- 按 `agent.id` 维护常驻会话池 `sessions = new Map()`（每条包含：`child`, `signature`, `threadId`, `pendingRpc`, `activeTurn`, `idleTimer`）：
  - `signature` 由影响进程启动参数的配置生成（`role`, `extra_config_json` 中的瘦身选项, 是否有 `hubContext`）；若配置变动且当前无活跃轮次，自动重启该 Agent 的常驻进程。
  - 空闲回收：轮次结束后启动 `idleTimeoutMs`（默认 `10 * 60 * 1000`，单测可注入更短值），超时自动关闭空闲进程，下次发消息自动冷启并用 `thread/resume` 恢复会话。
  - `evictSession(agentId)`：供 `PATCH / DELETE /api/agents/:id`（如重置会话、改目录、改瘦身配置、删除角色）时立即回收空闲进程。
  - `close()`：关闭所有常驻进程（优雅退出 + `killProcessTree` 兜底）并清理所有 timer。

- **JSON-RPC 通信（NDJSON over stdio）**：
  - 连接启动后立即完成握手：发送 `initialize`（`{ clientInfo: { name: 'agent_hub', title: 'Agent Hub', version: '0.2.0' }, capabilities: { experimentalApi: true } }`）并在收到响应后发送 `initialized` 通知（按协议规范确认）。
  - 每次 `runTurn(agent, prompt, { hubContext, attachments, onEvent, onInteraction, logWrite })`：
    1. 确保进程在线并已握手。
    2. 线程准备：
       - 如果已有 `agent.session_id` 且当前进程未加载该线程，发送 `thread/resume`（带 `threadId: agent.session_id, cwd, model, serviceTier, sandbox, approvalPolicy, excludeTurns: true`；若 `thread/resume` 失败如线程文件缺失，清晰报错或按需回退不要静默吞错）。
       - 如果没有 `agent.session_id`，发送 `thread/start`（带 `cwd, model, serviceTier, sandbox, approvalPolicy`），拿到 `result.thread.id` 后立刻回调 `onEvent({ type: 'session', payload: { sessionId } })`。
    3. 构造 `input` 数组：
       - `[{ type: 'text', text: prompt, text_elements: [] }]`
       - 对每个 `attachments` 路径追加 `{ type: 'localImage', path }`。
    4. 发送 `turn/start`（带 `threadId, input, cwd, model, effort, serviceTier, approvalPolicy` 及 `disabledPluginIds`（除非 `keepDesktopPlugins`）），拿到 `turnId = result.turn.id`。
    5. 流式监听 `ServerNotification` 并映射为 Agent Hub 标准事件（同时将原始 JSON 行通过 `logWrite` 写入轮次 `.jsonl` 日志）：
       - `item/agentMessage/delta` → `{ type: 'text', payload: { text: params.delta, itemId: params.itemId, delta: true } }`（注意：前端/scheduler 累加 delta 时要处理清楚，见第 3 节）
       - `item/reasoning/summaryTextDelta` / `item/reasoning/textDelta` → `{ type: 'thought', payload: { text: params.delta, itemId: params.itemId, delta: true } }`
       - `item/started` / `item/completed`：
         - 若 `item.type === 'agentMessage'` 且 completed：记录最终 `finalText = item.text`（兜底也可用累积 delta）。
         - 若 `item.type` 为命令执行 / 文件改动 / MCP 调用 / 网页搜索等工具类 item：映射为 `tool_call` / `tool_result`。
       - `item/commandExecution/outputDelta` / `item/fileChange/outputDelta` → 可选作为流式输出记录或更新对应工具事件。
       - `thread/tokenUsage/updated` → 记录本轮最新 `usage`（兼容 `inputTokens`/`outputTokens`/`totalTokens` 驼峰与下划线字段！务必查 `scratch/codex-protocol/v2/ThreadTokenUsageUpdatedNotification.ts` 确认真实字段名）。
       - `turn/completed` → 结束本轮 Promise：
         - `params.turn.status === 'completed'` → 正常完成，返回 `{ exitCode: 0, final: { text: finalText, usage }, sessionId }`。
         - `params.turn.status === 'interrupted'` → 返回 `{ exitCode: 0, interrupted: true, sessionId }`（scheduler 记为 `stopped`）。
         - `params.turn.status === 'failed'` → 返回 `{ exitCode: 1, failure: params.turn.error?.message ?? 'Codex turn failed', sessionId }`。
       - `error` 通知 → 回调 `onEvent({ type: 'error', payload: { message, fatal: !params.willRetry } })`。
    6. 处理 `ServerRequest`（Codex 反向请求，带 `id` 和 `method`）：
       - `item/commandExecution/requestApproval` → `kind: 'command_approval'`
       - `item/fileChange/requestApproval` → `kind: 'file_approval'`
       - `item/permissions/requestApproval` → `kind: 'permissions_approval'`
       - `mcpServer/elicitation/request` → `kind: 'mcp_elicitation'`
       - `item/tool/requestUserInput` → `kind: 'user_input'`
       - 兼容旧版 `execCommandApproval` / `applyPatchApproval`
       - 调用 `await onInteraction({ kind, method, params })` 等待外部答复，然后根据用户决定构造严格的协议响应 JSON，写回 `{ jsonrpc: '2.0', id: req.id, result }` 给 `codex app-server`！
       - 若本轮被中断/进程关闭，自动取消所有挂起的 interaction 并向未断开的连接返回 `cancel`/`decline`。
    7. 返回控制句柄：
       - `steer(text, attachmentPaths = [])`：发送 `turn/steer`（带 `threadId, expectedTurnId: turnId, input`）。
       - `interrupt()`：发送 `turn/interrupt`（带 `threadId, turnId`），如果 5 秒内未收到 `turn/completed` 则强杀该子进程树兜底。

---

## 3. Scheduler、鉴权与 REST API 扩展

### 3.1 `src/scheduler.mjs`
- `normalizeUsage(usage)` 同步兼容 `codex app-server` 的驼峰用量字段（`inputTokens`, `outputTokens`, `totalTokens`, `last.inputTokens` 等）。
- 在 `#execute` 中分流：
  - 若 `adapter.interactive === true` 且实现了 `runTurn`：走交互式执行分支，把 `onEvent` / `onInteraction` / `steer` / `interrupt` 挂到 `active` 上。
  - 其他适配器（`agy`, `claude`, `opencode`, `opencode-ssh` 以及单测里的 mock adapter）**保持原有路径 100% 不变**！
- **运行时交互请求管理（`pendingInteractions = new Map()`）**：
  - `listPendingInteractions(agentId = null)`：返回所有挂起的交互请求列表（带 `id`, `agent_id`, `agent_name`, `agent_role`, `agent_engine`, `run_id`, `kind`, `method`, `params`, `created_at`）。
  - 注册交互请求时：落库 `interaction_required` 事件并通过 `#publish` 推送 SSE（不改变 `run.status = 'running'`，以便保持活跃锁和计时）。
  - `respondInteraction(interactionId, response)`：
    - 校验存在（否则 `404 NOT_FOUND`）与响应载荷合法性（`decision` / `action` / `answers` 等）。
    - 调用挂起回调将结果发回 `codex app-server`，移出 `pendingInteractions`，落库 `interaction_resolved` 事件并通过 `#publish` 推送 SSE，返回 `{ id, status: 'resolved' }`。
  - 当 run 结束、中断或 `stopAll()` / `close()` 时，自动清理该 run 下所有挂起的 interaction 并广播 `interaction_resolved`（`{ cancelled: true }`）。
- **中途插话（`steerAgent(agentId, prompt, attachmentIds = [])`）**：
  - 校验角色存在、正在运行且当前活跃轮次支持 `steer`（否则非运行报 `409 NOT_RUNNING`，非交互引擎报 `400 STEER_UNSUPPORTED`）。
  - 校验附件路径，调用 `await active.steer(prompt, attachmentPaths)`，落库 `steer` 事件（`{ text: prompt, attachments: attachmentIds }`）并广播 SSE，返回 `{ ok: true, runId: active.run.id }`。
- **优雅中断（`#stopActive`）**：
  - 若 `active.interrupt` 存在，优先调用 `await active.interrupt()`，否则走原 `killProcessTree`。
- `close()` 时也调用已注册交互式适配器的 `close()`，释放所有常驻进程。

### 3.2 `src/server.mjs` & `src/coordinator.mjs`
- **常驻 `agent_hub` MCP 鉴权**：
  - `getHubContext(agent, run, { persistent = false })`：对常驻交互式引擎传 `runId = 'active'` 与 `tokenFor(agent.id, 'active')`。
  - `callMcp` 验签照旧使用 `tokenFor(callerId, runId)`；`coordinator.caller(callerId, runId)` 当 `runId === 'active'` 时，要求 `active = scheduler.activeRuns.get(callerId)` 存在且 `!active.stopping` 即可放行并返回 `{ agent, run: active.run }`；其他 `runId` 仍严格比对 `active.run.id === runId`。
- **`agentFields` 校验扩展**：
  - `extra_config_json` 允许合法的可选布尔值 `disableApps`、`keepDesktopPlugins` 和字符串数组 `disabledMcps`。
- **配置变更/删除回收空闲会话**：
  - 在 `updateAgent`（当 `resetSession` / `cwd` / `engine` / `extra_config_json` / `archived` 变动）和 `deleteAgent` 时调用 `scheduler.evictSession?.(id)`。
- **`GET /api/agents` 补充实时字段**：
  - 为每个 agent 附上 `pending_interactions`（当前挂起的运行时交互请求数）和 `can_steer`（当前是否正在交互式运行中、可插话）。
- **新增 REST 路由**：
  - `POST /api/agents/:id/steer`：接收 `{ prompt, attachments? }`，调用 `await scheduler.steerAgent(id, prompt, attachmentIds)`，返回 `200`。
  - `GET /api/interactions`（可选 `?agentId=...`）：返回 `scheduler.listPendingInteractions(agentId)`。
  - `POST /api/interactions/:id/respond`：接收用户决策 JSON（如 `{ decision: 'accept' | 'acceptForSession' | 'decline' | 'cancel' }` / `{ action: 'accept' | 'decline' | 'cancel', content? }` / `{ answers: { ... } }` / `{ scope: 'turn' | 'session', accept: boolean }`），调用 `scheduler.respondInteraction(id, body)`，返回 `200`。
  - 同步在 `notifyRun` 订阅中监听 `interaction_required`（若配置了企微 Webhook 也可发通知）。

---

## 4. 单元测试与真机验证（`tests/phase7-codex-interactive.test.mjs`）

新建 `tests/phase7-codex-interactive.test.mjs` 全面覆盖：
1. **瘦身参数构造**：验证 `buildAppServerArgs` 默认禁用桌面插件、`node_repl` 与从 mock `config.toml` 发现的全部 `codex-thread-control*` MCP，**默认不传 `--disable apps`**；当 `disableApps: true` 时传 `--disable apps`；当 `keepDesktopPlugins: true` 时保留桌面插件；对 GM/Manager 注入 `agent_hub` MCP。
2. **Mock `codex app-server` 全链路交互测试**：
   - `initialize` → `thread/start` → `turn/start` → 流式 `agentMessage/delta` + `reasoning/textDelta` + `tokenUsage/updated` → `turn/completed`，并验证第二轮复用同一常驻进程（PID 不变）且直接走同一 `threadId`。
   - **中途插话 `POST /api/agents/:id/steer`**：验证在 `turn/start` 未完成时发送 `turn/steer`（含 `expectedTurnId`），写入 `steer` 事件并正常完成。
   - **运行时审批闭环**：Mock `app-server` 依次发出 `item/commandExecution/requestApproval`、`item/fileChange/requestApproval`、`mcpServer/elicitation/request`、`item/tool/requestUserInput`；验证 `GET /api/interactions`、SSE `interaction_required`、通过 `POST /api/interactions/:id/respond` 回传协议合规响应后轮次顺利完成，且 `interaction_resolved` 正确推送。
   - **优雅中断 `turn/interrupt` & `stopAll()`**：验证停止轮次发 `turn/interrupt` 并清理挂起的 interaction，常驻进程和队列状态正常。
   - **常驻 `agent_hub` MCP 鉴权**：验证 `runId = 'active'` 凭证在活跃轮次内可调用 MCP，轮次结束后立刻被拒（`403 FORBIDDEN`）。
   - **空闲回收 & `close()` 清理**：验证空闲超期自动关闭子进程，再次发消息用 `thread/resume` 无缝续接。
3. **本机真实 `codex app-server` 协议握手 + 瘦身配置语法检查**（运行一次极轻量的 `codex app-server --print-startup-config` 或 `initialize` 握手，确认我们生成的 `-c` 参数被本机 Codex v0.172.0 100% 识别无报错，不消费模型额度即可验证配置语法！）。

完成后运行 `npm test` 确保全部测试通过（原有 90 个 + Phase 7 新增用例），且 `src/public/*` 零改动。
