# 阶段 1 开发任务书（底座 + `agy`/`codex` 适配器 + Web 控制台）

请严格按 `DESIGN.md` 和以下要求在 `<project-root>` 完成阶段 1 的实现与测试。

## 1. 目录与文件规划
保持每个文件简洁、命名清晰、零第三方重型依赖（仅使用 Node 22 原生内置模块，如 `node:http`, `node:sqlite`, `node:child_process`, `node:readline`, `node:fs`, `node:path`, `node:crypto`, `node:test`）：

- `src/db.mjs`：SQLite 初始化（WAL 模式）、建表及清晰的 CRUD 封装类 `HubDatabase`（注意 `node:sqlite` 的 `DatabaseSync` 用法，禁止使用外部 npm 包）。
- `src/adapters/process-utils.mjs`：
  - Windows 安全的子进程启动封装（正确处理 `.exe` 与 `.cmd` 路径解析，避免 `cmd.exe` 引号/中文截断问题；支持通过 `stdin` 投递 prompt）。
  - 逐行 NDJSON 解析器（能优雅容错非 JSON 行，不崩溃）。
  - Windows 进程树强停函数 `killProcessTree(pid)`（使用 `taskkill /PID <pid> /T /F`，并在非 Windows 环境优雅回退）。
- `src/adapters/agy.mjs`：`AgyAdapter`
  - 启动前请先用极简真实测试命令确认本机 `agy -p --output-format stream-json` 的实际 JSONL 事件结构与字段名（可用 `--model flash_lite` 测一条极短回复，确认 `session_id`/conversation ID、文本、思考、工具调用、最终结果的准确字段）。
  - 支持参数：`--print`、`--output-format stream-json`、`--resume <session_id>`（已有会话时）、`--model`、`--effort`、`--mode` / `--sandbox` / `--dangerously-skip-permissions`（映射统一 `permission_mode`）、`--add-dir`、`--project`；并确保在目标 `cwd` 下运行。
  - 通过 stdin 传递 prompt（或经实测确认最可靠的方式）避免 Windows 命令行长度和特殊字符问题。
- `src/adapters/codex.mjs`：`CodexAdapter`
  - 启动前请先用极简真实命令核对本机 `codex exec --json` 及 `codex exec resume <id> --json` 的实际 JSONL 事件字段（提取 `thread_id`/`session_id`、文本、思考、工具执行、错误/额度耗尽提示）。
  - 首次运行：`codex exec --json --skip-git-repo-check -C <cwd> ... -`（prompt 从 stdin 传入）。
  - 续接运行：`codex exec resume <session_id> --json --skip-git-repo-check ... -`（注意检查 `codex exec resume` 支持的参数，通过 `-c` 传入 `model_reasoning_effort`、`service_tier`、`sandbox_mode`、`approval_policy`，确保不会因为传了不支持的短参数报错！）。
  - 映射统一 `permission_mode`：`readonly` -> `sandbox_mode="read-only"`、`workspace` -> `sandbox_mode="workspace-write"`、`auto`/`full` -> `sandbox_mode="danger-full-access"` 与 `approval_policy="never"`。
- `src/adapters/index.mjs`：适配器工厂，支持按 `engine` 获取适配器，并允许测试注入 mock 适配器。
- `src/scheduler.mjs`：`AgentScheduler`
  - 维护运行中进程表 `activeRuns`（单 agent 严格互斥锁：正在 `running` 时默认拒绝并发派发并返回 `409 BUSY`，同时支持可选 `queue: true` 入队，本轮结束后自动消费下一条）。
  - 支持 `sendTask(agentId, prompt, options)`、`stopAgent(agentId)`、`getActiveState()`。
  - 实时广播事件到所有订阅者（供 SSE 推送），同时将结构化事件写入 `events` 表、原始行写入 `data/logs/<runId>.jsonl`。
  - 预留 `onRunFinished(handler)` 钩子（供阶段 2 回调唤醒总经理使用）。
  - 服务启动时自动将上次异常退出残留的 `running` 状态标记为 `failed`（原因：`interrupted_by_restart`），并将对应 agent 恢复为 `idle`，防止假死。
