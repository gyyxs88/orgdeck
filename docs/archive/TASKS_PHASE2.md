# 阶段 2 开发任务书（总经理内置 MCP + 自动回调唤醒闭环 + 权限与熔断）

阶段 1 已通过独立验收（14/14 测试通过，代码清晰简洁）。请继续在 `<project-root>` 上完成阶段 2，依然严格遵守**零第三方重型依赖（仅 Node 22 内置模块）、简洁无臃肿、不修改用户全局配置**的原则。

## 1. 核心目标
打通“**人工 → 总经理 → 部门经理 → 自动回调唤醒总经理**”的完整闭环，让托管在平台里的总经理（无论是 `agy` 还是 `codex` 引擎）能够通过内置 MCP 指挥各项目部门经理，派完即待命，等部门经理跑完后由平台自动把结果送回总经理并唤醒它继续推进或验收。

## 2. 模块与功能要求

### A. 内部管理鉴权与层级权限（`src/coordinator.mjs` + `src/server.mjs`）
1. `createHubServer` 启动时在内存中生成一个随机 32 字节 hex 的 `internalToken`（不写入 git 或用户全局配置）。
2. 为 MCP Server 提供内部调用通道（如请求头 `x-hub-token` + `x-hub-caller-id` + `x-hub-caller-run-id`，仅接受已启动服务的本机请求；普通浏览器 UI 仍走原有本机同源访问）。
3. 严格在服务端执行**层级权限隔离**：
   - `role === 'gm'`：可列举所有角色，可创建 `manager` / `worker`，可对任意非自身角色执行 `send_task` / `read_agent` / `stop_agent` / `update_agent`。禁止向自己发任务，禁止修改/删除其他 `gm`。
   - `role === 'manager'`：仅可列举/读取自己和 `parent_agent_id === callerId` 的下属 `worker`，仅可创建 `role === 'worker'` 且 `parent_agent_id === callerId` 的下属，仅可向自己名下 `worker` 派发/停止/改配置。禁止越级操作 `gm` 或平级 `manager`。
   - `role === 'worker'`：默认不挂载 `agent_hub` MCP；即便携带凭证请求管理接口也一律 `403 FORBIDDEN`。

