# Agent Hub Phase 9 后端任务清单（平台基本配置 + CLI 引擎版本检查与一键升级）

目标：为 `<project-root>` 新增「平台设置」和「各原生 CLI 版本检查与一键升级」后端能力及单元测试。

**严格约束**：
- **零第三方依赖**（纯 Node.js 22 ESM）。
- **严禁修改 `src/public/*` 下任何前端文件**（前端弹窗由主控亲自设计实现）。
- **严禁在测试中真实升级或修改本机已安装的 CLI 或全局配置**（测试必须使用注入的 mock runner/checker）。

---

## 1. 平台配置持久化与热生效（`src/db.mjs`, `src/notifier.mjs`, `src/server.mjs`）

### 1.1 `src/db.mjs`
- 初始化建表 `settings`：
  ```sql
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  ```
- 新增方法：
  - `getSettings()`：返回键值对对象 `{ [key]: JSON.parse(value) }`。
  - `setSettings(patch)`（在 `transaction` 中）：对每个 `value !== undefined` 的键执行 `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`；返回最新的 `getSettings()`。

### 1.2 支持的平台基本配置项
- `max_chain_depth`：非负整数 `0 ~ 30`，默认读取 `maxChainDepth` 构造参数或 `AGENT_HUB_MAX_CHAIN_DEPTH` 或 `6`。
- `idle_session_minutes`：整数 `1 ~ 120`，默认 `10`（控制 `CodexAppServerAdapter` 与 `AgyAcpAdapter` 的 `idleTimeoutMs = minutes * 60 * 1000`）。
- `default_cwd`：字符串，须为本机存在的绝对目录路径（默认 `createHubServer` 的 `defaultCwd`）。
- `wecom_webhook`：`string | null`（空字符串视为 `null`），非空时校验必须为 `http://` 或 `https://` URL，默认回退环境变量 `AGENT_HUB_WECOM_WEBHOOK`（支持明文返回和保存，方便本地开发者使用）。

### 1.3 热生效联动
- 服务启动时从 `db.getSettings()` 加载已有配置覆盖默认值，同步应用到 `coordinator.maxChainDepth`、交互式适配器 `idleTimeoutMs` 与动态企微通知器。
- `PATCH /api/settings` 保存后**立刻热生效**（无需重启服务）：
  - 更新 `coordinator.maxChainDepth`。
  - 更新已创建交互式适配器的 `idleTimeoutMs`（提供 `scheduler.setIdleTimeoutMs(ms)` 或在 `server.mjs` 直接设置给 `getAdapter` 实例）。
  - 更新企微通知器使用的 webhook URL（`src/notifier.mjs` 可支持传入 `getWebhook` 函数或支持 `sendWecomTest(webhook, { fetch })`）。
- 新增接口：
  - `GET /api/settings`：返回 `{ settings: { max_chain_depth, idle_session_minutes, default_cwd, wecom_webhook }, runtime: { nodeVersion: process.version, platform: process.platform, dataDir, port } }`。
  - `PATCH /api/settings`：校验局部字段，保存并热生效，返回更新后的 `GET /api/settings` 结构。
  - `POST /api/settings/test-wecom`：允许传入可选 `{ webhook }`（未传则取当前配置的 `wecom_webhook`），若为空返回 `400 INVALID_INPUT`；调用企微通知器发送一条测试消息（如 `【Agent Hub】测试通知发送成功`），成功返回 `200 { ok: true }`，失败返回 `502 { error: 'WECOM_FAILED', message }`。

---

## 2. CLI 版本检查与一键升级模块（新建 `src/cli-manager.mjs`）

涵盖 4 个本地原生引擎：`agy`、`codex`、`claude`、`opencode`：
- 元数据定义：
  - `agy`：`{ command: 'agy', npmPackage: null, nativeUpgradeArgs: ['update'], label: 'Antigravity CLI (agy)' }`
  - `codex`：`{ command: 'codex', npmPackage: '@openai/codex', nativeUpgradeArgs: ['update'], label: 'OpenAI Codex CLI' }`
  - `claude`：`{ command: 'claude', npmPackage: '@anthropic-ai/claude-code', nativeUpgradeArgs: ['update'], label: 'Claude Code CLI' }`
  - `opencode`：`{ command: 'opencode', npmPackage: 'opencode-ai', nativeUpgradeArgs: ['upgrade'], label: 'OpenCode CLI' }`

