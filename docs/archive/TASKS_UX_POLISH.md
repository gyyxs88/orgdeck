# 体验优化任务书（模型/速度下拉、图片输入、目录选择器）

请基于当前 `<project-root>` 代码，解决用户反馈的 3 个直接体验问题。继续保持**零外部重型依赖（仅 Node 22 原生内置模块）、简洁清晰、不修改用户全局配置**。

## 问题 1：模型与速度档位不能选（改成真实可选下拉框）
1. **后端新增引擎候选项接口 `GET /api/engines/options`（支持 `?refresh=1` 强制刷新，默认内存缓存 5 分钟）**：
   - 返回每个引擎的真实可选配置：
     ```json
     {
       "agy": {
         "models": [{ "id": "gemini-4-neon-high", "label": "Gemini 4 Neon (High)" }, ...],
         "efforts": ["low", "medium", "high", "xhigh", "max"],
         "serviceTiers": [],
         "supportsServiceTier": false
       },
       "codex": {
         "models": [{ "id": "gpt-6.2-sol", "label": "gpt-6.2-sol" }, ...],
         "efforts": ["low", "medium", "high", "xhigh", "max"],
         "serviceTiers": [
           { "id": "fast", "label": "fast" },
           { "id": "ultrafast", "label": "ultrafast" }
         ],
         "supportsServiceTier": true
       }
     }
     ```
   - **`agy` 模型发现**：执行 `agy models` 解析 `<id>\t<label>`（超时保护如 8s；失败时优雅降级返回常用内置兜底列表，不影响页面加载）。
   - **`codex` 模型发现**：只读解析本机 `~/.codex/models_cache.json` 或 `~/.codex/opencodex-catalog.json`（优先将 `gpt-6.2-sol`、`gpt-6.1-sol`、`gpt-6.2-astra` 等主力模型排在前面；文件不存在时降级返回兜底列表）。
2. **前端改为直观的 `<select>` 下拉框**：
   - 顶部快捷配置条的 **模型 (`#model`)** 与 **速度档位 (`#service_tier`)** 全部改为真正的 `<select>` 下拉框（保留第一个选项“默认”）。
   - 切换不同角色或修改引擎时，模型下拉框自动切换到对应引擎的真实模型列表；如果当前角色已存的 `model` 不在列表中，自动动态补入一个临时选项避免丢失显示；模型旁可放一个轻量“刷新”小按钮（`?refresh=1`）。
   - **速度档位**：当角色引擎为 `codex` 时可下拉选择 `默认` / `fast` / `ultrafast`；当引擎为 `agy` 时下拉禁用并显示提示“仅 Codex 支持”，不再误导用户。
   - **新建/编辑角色弹窗**中也同步支持直接选模型、思考强度、速度档位、权限模式（切引擎时联动刷新模型和速度选项），不必建完后再去顶部改。

## 问题 2：输入框支持图片输入并真实传给 Agy / Codex
1. **图片上传与安全静态访问**：
   - 新增 `POST /api/uploads`：接收单张图片（支持 JSON base64 或二进制请求体，建议用 JSON `{ name, mime, dataBase64 }` 或 raw body + header，放宽该接口体积限制至 15 MiB）。严格校验允许的 MIME 类型（`image/png`, `image/jpeg`, `image/webp`, `image/gif`），保存到 `data/uploads/<uuid>.<ext>`，返回 `{ id, name, mime, size, path, url: "/api/uploads/<id>" }`。
   - 新增 `GET /api/uploads/:id`：校验安全文件名格式（防路径穿越），返回图片二进制流及正确 `Content-Type`。
2. **数据库与调度器支持附件**：
   - `runs` 表平滑增加兼容列 `attachments_json TEXT`（老数据库自动 `ALTER TABLE` 补列）。
   - `POST /api/agents/:id/send` 支持可选 `attachments: [{ id }]`（服务端校验附件 ID 存在且位于 `data/uploads/`，不允许前端随意伪造任意磁盘路径！）；允许**只发图片不填文字**（此时自动补默认简短提示或允许 `prompt` 为空当有图片时）。
   - 调度器将解析后的附件绝对路径列表随本轮传给适配器 `adapter.start(agent, prompt, { hubContext, attachments })`。
