# 阶段 3 开发任务书（补齐 `claude` / `opencode` / `opencode-ssh` 引擎 + 可选企微通知）

阶段 1、阶段 2 及无限画布前端重做已全部通过验收（35/35 测试通过）。请继续在 `<project-root>` 上完成阶段 3，严格遵守**零第三方重型依赖（仅 Node 22 原生内置模块）、简洁清晰、不修改用户全局配置**的原则。

> **重要前端边界约束**：`src/public/index.html`、`src/public/style.css`、`src/public/canvas.js` 已完成无限画布重设计。**请勿改动 `style.css` 和 `canvas.js` 的视觉样式与排版结构**（视觉微调将由监督方亲自处理）；仅需完成全部后端模块、测试及 `app.js`/`index.html` 中必需的引擎枚举与 SSH 字段表单数据接入（保持现有 CSS class 与风格一致）。

## 1. 新增 3 个引擎适配器（`src/adapters/`）

请更新 `src/adapters/index.mjs`、`src/server.mjs`、`src/mcp-server.mjs`、`src/coordinator.mjs` 中允许的引擎列表为：`['agy', 'codex', 'claude', 'opencode', 'opencode-ssh']`。

### A. `src/adapters/claude.mjs`（`ClaudeAdapter`）
- 实现前先用极简真实命令抓包确认本机 `claude --print --output-format stream-json --verbose`（及 `--resume`）的实际 JSONL 事件结构与字段名（提取 `session_id`、文本/思考、工具调用、最终回复、错误信息），并将脱敏样本存入 `tests/fixtures/claude.jsonl`。
- **核心参数映射**：
  - 基础：`--print`、`--output-format stream-json`、`--verbose`
  - 续接：有 `agent.session_id` 时加 `--resume <session_id>`
  - 模型与思考强度：`--model <model>`、`--effort <effort>`
  - 权限映射：
    - `readonly` → `--permission-mode plan`
    - `workspace` → `--permission-mode acceptEdits`
    - `auto` → `--permission-mode auto`
    - `full` → `--dangerously-skip-permissions`
  - **零污染单轮 MCP 注入**（当 `agent.role` 为 `gm` 或 `manager` 且有 `hubContext`）：
    - 在临时目录生成仅含 `agent_hub` 的 MCP JSON 配置文件（通过子进程环境变量透传 `AGENT_HUB_*`，明文 token 不写进 JSON 文件！），通过 `--mcp-config <tempFile>` 加载，并用 `--allowedTools mcp__agent_hub__*` 放行 `agent_hub` 工具，进程关闭或启动失败时立即清理临时目录。
  - **图片多模态支持**：实测确认 `claude` 最稳的传图方式（如 `--input-format stream-json` 原生 image content block，或 `--add-dir <uploadsDir>` + prompt 精确绝对路径指导读取），保证本机真实看图测试通过。
  - 注意 Windows 下解析 npm `claude.cmd` shim（复用 `process-utils.mjs`），通过 stdin 传入 prompt，避免命令行长度和引号问题。

### B. `src/adapters/opencode.mjs`（`OpenCodeAdapter`）
- 实现前先用极简真实命令抓包确认本机 `opencode run --format json`（及 `-s <session>` 续接）的实际 JSONL 事件结构（提取 `sessionID` / `session_id`、文本、思考、工具调用、结束/错误事件），并将脱敏样本存入 `tests/fixtures/opencode.jsonl`。
- **核心参数映射**：
  - 基础：`opencode run --format json --dir <agent.cwd>`
  - 续接：有 `agent.session_id` 时加 `-s <session_id>`
  - 模型与强度：`-m <model>`、`--variant <effort>`
  - 权限映射：`auto` / `full` 时加 `--auto`；`readonly` / `workspace` 不加 `--auto`（或按实测支持的权限方式安全处理）。
  - 图片附件：使用原生 `-f <imagePath>`（可重复）传入每张图片绝对路径（实测核验）。
  - **零污染单轮 MCP 注入**（当 `agent.role` 为 `gm` 或 `manager` 且有 `hubContext`）：实测核实本机 `opencode` 是否支持 `OPENCODE_CONFIG_CONTENT` 环境变量临时注册 `agent_hub` stdio MCP；若实测可用则接入，若当前 CLI 版本不支持单次隔离注入，则清晰记录在 `README.md` 并建议 `opencode` 主要作为执行员工/项目主管使用，不修改用户全局 `~/.config/opencode/`。
  - Prompt 从参数或 stdin 传入（务必实测 Windows 中文、换行、特殊字符不乱码不截断）。

### C. `src/adapters/opencode-ssh.mjs`（`OpenCodeSshAdapter`，复用 `opencode.mjs` 的 JSONL 解析器）
- 用于在已配置本机 SSH 别名的远端 Linux 主机上运行原生 `opencode run --format json`，无缝承接远端开发任务并自动回调唤醒本机总经理/项目主管。
- 从 `extra_config_json` 读取：
  - `sshHost`（必填，仅允许安全主机别名字符 `/^[a-zA-Z0-9._-]+$/`，防止 SSH 参数注入）
  - `remoteBin`（可选，默认 `opencode`，校验无空白/shell 危险字符）