### B. 零依赖内置 MCP Server（`src/mcp-server.mjs`）
- 标准 stdio JSON-RPC 2.0 MCP Server（支持 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`）。
- 通过环境变量 `AGENT_HUB_URL`、`AGENT_HUB_TOKEN`、`AGENT_HUB_CALLER_ID`、`AGENT_HUB_CALLER_RUN_ID` 回调 `agent-hub` HTTP API。
- 在 `initialize.result.instructions` 中简明告知角色职责：**派发任务给下属后立即结束本轮待命，禁止轮询等待，下属完成后平台会自动回调通知你**。
- 暴露 6 个精简工具：
  1. `list_agents({ includeArchived? })`：返回权限范围内角色列表（id, name, role, engine, cwd, model, effort, permission_mode, status, auto_report_to, parent_agent_id, last_error）。
  2. `create_agent({ name, role, engine, cwd, model?, effort?, service_tier?, permission_mode?, auto_report_to?, pinned? })`：新建下属角色（manager 默认 `auto_report_to` 指向调用者 gm；worker 默认指向调用者）。
  3. `send_task({ agentId, prompt, queue?, idempotencyKey? })`：派发任务并立刻返回 `{ runId, status, duplicate }`（不等待执行结束）。
  4. `read_agent({ agentId, recentRuns? })`：读取目标角色详情及最近 `recentRuns`（默认 5，上限 20）轮的精简摘要（runId, source, status, prompt 摘要, final_text 摘要, error_message, log_path）。
  5. `stop_agent({ agentId })`：强停运行中的目标角色。
  6. `update_agent({ agentId, name?, model?, effort?, service_tier?, permission_mode?, cwd?, pinned?, archived?, resetSession?, auto_report_to? })`：修改目标角色配置。

### C. 零污染单次会话 MCP 自动注入（`src/adapters/agy.mjs`、`src/adapters/codex.mjs`、`src/adapters/process-utils.mjs`）
- 当 `agent.role` 为 `gm` 或 `manager`，且调度器提供了 `hubContext`（`{ url, token, callerId, runId }`）时，自动仅为本次子进程注入 `agent_hub` MCP Server：
  - **绝不修改**用户全局的 `~/.codex/config.toml` 或 `~/.gemini/antigravity-cli/settings.json`。
  - **Token 安全**：优先通过子进程环境变量透传 `AGENT_HUB_URL`、`AGENT_HUB_TOKEN`、`AGENT_HUB_CALLER_ID`、`AGENT_HUB_CALLER_RUN_ID`，不将明文 token 写入命令行参数或持久磁盘文件。
  - **Codex 适配**：
    - 在 `process-utils.mjs` 正确解析 Windows npm `.cmd` shim（如 `codex.cmd` 实际指向 `node.exe` + `node_modules/@openai/codex/bin/codex.js`），直接拉起 `node.exe`，从而安全传递带引号的 TOML `-c` 参数（如 `-c 'mcp_servers.agent_hub.command=...'`、`-c 'mcp_servers.agent_hub.args=[...]'`、`-c 'mcp_servers.agent_hub.env_vars=[...]'`），并保留原 `.cmd` 兼容回退。
  - **Agy 适配**：
    - 开发前请先用极简真实命令核实本机 `agy 1.5.17` 通过 `--settings <file>`（或实测确认的会话级参数）加载临时 stdio MCP Server 的准确 JSON 结构，并确认工具可被真实调用；临时 settings 文件若存在，在子进程结束后及时清理。
    - 注意：如果实测发现 `agy` 在 `readonly`/`workspace` 模式下调用 `agent_hub` MCP 工具会触发交互审批阻塞，请核实合适的非破坏性配置或权限说明（不篡改安全边界，但在文档和默认配置中如实说明总经理建议使用哪种 `permission_mode` 才能免卡审批）。

### D. 部门经理终态自动回调唤醒总经理 + 熔断保护（`src/coordinator.mjs` + `src/db.mjs`）
1. 在 `runs` 表平滑增加兼容列（老数据库启动时自动 `ALTER TABLE` 补列）：
   - `parent_run_id TEXT`：触发本轮的上级轮次 ID（MCP 派发或回调触发时记录）
   - `chain_depth INTEGER NOT NULL DEFAULT 0`：自动链深度（人工发消息固定为 0；由 `gm`/`manager` 派发或 `callback` 自动触发时为 `parent.chain_depth + 1`）
2. 订阅 `scheduler.onRunFinished(run)`：
   - 仅当 `agent.auto_report_to` 非空、目标角色存在且未归档、且 `target.id !== agent.id` 时触发回调。
   - **防死循环熔断**：
     - 默认上限 `maxChainDepth = 6`（支持构造函数及 `AGENT_HUB_MAX_CHAIN_DEPTH` 配置）。
     - 当 `nextDepth > maxChainDepth` 时，**不再自动投递回调**，改为在触发方和/或目标方记录一条清晰的 `error`/告警事件（`CHAIN_DEPTH_EXCEEDED`），推送到 SSE 看板提示人工介入；同样，MCP `send_task` 若超过 `maxChainDepth` 也直接返回明确错误 `409 CHAIN_DEPTH_EXCEEDED`。
   - **幂等回调投递**：
     - 构造结构化、精简的回报消息（含：汇报角色名与 ID、项目目录、引擎、本轮 `run_id`、终态 `completed`/`failed`/`stopped`、回复正文摘要（超长截断并给 `log_path`）、错误信息）。
     - 调用 `scheduler.sendTask(target.id, reportText, { source: 'callback', queue: true, idempotencyKey: 'callback:' + run.id, parentRunId: run.id, chainDepth: nextDepth })`。
     - 目标空闲时立刻拉起续接醒来；目标忙碌时自动排队等待当前回合结束立刻接上。

### E. Web 控制台更新（`src/public/`）
- 新建/编辑角色弹窗增加 **上级 (`parent_agent_id`)** 和 **自动汇报给 (`auto_report_to`)** 下拉选择（可留空关闭自动汇报）。
- 对话区每轮顶部显示来源标签：`人工` / `总经理派发` / `部门经理派发` / `自动汇报`（以及自动链深度提示，如有），让全自动调度过程一目了然。
- 左侧栏顶部展示精简全局概览（例如 `运行中 X · 异常 Y`）。

### F. 文档更新（`README.md`）
- 补充阶段 2 的“总经理自动调度与回调闭环”使用说明、层级权限说明、熔断参数与推荐权限模式说明。

## 3. 必须完成的测试与验证
1. 补充自动化单元测试并通过 `npm test`：
   - `tests/mcp.test.mjs`：MCP 握手、6 个工具完整行为、Token 鉴权失败拒绝、层级越权拒绝（manager 越权操作 GM/他人 worker、worker 拒绝、GM 禁止自派）、熔断拒绝。
   - `tests/coordinator.test.mjs`：部门经理完成/失败/强停后自动回调唤醒总经理（含总经理空闲直达 + 总经理忙碌排队消费 + 幂等去重 + `maxChainDepth` 熔断告警）。
   - `tests/adapters.test.mjs` 补充测试：Codex npm shim 解析 + 零污染 MCP 注入参数、Agy 会话级 MCP 注入参数及临时文件清理。
2. **真实端到端联调验收**（使用临时 dataDir 与临时项目目录，验完关闭并清理，不留脏数据）：
   - 场景 1（**Codex 总经理 → Agy 部门经理 → 自动回调唤醒 Codex 总经理**）：人工发一条指令给总经理，让它把一个极简任务（例如在独立子目录核查/生成简短内容）通过 `agent_hub` MCP 派发给 Agy 部门经理后待命；验证 Agy 部门经理在目标目录完成任务，并由平台自动回调唤醒 Codex 总经理产出最终验收总结。
   - 场景 2（**验证 Agy 也能作为总经理调用 `agent_hub` MCP**）：启动一条 Agy 总经理调用 `list_agents` 的真实测试，确认 `agy` 的会话级 MCP 注入真实生效且未改动用户全局配置。
3. 核查 `git status` 确保无临时文件、日志或默认 DB 残留。