- `src/server.mjs`：
  - 默认监听 `127.0.0.1:18800`（支持 `PORT` / `HOST` 环境变量覆盖）。
  - 启动时若数据库中没有 `gm` 角色，自动创建一个默认置顶的 `总经理` agent（`role: "gm"`, `engine: "agy"`, `cwd: "D:\\agent-hub"`, `permission_mode: "workspace"`，用户随时可在网页里修改其引擎/模型/目录）。
  - REST API：
    - `GET /api/health`
    - `GET /api/agents`（支持 `?includeArchived=1`）
    - `POST /api/agents`（创建角色，校验 `cwd` 存在）
    - `PATCH /api/agents/:id`（修改名称、模型、思考强度、service_tier、权限档位、cwd、置顶、归档、重置 session）
    - `DELETE /api/agents/:id`（空闲时删除）
    - `GET /api/agents/:id/runs`（历史轮次）
    - `GET /api/runs/:runId/events`（单轮事件回放）
    - `POST /api/agents/:id/send`（发消息，支持 `idempotencyKey`、`queue`）
    - `POST /api/agents/:id/stop`（强停当前运行轮）
    - `GET /api/events`（全局 SSE 实时事件流，支持 `?agentId=...` 过滤，带心跳）
  - 静态托管 `src/public/`。
- `src/public/`（`index.html`, `style.css`, `app.js`）：
  - 简洁直观、响应迅速的暗色控制台（纯原生 HTML/CSS/JS，无外部 CDN 依赖，本地离线可用）：
    - 左侧栏：置顶的“总经理”卡片 + “部门经理/员工”列表（显示状态灯、引擎徽章、模型、目录缩写）+ “新建角色”弹窗按钮。
    - 主对话区：选中角色的完整对话历史 + 实时流式输出（思考过程与工具调用可折叠查看，最终回复清晰排版）+ 底部输入框（Ctrl+Enter 发送、运行中显示红色“停止”按钮、可勾选忙时排队）。
    - 顶部快捷配置条：一键切换当前角色的模型、思考强度（`low`/`medium`/`high`/`xhigh`/`max`）、速度档位、权限模式，以及查看/复制 `session_id`、重置会话。
- `README.md`：简洁说明启动命令、端口、如何新增角色、以及各引擎配置说明。

## 2. 必须完成的测试与验证
1. 编写完整的 `node:test` 测试：
   - `tests/db.test.mjs`：建表、CRUD、重启恢复异常 `running` 状态、幂等键。
   - `tests/adapters.test.mjs`：验证 `agy` 和 `codex` 的命令参数拼接（首次/续接/各权限档位）及基于**实测抓取样本**的 JSONL 事件解析（含 `session_id` 提取、文本拼接、工具事件、错误处理）。
   - `tests/scheduler.test.mjs`：用轻量 mock 子进程测试完整调度生命周期——正常完成、流式事件持久化、忙时拒绝（409 BUSY）、忙时入队顺序执行、进程树强停（`stopped`）、HTTP + SSE 接口端到端验证。
2. 运行 `npm test` 全部通过。
3. 启动服务，分别对 `agy` 和 `codex` 各跑通一次极简真实对话 + 续接验证（验证 `session_id` 成功回填且第二轮记得第一轮内容），验证后关闭测试服务并清理临时测试数据（不残留脏数据到默认 DB）。

## 3. 边界约束
- 禁止修改 `<project-root>` 以外的现有项目文件或系统全局配置（`~/.codex/config.toml` 等）。
- 仅使用 Node.js 22 内置模块，不引入庞大的 `node_modules`。
- 完成后在最终回复中清晰列出：新建/修改文件清单、CLI 实测事件结构发现、`npm test` 结果、以及真实 `agy`/`codex` 联调验证结果。