### 2.1 工具函数（全部导出便于单测）
- `parseSemver(text)`：从任意 `--version` 输出（如 `1.5.18`、`codex-cli 0.172.0`、`2.1.332 (Claude Code)`、`v1.19.5`）提取首个 `X.Y.Z`（可选 `-prerelease`）版本号；提取不到返回 `null`。
- `compareSemver(a, b)`：严格按主/次/修订号比较两个版本，返回 `-1 / 0 / 1`（预发布版本低于同数字正式版）；任一无效返回 `null`。
- `detectInstallMethod(binaryPath, npmPackage)`：若 `npmPackage` 非空且 `binaryPath` 路径包含 `npm`（例如 `\npm\`、`/npm/`、`node_modules` 或 `.cmd`/`.ps1` 位于 npm 全局目录），返回 `'npm'`，否则返回 `'native'`。
- `buildUpgradeCommand(engine, installMethod)`：
  - 当 `installMethod === 'npm'` 且有 `npmPackage` 时：`{ command: 'npm', args: ['install', '-g', npmPackage + '@latest'] }`。
  - 否则：`{ command: meta.command, args: meta.nativeUpgradeArgs }`。

### 2.2 `createCliManager({ runCommand, resolveBinary, cacheTtlMs = 5 * 60 * 1000, onBeforeUpgrade, onAfterUpgrade } = {})`
- 默认 `resolveBinary(cmd)`：Windows 用 `where.exe <cmd>`，Unix 用 `which <cmd>`，取首个存在的路径；未安装返回 `null`。
- 默认 `runCommand(command, args, { timeoutMs })`：复用 `src/adapters/process-utils.mjs` 的安全跨平台子进程启动方式（Windows `.cmd` / `npm` 安全执行，无 shell 注入），收集 stdout + stderr（截断保留最后 4000 字符），超时自动 `killProcessTree`。
- `checkAll({ refresh = false } = {})`：
  - 若缓存未过期且 `!refresh`，返回缓存结果（并附上实时 `upgrading` 状态）。
  - 否则并发检查全部 4 个引擎：
    1. 解析 `binaryPath`；未安装则 `installed: false, currentVersion: null`。
    2. 已安装时运行 `<cmd> --version` 提取 `currentVersion`。
    3. 对有 `npmPackage` 的引擎，运行 `npm view <npmPackage> version` 提取 `latestVersion`（失败时记 `checkError`，不影响其他字段）。
    4. 计算 `hasUpdate = Boolean(currentVersion && latestVersion && compareSemver(currentVersion, latestVersion) < 0)`。
    5. `canCheckLatest = Boolean(meta.npmPackage)`，`canUpgrade = installed`（对未安装的 npm 引擎其实也可以显示“未安装”，默认只对已安装允许升级，或提示安装命令）。
- `upgrade(engine)`：
  - 校验 `engine` 属于 `['agy', 'codex', 'claude', 'opencode']`（否则 `400 INVALID_INPUT`）。
  - 同一引擎正在升级时抛 `409 BUSY`（`'该引擎正在升级中，请稍候'`）。
  - 先调用 `await onBeforeUpgrade?.(engine)`（在 `server.mjs` 里负责校验该引擎当前无运行中任务，否则抛 `409 BUSY`，并调用 `await scheduler.evictEngineSessions(engine)` 释放所有空闲常驻进程，防止 Windows 文件锁 `EBUSY`！）。
  - 执行 `buildUpgradeCommand(engine, installMethod)`（升级超时设 `180000` ms，3 分钟足够 npm 下载安装）。
  - 执行完毕后立即重新检测该引擎的最新本地状态（更新缓存），若升级成功调用 `await onAfterUpgrade?.(engine)`（刷新 `engineOptions(true)` 模型目录）。
  - 返回 `{ engine, ok, beforeVersion, afterVersion, upgraded: Boolean(beforeVersion && afterVersion && beforeVersion !== afterVersion), command, output, status }`（若升级命令非 0 退出，`ok: false` 仍返回 200 带完整 `output` 和 `error`，让前端能清晰展示失败日志；前置校验冲突如正在运行任务则抛 `409 BUSY`）。

---

## 3. Scheduler 与 Server 接线

### 3.1 `src/scheduler.mjs`
- 新增 `hasActiveEngine(engine)`：判断 `this.activeRuns` 中是否存在 `agent.engine === engine` 的活跃任务。
- 新增 `async evictEngineSessions(engine)`：对 `this.db.listAgents(true).filter(a => a.engine === engine)` 逐一调用 `this.evictSession(agent.id)`。
- 新增 `setIdleTimeoutMs(ms)`：同步更新已注册交互式适配器的 `idleTimeoutMs`。

### 3.2 `src/server.mjs`
- `createHubServer` 接收可选注入 `{ cliManager, fetchImpl }`（方便单测隔离，默认用真实 `createCliManager()`）。
- 注册路由：
  - `GET /api/settings`
  - `PATCH /api/settings`
  - `POST /api/settings/test-wecom`
  - `GET /api/engines/versions`（支持 `?refresh=1`）
  - `POST /api/engines/:engine/upgrade`

---

## 4. 单元测试（`tests/phase9-settings.test.mjs`）

新建 `tests/phase9-settings.test.mjs` 全面覆盖：
1. `parseSemver` & `compareSemver`：覆盖 `1.5.18`、`codex-cli 0.172.0`、`2.1.332 (Claude Code)`、`v1.19.6`、预发布版本比较与非法输入。
2. `GET / PATCH /api/settings`：默认值读取、修改持久化（重启打开同一 SQLite 仍保留）、热生效验证（修改 `max_chain_depth` 立刻改变 `coordinator.maxChainDepth`、修改 `idle_session_minutes` 更新交互适配器、修改 `wecom_webhook` 并通过 `POST /api/settings/test-wecom` 触发 mock fetch 验证）、非法输入校验（目录不存在、链深越界、非 http/https webhook 返回 `400`）。
3. `GET /api/engines/versions`：mock 检查返回 4 个引擎版本状态（含 `hasUpdate: true`、`hasUpdate: false`、`agy` 无 npm 包标记、npm 查询失败降级不崩溃、`?refresh=1` 绕过缓存）。
4. `POST /api/engines/:engine/upgrade`：
   - 正常升级流程：升级前自动驱逐该引擎空闲常驻会话、执行正确升级命令（npm 包走 `npm install -g <pkg>@latest`，原生二进制走 `<cli> update`）、升级后刷新版本并返回 `beforeVersion -> afterVersion`、`upgraded: true` 与日志输出；
   - 并发/忙碌保护：该引擎有任务运行中拒绝升级返回 `409 BUSY`；同一引擎重复触发升级返回 `409 BUSY`；未知引擎返回 `400`。

完成后运行 `npm test` 确保全部测试通过（原有 109 个 + Phase 9 新增用例），且 `src/public/*` 零改动。
