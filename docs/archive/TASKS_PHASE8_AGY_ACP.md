# Agent Hub Phase 8 后端任务清单（Agy 交互式 `agy acp` 引擎升级）

目标：将 `<project-root>` 的 **`agy` 引擎升级为常驻双向交互式 ACP（Agent Client Protocol）会话（`agy acp`）**，复刻并复用 Phase 7 建立的通用交互层，实现：
1. **常驻热会话与空闲自动回收**（每活跃 Agy 角色独立 `agy acp` 长连接，默认空闲 10 分钟回收，重启/回收后自动 `session/resume` 恢复对话）。
2. **原生 `mcpServers` 注入**（通过 `session/new` / `session/resume` 直接传 `mcpServers`，无需再创建/清理临时目录，自动放行 `agent_hub` 内部管理工具调用）。
3. **运行时实时权限审批（`session/request_permission`）**：除内部 `agent_hub` MCP 工具自动放行外，其他需要确认的命令/文件/外部工具调用全部透传到通用 `GET /api/interactions` + `POST /api/interactions/:id/respond` + SSE `interaction_required` / `interaction_resolved` 链路，用户点击后立即原地继续执行。
4. **原生动态模型/思考强度/权限模式切换**（`session/set_model`、`session/set_config_option`）、**优雅取消（`session/cancel`）**、**逐字流式输出**（`agent_message_chunk` / `agent_thought_chunk` / `tool_call` / `tool_call_update`）、**原生图片多模态**（ACP `image` content block）与**精确 Token 统计**。

**严格约束**：
- **零第三方依赖**（纯 Node.js 22 ESM）。
- **严禁修改 `src/public/*` 下任何前端文件**（前端由主控负责补齐 ACP 审批卡片渲染）。
- **严禁修改本机任何全局 CLI 配置**。
- 保留原 `src/adapters/agy.mjs` 的 `AgyAdapter` 导出，确保已有 `tests/adapters.test.mjs` 全部单测继续通过。

---

## 1. 解耦 `scheduler.mjs` 的交互响应校验

目前 `src/scheduler.mjs` 第 6 行和第 84 行直接导入并调用了 `codex-app-server.mjs` 的 `buildInteractionResponse`。
请重构为**适配器自校验**：
- 在 `onInteraction(info, { signal, validateResponse })`（或通过 `adapter.validateInteractionResponse(method, params, response)`）提供校验回调，存到 `pendingInteractions` 条目中。
- `scheduler.respondInteraction(id, response)` 调用该条目的 `validateResponse(response)`（若适配器未提供则回退允许对象），从而无缝同时支持 Codex `app-server` 和 Agy `acp`（以及未来 OpenCode `acp`）各自的交互协议格式。

---

## 2. 新建 `src/adapters/agy-acp.mjs`（`AgyAcpAdapter`）

继承或独立实现 `AgyAcpAdapter`（在 `src/adapters/index.mjs` 中将 `'agy'` 默认映射到 `AgyAcpAdapter`）：

### 2.1 启动参数与权限模式映射
- 启动命令：`agy acp`（支持注入自定义 `command` 便于 mock 测试）。
- 启动参数构建 `buildAcpArgs(agent)`：
  - 基础：`['acp']`
  - 若 `agent.permission_mode === 'readonly'` 或 `'workspace'`：追加 `'--sandbox'`
  - 若 `agent.permission_mode === 'full'`：追加 `'--dangerously-skip-permissions'`
  - 若 `extra.addDirs` 存在：逐个追加 `'--add-dir', dir`
  - 若 `extra.agent` 存在：追加 `'--agent', extra.agent`
- 会话内权限模式映射（通过 `session/set_config_option` `configId: 'mode'`）：
  - `readonly` → `'plan'`
  - `workspace` → `'accept-edits'`
  - `auto` → `'auto'`
  - `full` → `'auto'`（配合 `--dangerously-skip-permissions`）