- **路径校验调整（`src/server.mjs`）**：
  - 当 `engine === 'opencode-ssh'` 时，`cwd` 必须是 POSIX 绝对路径（以 `/` 开头、不含 `\0`/换行），**不做本机 `statSync` 检查**，并强制校验 `extra_config_json.sshHost` 合法。
  - 角色设置为 `opencode-ssh` 时不支持本机图片附件或给出清晰 `400` 提示（避免把本机路径当远端路径传过去）。
- 命令构造：使用 `ssh -o BatchMode=yes -o ConnectTimeout=15 -- <sshHost> <safeRemoteShellCommand>`，严格单引号转义远端参数，通过 stdin 传递 prompt 给远端 `opencode run --format json`，流式回传 JSONL 事件到平台。

## 2. 引擎模型列表发现扩展（`src/engine-options.mjs`）
扩展 `GET /api/engines/options` 返回 5 个引擎的真实选项：
- `claude`：提供真实可用别名/模型列表（如 `sonnet`、`opus`、`haiku` 及本机已有配置中的模型）、`efforts: ['low','medium','high','xhigh','max']`、`supportsServiceTier: false`。
- `opencode` & `opencode-ssh`：通过运行 `opencode models`（超时保护 8s，失败降级兜底）动态解析 `<provider/model>` 列表，把 `opencode-go/deepseek-v4.1-flash`、`opencode-go/deepseek-v4-pro`、`opencode-go/kimi-k3.1-pro`、`opencode-go/mimo-v2.6-pro` 等常用主力模型排在前面；`efforts: ['low','medium','high','max']`、`supportsServiceTier: false`。

## 3. 可选企业微信通知模块（`src/notifier.mjs`）
- 零外部依赖，使用 Node 22 内置 `fetch`。
- 仅当环境变量 `AGENT_HUB_WECOM_WEBHOOK` 非空（且为合法 `https://` URL）时启用。
- 监听 `scheduler.onRunFinished(run)` 与链深熔断告警：当角色完成、失败或熔断时，异步发送一条精简 Markdown 通知（角色名、引擎、终态、耗时、摘要/错误），带 8 秒超时，任何网络异常仅 `console.error` 不影响主调度。

## 4. 最小前端表单数据接入（`src/public/index.html` & `src/public/app.js`）
- 在新建/编辑角色弹窗的 `engine` 下拉增加 `claude`、`opencode`、`opencode-ssh` 三个选项。
- 当弹窗中选择 `engine === 'opencode-ssh'` 时，动态显示“SSH 主机别名 (`sshHost`)”和“远端命令路径 (`remoteBin`，可选默认 `opencode`)”输入框，并隐藏/禁用本机“系统选择/浏览目录”按钮、把工作目录占位符切换为 `/home/user/project`；提交时安全组装进 `extra_config_json`。
- 同步支持 `create_agent` / `update_agent` MCP 工具传入 `extra_config_json`（如 `sshHost`），让总经理也能直接创建远端 `opencode-ssh` 员工！

## 5. 必须完成的测试与验证
1. 补充完整单元测试并通过 `npm test`：
   - `tests/phase3-adapters.test.mjs`：覆盖 `ClaudeAdapter`、`OpenCodeAdapter`、`OpenCodeSshAdapter` 的参数构建、权限映射、安全校验（SSH 注入拦截、POSIX 路径校验、远程图片拦截）、基于**实测抓包样本**的 JSONL 解析、以及临时 MCP 清理。
   - `tests/notifier.test.mjs`：用本地 mock HTTP 服务测试企业微信通知触发、熔断告警发送、未配置时静默跳过、以及失败不阻塞调度。
   - `tests/ux.test.mjs` 补充测试 `claude` 与 `opencode` 的模型发现解析与降级兜底。
2. **真实本机 CLI 联调验收**（使用临时 `dataDir` 和临时目录，验完关闭并清理，不碰用户全局配置）：
   - 对本机 `opencode`（可使用免费的 `opencode/deepseek-v4.1-flash-free` 或 `opencode-go/deepseek-v4.1-flash`）完成首轮 + 续接真实对话验证（验证 `session_id` 回填且第二轮记得第一轮内容）。
   - 对本机 `claude` 完成首轮 + 续接真实对话验证（如本机 `claude` 当前未登录或无额度，则如实记录真实错误信息，不伪造通过，并在测试中完整覆盖抓包/mock 链路）。
3. 更新 `README.md` 补充这 3 个引擎及 `AGENT_HUB_WECOM_WEBHOOK` 配置说明。确认无临时文件残留、全局配置哈希未变。