3. **适配器多模态透传（务必实测验证）**：
   - **Codex**：`codex exec` 与 `codex exec resume` 均支持 `-i <imagePath>`（可重复多次）。请实测确认首次和续接时 `-i` 传入本机测试图片能被 Codex 真实看懂。
   - **Agy**：实现前先用极简命令实测本机 `agy` 的 `stream-json` 是否支持原生图片块；如果原生支持则优先走原生格式，如果原生不支持（或只接受文本），则将 `data/uploads` 通过 `--add-dir` 挂载并在发给 `agy` 的内容中附带精确的本地图片绝对路径，提示模型直接读取该图片，实测确认 `agy` 能真实识别测试图片里的内容（例如纯色或简单文字/图案 PNG）。
4. **前端输入与历史展示**：
   - 支持 **3 种输入图片方式**：
     1. 输入框内 **`Ctrl+V` 直接粘贴截图/图片**
     2. **拖拽图片文件**到输入区（带拖拽高亮态）
     3. 点击输入区左下角的 **“📎 图片”** 按钮选择一张或多张图片
   - 输入框上方展示已附加图片的缩略图列表，每张带 `×` 移除按钮；发送后自动清空。
   - 对话历史区中，每轮用户消息下方展示该轮发送的图片缩略图，点击可新标签打开或弹窗查看大图。

## 问题 3：新建/编辑角色支持直接选择目录（不再只能手输）
1. **后端新增两个本地目录选择能力**：
   - `POST /api/fs/pick-directory`（可选 `{ initialDir }`）：在 Windows 上调用原生文件夹选择对话框（优先使用支持现代路径栏的 WinForms/COM 对话框，窗口置顶可见，不阻塞 Node 事件循环），用户取消返回 `{ cancelled: true }`，选中返回 `{ cancelled: false, path: "D:\\..." }`。
   - `GET /api/fs/list?path=...`：列出本机可用盘符（`path` 为空时，如 `C:\`, `D:\`）或指定目录下的直接子目录列表（含上级路径 `parent`，按名称排序，过滤不可读目录报错不崩），作为网页内嵌目录浏览器的稳定数据源。
2. **前端工作目录选择体验**：
   - 在新建/编辑角色弹窗的“工作目录”输入框旁边，提供 **“系统选择”**（调用原生 Windows 选文件夹框，一点即填）和 **“浏览目录”**（网页内直接点选盘符和文件夹，无需切出浏览器，即使系统弹窗被遮挡也能秒选）两个极简按钮，同时依然保留手动输入绝对路径的能力。

## 必须完成的测试与验证
1. 补充单元测试并通过 `npm test`：
   - 引擎模型列表解析与降级兜底测试（`agy models` 输出解析、`codex` catalog 解析）。
   - 图片上传 MIME/大小/路径穿越防护校验、`attachments` 传参校验与兼容迁移测试、`CodexAdapter`/`AgyAdapter` 带图片参数构建测试。
   - `GET /api/fs/list` 目录枚举边界测试。
2. **真实端到端联调验收**（用临时 `dataDir` 和代码生成的简单测试 PNG 图片，验完关闭并清理）：
   - 分别给 `codex` 和 `agy` 发送一张包含明确特征（例如纯红色块或带清晰字符）的测试图片，核实两者都真实读取并准确回答图片内容。
   - 验证 `GET /api/engines/options` 返回真实可用的 `agy` 与 `codex` 模型列表。
   - 验证 `GET /api/fs/list` 返回真实盘符与子目录。
3. 更新 `README.md` 简述这三项功能。核实无临时文件残留、三份全局配置文件未改动。