- 模型与思考强度映射：
  - 若 `agent.model` 存在：调用 `session/set_model`（`{ sessionId, modelId: agent.model }`）。
  - 若 `agent.effort` 存在且 `agent.model` **不是**自带强度后缀的组合 ID（即不匹配 `/-(low|medium|high|xhigh|max)$/i`）：调用 `session/set_config_option`（`{ sessionId, configId: 'thought_level', value: agent.effort }`）。
  - 若 `session/set_config_option` 对特定不支持的 `thought_level`（例如某些模型不支持 `max`/`xhigh`）报错时，给出清晰错误或按协议妥善处理。

### 2.2 会话初始化、恢复与 MCP 注入
- 进程启动后立即握手：
  ```json
  {
    "method": "initialize",
    "params": {
      "protocolVersion": 1,
      "clientCapabilities": { "fs": { "readTextFile": false, "writeTextFile": false }, "terminal": false },
      "clientInfo": { "name": "agent_hub", "version": "0.2.0" }
    }
  }
  ```
- 构造 `mcpServers`：
  - 当 `hubContext && (agent.role === 'gm' || agent.role === 'manager')` 时：
    ```js
    [{
      name: 'agent_hub',
      command: process.execPath,
      args: hubMcpArgs,
      env: Object.entries(hubEnvironment(hubContext, {})).map(([name, value]) => ({ name, value })),
    }]
    ```
    （注意：`hubEnvironment` 返回的 `AGENT_HUB_URL`、`AGENT_HUB_TOKEN`、`AGENT_HUB_CALLER_ID`、`AGENT_HUB_CALLER_RUN_ID='active'` 通过 ACP 规范的 `env: [{ name, value }]` 传入；同时为了兼容，也检查进程 env 是否需要）。
  - 非管理角色传 `mcpServers: []`。
- 会话创建/恢复：
  - 首次或无 `agent.session_id`：调用 `session/new`（`{ cwd: agent.cwd, mcpServers }`），拿到 `result.sessionId` 后立刻触发 `onEvent({ type: 'session', payload: { sessionId } })`。
  - 已有 `agent.session_id` 且当前常驻进程未加载该会话：优先调用 `session/resume`（`{ sessionId: agent.session_id, cwd: agent.cwd, mcpServers }`）——**请先用本机真实 `agy acp` 实测验证 `session/resume`（与 `session/load`）的真实参数和返回格式，不要猜！**
- 配置变更签名：当影响启动参数（`permission_mode === 'full'` / `--sandbox` / `addDirs` / `role` / `cwd` / `hubContext`）或 `session_id` 变动时，自动重启该 Agent 的空闲 `agy acp` 进程；支持 `evictSession(agentId)` 与 `idleTimeoutMs`（默认 10 分钟）空闲自动回收及 `close()` 彻底清理。

### 2.3 流式回合执行（`runTurn`）
- `interactive = true`；返回的 control 对象**不包含 `steer`**（`canSteer: () => false`，因为标准 ACP 不支持中途插话），包含 `{ done, child, interrupt }`。
- 构造 `prompt` 内容块数组：
  - `[{ type: 'text', text: effectivePrompt }]`
  - 若有 `attachments`（本机图片路径），按扩展名映射 MIME（`.png` / `.jpg` / `.jpeg` / `.webp` / `.gif`），读取为 Base64 追加 `{ type: 'image', data, mimeType }`。
