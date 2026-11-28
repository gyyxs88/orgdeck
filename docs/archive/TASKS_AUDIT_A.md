# Audit Fix Shard A — 引擎适配器与 Windows 进程工具

**严格文件边界（你只能修改以下文件，绝不碰其他文件，避免与并行 Agent 冲突）**：
- `src/adapters/codex-app-server.mjs`
- `src/adapters/agy-acp.mjs`
- `src/adapters/agy.mjs`
- `src/adapters/claude.mjs`
- `src/adapters/opencode.mjs`
- `src/adapters/opencode-ssh.mjs`
- `src/adapters/process-utils.mjs`
- 新建测试：`tests/phase10-adapters-audit.test.mjs`（**不要改动其他已有测试文件**）

**严禁修改 `src/public/*`、本机全局 CLI 配置，不要新增第三方依赖。**

---

## 修复项清单

1. **`src/adapters/codex-app-server.mjs`**：
   - **`steer_ready` 事件**：在 `#setTurnId(turn, id)` 首次写入 `turn.id` 时，回调 `turn.onEvent?.({ type: 'steer_ready', payload: { turnId: turn.id } })`（保证只触发一次），让上层能立刻通知前端打开「插话纠偏」按钮。
   - **修复多段文本 `final_text` 截断**：在 `turn/completed`（`status === 'completed'`）时，不再只取 `turn.textByItem.get(turn.lastTextItem)`，改为按出现顺序拼接本轮所有非空 `agentMessage` 文本（`[...turn.textByItem.values()].filter(s => s && s.trim()).join('\n\n')`）。
   - **修复多工具调用 Token 漏算**：`thread/tokenUsage/updated` 推送的 `tokenUsage` 包含 `total`（累计）和 `last`（单次请求）。记录本轮开始前的基线 `session.lastTotalUsage`（或首帧基线），在 `turn/completed` 时计算本轮实际增量（若有 `total` 则用 `endTotal - startTotal` 算出本轮 `inputTokens`/`outputTokens`/`totalTokens`，同时更新基线；若 mock 只给平铺 `inputTokens`/`outputTokens`/`totalTokens` 或无 `total` 时，兼容直接累加/读取，绝不破坏已有测试！）。
   - **TOML MCP 名称解析容错**：`discoverMcpNames` 解析单个双引号表头时包 `try/catch`，遇到非常规转义跳过该条而不让整个 Codex 引擎崩溃。
   - **热更新空闲超时**：新增 `setIdleTimeoutMs(ms)` 方法，更新 `this.idleTimeoutMs` 并重设所有当前处于空闲倒计时中（`!session.activeTurn && session.idleTimer`）的 `idleTimer`。

2. **`src/adapters/agy-acp.mjs`**：
   - **防永久锁死**：`#cancelPermissions(turn)` 中每次 `this.#write(...)` 包裹 `try/catch`；在 `#finish(agentId, turn)` 中确保无论 `#cancelPermissions` 是否异常，`this.#turns.delete(agentId)` 始终在 `try/finally` 内执行。
   - **修复 `model` / `effort` 切回「默认（`null`）」不生效**：当常驻 session 之前设置过非空 `session.model`（或 `session.effort`），而本轮 `agent.model`（或 `agent.effort`）变为 `null` 时，主动重建该 session（纳入重建条件），保证切回「默认」真正生效。
   - **热更新空闲超时**：新增 `setIdleTimeoutMs(ms)` 方法，更新 `this.idleTimeoutMs` 并重设所有空闲 session 的 `idleTimer`。

3. **`src/adapters/process-utils.mjs`**：
   - `resolveNpmShim`：支持 `.js` / `.cjs` / `.mjs` 后缀。
   - `resolveCommand`：使用 `statSync(candidate, { throwIfNoEntry: false })?.isFile()` 替代纯 `existsSync`，避免 PATH 或工作目录中存在同名文件夹时被误当可执行文件。

4. **其余 4 个引擎适配器稳健修复**：
   - `src/adapters/agy.mjs`：注入临时 MCP 目录时同时监听 `child.once('error', cleanup)`（幂等防重）和 `child.once('close', cleanup)`，避免 spawn 报错时遗留临时目录。
   - `src/adapters/claude.mjs`：同一条 `assistant` 消息内包含多个 `text` block 时，在 `itemId` 上附加块索引（如多于 1 个 text block 时区分 itemId，或对单块保持 `event.message.id` 兼容旧测试，多块分别用 `${event.message.id}:${blockIndex}`），防止后一块覆盖前一块！
   - `src/adapters/opencode.mjs`：解析 `env.OPENCODE_CONFIG_CONTENT` 包 `try/catch` 降级为 `{}`；一轮多步工具调用的 `step_finish` 累加各步 `part.tokens`（`input`/`output`/`total`），最后汇总输出。
   - `src/adapters/opencode-ssh.mjs`：远端命令改用 `['env', 'OPENCODE_DISABLE_AUTOUPDATE=true', remoteBin, ...openCodeArguments(agent)]`（兼容 `fish`/`csh`/`sh` 等非 POSIX 赋值语法的远端默认 shell；确认不破坏 `tests/phase3-adapters.test.mjs` 中的参数断言，如果已有测试严格断言了 `OPENCODE_DISABLE_AUTOUPDATE=true exec ` 字符串，先读取 `tests/phase3-adapters.test.mjs` 确认后再决定，切勿破坏旧测试！）。

5. **单元测试（`tests/phase10-adapters-audit.test.mjs`）**：
   - 针对上述每项修复编写独立、快速的单元测试（mock 进程/函数），并在完成后运行 `node --test tests/adapters.test.mjs tests/phase3-adapters.test.mjs tests/phase10-adapters-audit.test.mjs` 验证全部通过！
