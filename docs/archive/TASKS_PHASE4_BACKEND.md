# 阶段 4 后端任务书（岗位说明书、全局调度动态流、人工审批闸门、SSH 主机发现与一键启动器）

请在 `<project-root>` 完成以下 4 项功能的**纯后端实现、单元测试与启动器脚本**。

> **严格边界约束**：
> 1. **严禁修改 `src/public/` 下的任何前端文件**（前端 UI 与交互将由监督方亲自设计与实现）。
> 2. 依然保持**零第三方重型依赖（仅 Node 22 内置模块）**，绝不修改用户全局配置。

---

## 1. 岗位说明书（`system_prompt`）
- **数据库平滑迁移（`src/db.mjs`）**：
  - `agents` 表增加列：`system_prompt TEXT`（可空，最大长度校验 16000 字符）、`require_approval INTEGER NOT NULL DEFAULT 0`（为功能 3 使用）。老数据库启动时自动 `ALTER TABLE` 补列。
  - `POST /api/agents`、`PATCH /api/agents/:id`、以及 MCP `create_agent` / `update_agent` 均支持读写 `system_prompt` 与 `require_approval`（注意：仅 `gm` 可修改下属的 `require_approval` / `system_prompt`；`manager` 仅可配自己名下 `worker`，不能关闭自己的 `require_approval`！）。
- **生效机制（`src/scheduler.mjs` + 5 个适配器）**：
  - 当某角色配置了非空 `agent.system_prompt`，且**当前没有 `agent.session_id`（即首轮或重置会话后的第一轮）**时，由平台将其注入给本次执行：
    - 统一、零侵入且 5 个引擎（`agy` / `codex` / `claude` / `opencode` / `opencode-ssh`）100% 一致的做法：在 `scheduler.mjs` 构造发给适配器的有效 `effectivePrompt`（仅在 `!agent.session_id && agent.system_prompt?.trim()` 时，在用户/派发正文前拼接清晰分隔的岗位指令块，例如 `【角色岗位说明书（请严格遵守）】\n...\n\n【本轮任务】\n...`；数据库中 `runs.prompt` 仍保存原始干净的用户/派发正文，不污染聊天展示！）。
    - 如果某角色随后修改了 `system_prompt`，下一轮新会话（或重置会话后）生效。

---

## 2. 高危派发人工审批闸门（`require_approval`）
- **数据库平滑迁移（`src/db.mjs`）**：
  - `runs` 表增加列：`approval_reason TEXT`（记录驳回或批准备注）。
  - `runs.status` 新增两种终态/中间态：`pending_approval`（等待人工批准）、`rejected`（人工驳回）。
  - 重启恢复 `recoverInterrupted()`：**不要**把 `pending_approval` 标记为 `failed`！待审批任务应在重启后依然保留等待用户拍板（只恢复 `running` / `queued`）。
- **审批拦截规则（`src/scheduler.mjs` + `src/coordinator.mjs`）**：
  - 当目标角色开启了 `require_approval === 1`，且本次任务来源是**非人工派发**（`source` 为 `'gm'` 或 `'manager'`；**人工在网页直接发送的 `source === 'user'` 以及自动汇报 `source === 'callback'` 不拦截**）：
    - `scheduler.sendTask` 创建 `status = 'pending_approval'` 的 run，不启动子进程，不占用 `activeRuns` 互斥锁；
    - 写入并广播 SSE 事件 `type: 'approval_required'`（payload 含 `{ runId, agentId, agentName, source, fromAgentId, promptSummary }`）以及 `status` 事件 `{ status: 'pending_approval', agentStatus: agent.status, source, fromAgentId }`；
    - 如果配置了企业微信通知（`src/notifier.mjs`），推送一条“待人工审批”精简 Markdown 提醒。
- **审批与驳回 REST API（`src/server.mjs` + `src/scheduler.mjs` + `src/coordinator.mjs`）**：
  - `GET /api/approvals`：返回所有 `status = 'pending_approval'` 的待审批任务列表（按 `created_at` 升序，附带 `agent_name`、`agent_role`、`agent_engine`、`from_agent_id`、`from_agent_name`）。
  - `POST /api/runs/:runId/approve`（可选 body `{ reason?, queue? }`）：
    - 仅允许对 `pending_approval` 状态的 run 操作（否则返回 `409 INVALID_STATE`）。
    - 将 `approval_reason` 记录下来，若目标角色空闲立即拉起执行（状态转 `running`），若目标角色正在忙则自动转为 `queued` 排进队列等待当前轮结束后自动运行（避免审批时撞上 BUSY 报错！）。
    - 返回更新后的 run 对象。
  - `POST /api/runs/:runId/reject`（可选 body `{ reason? }`）：
    - 仅允许对 `pending_approval` 状态的 run 操作（否则 `409 INVALID_STATE`）。
    - 将 run 标记为 `status = 'rejected'`、`approval_reason`（默认“人工驳回”）、`finished_at`，写入 `status` 事件并广播 SSE。
    - **自动回调通知派发方**：若该 run 有 `parent_run_id` 对应的上级发单角色（且未归档、不超 `maxChainDepth`），通过 `coordinator` 以幂等键 `reject:<run.id>` + `source: 'callback'` + `queue: true` 自动向派发方（如总经理）发送一条清晰回报：“派发给 <目标角色> 的任务被人工驳回（原因：<reason>），请调整方案或等待指示。”