- 发送 `session/prompt`（`{ sessionId, prompt }`）：
  - 注意：`session/prompt` 是长耗时 RPC（直到整轮结束才返回 `result`），**绝不能对 `session/prompt` 套用 30 秒短 RPC 超时**！只对 `initialize` / `session/new` / `session/resume` / `session/set_*` 设握手/控制超时。
  - 监听 `session/update` 通知（并将原始行通过 `logWrite` 落盘）：
    - `agent_message_chunk`（`content.type === 'text'`）→ 累积 `text` 并推送 `{ type: 'text', payload: { text: chunk, itemId: 'acp-msg-' + turnSeq, delta: true } }`（复用 `scheduler.mjs` 已有的 `delta` 快照合并逻辑，前端立刻享受逐字流式！）。
    - `agent_thought_chunk`（`content.type === 'text'`）→ 推送 `{ type: 'thought', payload: { text: chunk, itemId: 'acp-thought-' + turnSeq, delta: true } }`（前端会自动合并成一条实时推理折叠块！）。
    - `tool_call` → 推送 `{ type: 'tool_call', payload: { ...update, tool_name: update.title || update.kind || update.toolCallId } }`。
    - `tool_call_update` → 若 `status === 'completed' || status === 'failed'` 推送 `tool_result`，否则按需忽略或记录。
    - `usage_update` → 记录最新用量兜底。
  - 当 `session/prompt` 返回 `result`：
    - `stopReason === 'cancelled'` → 返回 `{ exitCode: 0, interrupted: true, sessionId }`。
    - 否则返回 `{ exitCode: 0, final: { text: finalText, usage: result.usage ?? lastUsage }, sessionId }`。
  - 优雅中断 `interrupt()`：发送通知 `{ method: 'session/cancel', params: { sessionId } }`，取消所有挂起的权限请求；若 `interruptTimeoutMs`（默认 5 秒）内未结束，强杀子进程树兜底。

### 2.4 运行时权限审批（`session/request_permission`）
- 导出 `buildAcpPermissionResponse(params, response)`：
  - `cancelled`（`response == null` 或 `response.cancelled === true`）→ `{ outcome: { outcome: 'cancelled' } }`。
  - 正常响应：校验 `response.optionId` 是字符串且存在于 `params.options` 中（若 `params.options` 非空），返回 `{ outcome: { outcome: 'selected', optionId: response.optionId } }`。
- 收到 `session/request_permission` ServerRequest 时：
  - **内部 `agent_hub` MCP 工具自动放行**：检查 `params.toolCall`（如 `title` / `_meta` / `rawInput` / tool name 属于我们注入的 `agent_hub` MCP 服务器，仅当当前会话确实注入了 `hubContext` 时），若命中则直接自动选择 `allow_always` 或 `allow_once` 返回，不打扰用户！（具体字段请通过真实 `agy acp` 或协议核实，确保只匹配 `agent_hub` MCP，绝不误放行其他工具！）
  - **其他所有权限请求**：调用 `onInteraction({ kind: 'acp_permission', method: 'session/request_permission', params }, { signal, validateResponse })`，将用户的选择写回 JSON-RPC response。

---

## 3. 单元测试与真机握手验收（`tests/phase8-agy-acp.test.mjs`）

新建 `tests/phase8-agy-acp.test.mjs` 与 `tests/fixtures/agy-acp-mock.mjs` 全面覆盖：
1. `buildAcpArgs` 权限与附加目录参数构造（`readonly` / `workspace` / `auto` / `full` + `addDirs`）。
2. Mock `agy acp` 完整生命周期：`initialize` → `session/new`（带 `mcpServers`）→ `session/set_model` / `session/set_config_option` → `session/prompt` 流式输出（`agent_thought_chunk`、`agent_message_chunk`、`tool_call`、`tool_call_update`、`usage`）→ 第二轮复用同一常驻进程与 `sessionId`。
3. `session/request_permission` 运行时审批闭环：
   - 内部 `agent_hub` MCP 工具调用自动放行；
   - 普通命令/编辑调用触发 `interaction_required` SSE & `GET /api/interactions`，通过 `POST /api/interactions/:id/respond` 提交 `{ optionId }` 后无缝继续并完成；非法 `optionId` 返回 `400` 且保持挂起。
4. `session/cancel` 优雅中断 & `stopAll()` 清理挂起权限请求。
5. 图片多模态附件作为 ACP `image` Base64 content block 发送。
6. 空闲回收后通过 `session/resume` 恢复原 `sessionId`，以及 `close()` 彻底清理子进程。
7. 确认 `agy` 角色 `can_steer` 为 `false`，调 `/api/agents/:id/steer` 返回 `400 STEER_UNSUPPORTED`。
8. **真机协议验证**：用本机 `agy acp` 实测一次 `initialize` + `session/new` + `session/resume`（不调用 `session/prompt` 消耗模型额度，零开销）确认真实字段 100% 兼容。

完成后运行 `npm test` 确保全部测试通过（原有 100 个 + Phase 8 新增用例），且 `src/public/*` 零改动。
