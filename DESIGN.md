# Agent Hub 架构设计（总经理 — 部门经理 — 员工）

## 1. 目标定位
构建一个轻量、零重型依赖、跨 CLI 引擎的本地多 Agent 编排平台：
- **总经理（GM）**：托管在平台内，负责统筹全局、分派任务、验收成果、响应各部门经理的终态回报。
- **部门经理（Manager）**：每个项目对应独立线程，绑定各自的项目目录（`cwd`）、引擎（`agy` / `codex` / 后续扩展 `claude` / `opencode`）、模型、思考强度与权限档位。
- **员工（Worker）**：由部门经理或平台按需派发的具体执行线程（含后续远端 OpenCode 适配）。
- **人工控制台（Web UI）**：实时查看所有线程状态与流式日志，随时人工发消息、插话、强停、修改配置。

## 2. 技术选型与工程原则
- **运行环境**：Windows + Node.js v22.15+（纯 ESM `.mjs`）。
- **零重型依赖**：优先使用 Node 22 原生能力（`node:http`、`node:sqlite`、`node:child_process`、`node:readline`、`node:test`），常驻内存控制在低水平。
- **按需拉起、用完即退**：空闲线程不常驻子进程；每轮执行时按 `session_id` 续接，结束即释放子进程内存。
- **简洁清晰**：单文件职责单一，函数与类命名具备实际业务含义，严禁过度封装与臃肿代码。

## 3. 分阶段路线
- **阶段 1（当前）**：SQLite 台账 + 调度核心 + `agy` & `codex` 适配器 + HTTP/SSE 服务 + 本地 Web 看板 + 自动化测试。
- **阶段 2**：内置 MCP Server（供总经理调用）+ 部门经理终态自动回调唤醒总经理 + 队列与防死循环熔断。
- **阶段 3**：扩展 `claude` / `opencode` / 远端 SSH 适配器 + 可选企微/桌面通知。

## 4. 核心数据模型（SQLite）

### `agents` 表
- `id` (TEXT PK): 平台内部唯一 ID（UUID）
- `name` (TEXT NOT NULL): 展示名称（如 `总经理`、`C盘清理｜主控`）
- `role` (TEXT NOT NULL): `gm` | `manager` | `worker`
- `parent_agent_id` (TEXT): 上级角色 ID（为阶段 2 层级与自动汇报预留）
- `auto_report_to` (TEXT): 终态自动汇报目标 agent_id（默认指向 GM，可为空）
- `engine` (TEXT NOT NULL): `agy` | `codex`（后续支持 `claude` | `opencode`）
- `cwd` (TEXT NOT NULL): 绑定的项目工作目录绝对路径
- `session_id` (TEXT): 底层 CLI 持久化的真实会话 ID（首轮完成后自动回填）
- `model` (TEXT): 指定模型（为空则使用引擎默认）
- `effort` (TEXT): 思考强度（`low` | `medium` | `high` | `xhigh` | `max`）
- `service_tier` (TEXT): 服务速度档位（如 codex 的 `ultrafast` / `fast` / 空）
- `permission_mode` (TEXT NOT NULL): 统一权限档位 `readonly` | `workspace` | `auto` | `full`
- `extra_config_json` (TEXT): 引擎特有扩展项 JSON（如 `addDirs`、`project` 等）
- `status` (TEXT NOT NULL): `idle` | `running` | `stopping` | `error`
- `pinned` (INTEGER DEFAULT 0): 置顶标记（GM 默认置顶）
- `archived` (INTEGER DEFAULT 0): 归档标记
- `last_error` (TEXT): 最近一次错误信息
- `created_at` / `updated_at` (TEXT NOT NULL): ISO-8601 时间戳

### `runs` 表
- `id` (TEXT PK): 单轮执行唯一 ID
- `agent_id` (TEXT NOT NULL): 所属 agent
- `idempotency_key` (TEXT UNIQUE): 幂等键（防重复派发）
- `source` (TEXT NOT NULL): `user` | `gm` | `callback` | `system`
- `prompt` (TEXT NOT NULL): 本轮输入正文
- `status` (TEXT NOT NULL): `queued` | `running` | `completed` | `failed` | `stopped`
- `model_used` / `effort_used` / `permission_used` (TEXT): 本轮实际请求配置
- `exit_code` (INTEGER): 子进程退出码
- `final_text` (TEXT): 本轮最终回复正文
- `error_message` (TEXT): 错误摘要（如额度不足、进程异常）
- `log_path` (TEXT): 原始 NDJSON 落盘路径
- `started_at` / `finished_at` / `created_at` (TEXT)

### `events` 表
- `id` (INTEGER PK AUTOINCREMENT)
- `run_id` (TEXT NOT NULL)
- `agent_id` (TEXT NOT NULL)
- `seq` (INTEGER NOT NULL)
- `type` (TEXT NOT NULL): `status` | `session` | `thought` | `text` | `tool_call` | `tool_result` | `error` | `final`
- `payload_json` (TEXT NOT NULL)
- `created_at` (TEXT NOT NULL)
