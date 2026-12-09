# OrgDeck

<p align="center">
  <a href="./README.md">English</a> | <strong>简体中文</strong>
</p>

**OrgDeck** 是一个零第三方依赖（纯 Node.js 22 ESM + 内置 `node:sqlite`）的本地多 CLI 虚拟 AI 公司编排指挥台，以无限画布组织树（**总经理 → 项目主管 → 员工**）统一调度各厂商原生 Agent CLI：

- **Agy**（常驻双向交互式 `agy acp`）
- **Codex**（常驻双向交互式 `codex app-server --stdio`，默认零污染瘦身屏蔽桌面插件与多余 MCP，保留 Gmail/Stripe 等云端连接器）
- **Claude Code**（常驻交互式流式 JSON，支持原生图片输入与实时权限审批路由）
- **OpenCode**（本机 `opencode run`）
- **OpenCode SSH**（免本机代码同步，通过 SSH 编排远端服务器上的 `opencode`）

---

## 核心特性

1. **无限组织树画布 & 实时流光协作**
   - 缩放/平移、自动排版、拖拽端口改挂上下级、节点搜索（`Ctrl+K`）、全局急停、多模态图片/文件附件粘贴拖拽，以及针对历史消息的引用回复。
2. **上级全权管下级（内置原生 MCP `agent_hub`）**
   - 总经理与项目主管可直接创建/配置/删停下属、派发任务、读写运行日志、管理定时任务与触发压缩换班；下属完成后自动回调汇报上级，并内置链深熔断。
3. **运行中交互与逐级审批（员工 → 主管 → 总经理 → 人工老板）**
   - Agy / Codex / Claude Code 的命令审批、文件改动审批、提权审批、外部连接器授权、Agent 主动提问均支持运行中实时暂停与回复，并支持运行中途 `插话纠偏`（`steer`）。
   - 审批默认沿直属汇报线逐级审理（审批任务自动插队到上级队首、失败/忘批零等待自动升级、支持可选排队超时升级与人工随时越级直批）；仅真正升级到人工的审批才触发顶栏红点与桌面提醒。
4. **上下文保鲜与工作交接换班（Handoff）**
   - 追踪单会话真实输入水位（`session_input_tokens` / `session_turns`），支持手动一键「换班」与来新延续任务时的懒自动换班（写《工作交接单》→ 清空重置 → 新会话首轮无缝注入，可随时在界面查看/修订）。
   - `send_task` 支持 4 种模式：`continue` / `handoff` / `fresh` / `ephemeral`；定时任务与逐级审批默认走独立临时会话（`ephemeral`），不污染主线且审批时支持按原线程 `runId` 按需回查。
5. **平台设置与原生 CLI 版本升级器**
   - SQLite 持久化热生效配置（链深上限、空闲会话回收、审批排队超时升级、自动换班阈值、默认工作目录）；
   - 自动检查本机各原生 CLI 版本并支持安全一键升级（升级前暂停对应引擎调度并释放空闲进程）。

---

## 快速开始

需要 **Node.js 22.15+** 以及本机已安装的至少一种原生 Agent CLI。零第三方依赖，无需执行 `npm install`：

```bash
git clone https://github.com/gyyxs88/orgdeck.git
cd orgdeck
npm start
```

启动后在浏览器打开 `http://127.0.0.1:18800` 即可使用。

---

## 开发与正式部署规范（Windows）

推荐将 **开发目录** 与 **正式部署目录** 严格隔离：

| 环境 | 默认目录 | 端口 | 数据目录 | 启动方式 |
| :--- | :--- | :--- | :--- | :--- |
| **开发 / 排障** | `<dev-dir>`（当前仓库） | `18801` | `<dev-dir>/data` | `npm run dev` |
| **正式运行（示例）** | `D:\orgdeck`（可通过 `-TargetDir` 自定义） | `18800` | `<target-dir>/data` | 双击 `Start-OrgDeck.cmd` |

### 日常开发与测试

```powershell
# 开发模式（默认监听 http://127.0.0.1:18801，不与正式版冲突）
npm run dev

# 全量离线自动化测试（零外部网络依赖）
npm test
```

### 一键发布到正式目录

开发目录改完代码并提交后，执行发布脚本：

```powershell
.\scripts\deploy.ps1
```

脚本会自动完成 6 步：
1. 运行 `npm test`（全量通过才放行）；
2. 探测正式环境 `/api/health`，若此刻有 Agent 正在执行任务默认拦截，防止腰斩线上任务（强制发布可加 `-Force`）；
3. 自动备份正式库 `hub.sqlite` 到 `<target-dir>\backups\`（滚动保留最近 10 份）；
4. 优雅停止旧正式进程；
5. 仅同步运行所需代码文件（绝不覆盖 `data/`、`backups/`、`config.cmd`），并写入 `VERSION.json` 记录发布版本与 Git Commit；
6. 自动拉起正式服务并校验 `/api/health` 正常就绪。

### 正式环境启停与自定义配置

- 启动正式版：双击 `<target-dir>\Start-OrgDeck.cmd`（自动检测端口并打开浏览器）。
- 停止正式版：双击 `<target-dir>\Stop-OrgDeck.cmd`。
- 可选本地环境覆盖：在正式目录新建 `config.cmd`（不进 Git、发版不覆盖），例如自定义 `PORT` 或 `AGENT_HUB_DATA_DIR`。

---

## 安全与隐私说明

- 默认仅监听本机回环地址 `127.0.0.1` 并校验 `Host` / `Origin`。
- **信任边界声明**：OrgDeck 定位为**单用户本机桌面工作台**——来自 `127.0.0.1` 直连的普通控制台接口默认免登录（方便本地浏览器直接使用），而远程访问（反向隧道 / Tailscale Serve）强制经由飞书验证码或备用密码登录，自动审批规则管理接口额外要求独立管理员凭证 `X-OrgDeck-Admin-Token`。请勿在未做 OS 用户或容器隔离的环境中运行不可信的多租户 Agent。
- 运行时数据库（`data/`）、备份（`backups/`）、本地环境配置（`.env` / `config.cmd`）与本地协作规范（`AGENTS.md`）均已加入 `.gitignore`，严禁提交至 Git 仓库。

---

## 开源协议

[MIT](./LICENSE)
