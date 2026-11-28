# Audit Fix Shard B — 数据库、Cron、CLI 升级器与企微通知器

**严格文件边界（你只能修改以下文件，绝不碰其他文件，避免与并行 Agent 冲突）**：
- `src/db.mjs`
- `src/cron.mjs`
- `src/cli-manager.mjs`
- `src/notifier.mjs`
- 新建测试：`tests/phase10-core-audit.test.mjs`（**不要改动其他已有测试文件**）

**严禁修改 `src/public/*`、本机全局 CLI 配置，不要新增第三方依赖。**

---

## 修复项清单

1. **`src/db.mjs`**：
   - 构造函数中在 `PRAGMA journal_mode = WAL;` 后追加 `PRAGMA busy_timeout = 5000;`。
   - 修复 `deleteAgent(id)` 孤悬引用：在 `this.transaction(...)` 中先清理所有引用该角色的字段：
     - `UPDATE agents SET parent_agent_id = NULL WHERE parent_agent_id = ?`
     - `UPDATE agents SET auto_report_to = NULL WHERE auto_report_to = ?`
     - 再执行 `DELETE FROM agents WHERE id = ?`，返回是否删除成功（`changes > 0`）。

2. **`src/cron.mjs`**：
   - 新增重入保护（`#ticking = false`），防止两次 `tick()` 并发重叠执行。
   - 单条定时任务异常隔离：在 `tick()` 循环内部，将每条 schedule 的 `next_run_at` 检查、`parseCron(schedule.cron_expr)`、`nextRun(...)` 和 `sendTask(...)` 全部包裹在单条 `try/catch` 内。若某条记录的 `cron_expr` 或 `next_run_at` 损坏，记录 `last_error` 到该条记录并继续执行后续其他定时任务，绝不中断整个循环。

3. **`src/cli-manager.mjs`**：
   - 修复 Windows `findBinary`：
     - 使用 `statSync(p, { throwIfNoEntry: false })?.isFile()` 过滤掉同名文件夹；
     - 在 Windows (`process.platform === 'win32'`) 上按扩展名优先级选取真正的可执行文件（`.exe` > `.cmd` > `.bat` > `.com`，最后才回退无扩展名文件），避免 `where.exe` 优先命中 npm 目录下的无扩展名 bash 包装文件。
   - 新增 `isUpgrading(engine)` 方法并随 `createCliManager()` 导出返回 `{ checkAll, upgrade, isUpgrading }`。
   - 修复 `checkAll` 升级期文件锁隐患：当 `upgrading.has(engine)` 为 true 且尚无缓存结果时，**不要**再 `spawn` `<cmd> --version`，直接返回一个安全的 `{ engine, label, command, npmPackage, binaryPath: null, installed: true, currentVersion: null, latestVersion: null, installMethod: null, hasUpdate: false, canCheckLatest: Boolean(npmPackage), canUpgrade: true, checkError: null, upgrading: true }` 占位结果！

4. **`src/notifier.mjs`**：
   - 在 `interactionLabels` 中补齐 `acp_permission: 'Agy 工具权限审批'`。
   - **修复企微 Webhook SSRF 校验**：
     - 先读取 `tests/notifier.test.mjs` 和 `tests/phase9-settings.test.mjs` 确认现有测试传入的 webhook URL 形态！
     - 在 `parseWecomWebhook(url, { allowAnyHost = false } = {})`（保持兼容已有测试）：
       - 强制 `parsed.protocol === 'https:'`（禁止 `http://` 内网明文探测！注意先核对 `tests/phase9-settings.test.mjs` 是否用了 `http://127.0.0.1` 或 `https://`；若 `phase9-settings.test.mjs` 传了 `http://` 测试 URL，请看清楚——`phase9-settings.test.mjs` 实际上是注入了 `fetchImpl` mock 还是传了 `https://qyapi.weixin.qq.com/...`？务必先读一遍 `tests/notifier.test.mjs` 和 `tests/phase9-settings.test.mjs` 再写校验，确保**零破坏现有测试**同时默认拦截 `http://` 和非 `qyapi.weixin.qq.com` 域名，并允许 `AGENT_HUB_WECOM_ALLOW_HOSTS` 环境变量配置自定义企微代理白名单！）。

5. **单元测试（`tests/phase10-core-audit.test.mjs`）**：
   - 覆盖 `deleteAgent` 清理孤悬 `parent_agent_id`/`auto_report_to`；
   - 覆盖 `cron.tick()` 损坏表达式异常隔离 + 并发重入保护；
   - 覆盖 `cli-manager` 升级中 `checkAll` 不触发子进程探测、`isUpgrading()` 及 Windows 可执行文件优先选择逻辑；
   - 覆盖 `notifier` 的 `acp_permission` 文案与 SSRF 域名/协议校验。
   - 完成后运行 `node --test tests/db.test.mjs tests/notifier.test.mjs tests/phase5.test.mjs tests/phase10-core-audit.test.mjs` 验证全部通过！