---

## 3. 全局调度动态流 + 失败一键重试
- **全局动态接口 `GET /api/activity`**（`src/db.mjs` + `src/server.mjs`）：
  - 支持查询参数 `?limit=50`（默认 50，上限 200）、`?agentId=...`、`?status=...`。
  - 返回按 `created_at DESC` 排序的全局 `runs` 动态列表，每条附带：
    - `id`, `agent_id`, `agent_name`, `agent_role`, `agent_engine`, `agent_cwd`
    - `source`, `parent_run_id`, `from_agent_id`, `from_agent_name`, `chain_depth`
    - `status`, `prompt`（精简摘要 <= 300 字 + 完整保留或合理截断）、`final_text`（摘要 <= 300 字）、`error_message`, `approval_reason`
    - `model_used`, `effort_used`, `started_at`, `finished_at`, `created_at`, `duration_ms`（计算耗时毫秒，未结束可为 null）
- **失败/已停止/已驳回轮次一键重试 `POST /api/runs/:runId/retry`**（`src/server.mjs` + `src/scheduler.mjs`）：
  - 仅允许对终态为 `failed` / `stopped` / `rejected` 的 run 执行重试（否则 `409 INVALID_STATE`）。
  - 复用原 run 的 `agent_id`、`prompt` 和 `attachments_json`（确认附件仍存在，否则返回清晰 400），以 `source: 'user'`、`queue: body.queue === true` 发起一条全新 run（不篡改历史失败记录，不触发审批闸门因为是人工点重试），返回 `202` + 新 run。
- **附加：增强 `GET /api/agents` 返回待审批计数**：
  - 在 `GET /api/agents` 返回的每个 agent 对象里（或通过独立字段）附带 `pending_approvals`（该角色当前 `pending_approval` 的任务数），方便无限画布节点卡片直接显示醒目的“待审 N”角标！

---

## 4. 本机 SSH 主机发现 + Windows 一键启动器
- **SSH 主机列表接口 `GET /api/fs/ssh-hosts`**（`src/local-fs.mjs` + `src/server.mjs`）：
  - 只读解析 `~/.ssh/config`（以及其一级 `Include` 引用的本机文件，如存在；文件不存在时返回空数组不报错）。
  - 提取所有具体的 `Host` 别名（跳过包含 `*`、`?` 或 `!` 的通配/排除模式，去重保序），同时只提取非敏感的 `hostName`（HostName）和 `user`（User）作为展示辅助信息——**绝不读取或返回私钥路径、ProxyCommand 或任何敏感项**！
  - 返回格式：`{ hosts: [{ alias: "fengdu", hostName: "...", user: "..." }, ...] }`。
- **Windows 一键启动器 `Start-AgentHub.cmd`**（放在 `<project-root>\Start-AgentHub.cmd`）：
  - 双击即可使用，UTF-8 无乱码：
    1. 检查端口（默认 `18800`，支持 `%PORT%` 覆盖）是否已在监听；
    2. 如果已在运行，直接用默认浏览器打开 `http://127.0.0.1:%PORT%` 并提示已在运行；
    3. 如果未运行，先检查 `node` 是否可用，然后在当前目录启动 `node src/server.mjs`（后台/独立窗口或当前控制台清晰提示地址），等待端口就绪后自动打开 `http://127.0.0.1:%PORT%`。
  - 更新 `README.md` 补充这 4 项新功能及 `Start-AgentHub.cmd` 用法。

---

## 5. 必须完成的测试与验证
1. 补充完整单元测试并确保 `npm test` 全部通过（保留原有 50 项全过）：
   - `tests/phase4.test.mjs`：
     - 岗位说明书（`system_prompt`）首轮注入、续接不重复注入、数据库 `runs.prompt` 保持干净原文、老库迁移兼容。
     - 人工审批闸门：开启 `require_approval` 后 MCP 派发进入 `pending_approval`（不启子进程）、重启后不丢失 `pending_approval`、人工 `user` 和 `callback` 不受拦截；测试 `approve`（空闲直跑 + 忙时自动入队）；测试 `reject`（状态变 `rejected` + 自动回调通知派发方总经理且幂等）；测试 manager 越权关闭自身 `require_approval` 被 403 拦截；测试企微收到待审批提醒。
     - 全局动态 `GET /api/activity`（过滤、排序、包含 `from_agent_name` 与 `duration_ms`）、`GET /api/agents` 附带 `pending_approvals` 计数、失败轮次 `POST /api/runs/:runId/retry`（含附件复用与状态校验）。
     - `GET /api/fs/ssh-hosts` 解析 `Host`、`HostName`、`User`、过滤通配符 `*`/`?`/`!`、缺失文件优雅降级，并实测能正确解析本机 `~/.ssh/config`。
2. 核实 `src/public/` 目录下的所有文件**零改动**（哈希与任务开始前完全一致）。
3. 清理所有临时测试数据，确保无脏文件、无残留测试进程。
