import { createInterface } from 'node:readline';
import { engines } from './adapters/index.mjs';

const string = { type: 'string' };
const boolean = { type: 'boolean' };
const nullableString = { type: ['string', 'null'] };
const approvalTargetType = { enum: ['interaction', 'dispatch'] };
const configFields = {
  name: string, cwd: string, model: nullableString, service_tier: nullableString,
  effort: { enum: ['low', 'medium', 'high', 'xhigh', 'max', null] },
  permission_mode: { enum: ['readonly', 'workspace', 'auto', 'full'] },
  auto_report_to: nullableString, pinned: boolean,
  system_prompt: { type: ['string', 'null'], maxLength: 16000 },
  handoff_summary: { type: ['string', 'null'], maxLength: 16000, description: '上一班次工作交接单摘要。' },
  require_approval: { type: 'boolean', description: '开启后，来自总经理或部门经理的派发必须人工批准。' },
  extra_config_json: {
    type: ['object', 'null'],
    description: 'opencode-ssh 需要 sshHost，可选 remoteBin、useKeyProxy（启用本机密钥代理）、' +
      'keyProxyProvider（默认按模型前缀推断，否则 opencode-go）、keyProxyKeyId（可选：指定该角色优先使用的密钥 ID，429 或停用时仍自动回退）、' +
      'standaloneCli（启用 OpenCode v2 独立运行模式）；本机 opencode 引擎使用 opencode-go 或已配置的第三方供应商模型时自动接入本机密钥代理池（可设 useKeyProxy: false 关闭，或用 keyProxyKeyId 指定单角色优先密钥）。',
  },
};
const scheduleFields = {
  agentId: string, name: string,
  cron_expr: { type: 'string', description: '循环 5 段 Cron（如 15 8 * * *；与 run_at/delay_seconds 三选一）' },
  run_at: { type: 'string', description: '单次触发 ISO 时间（与 cron_expr/delay_seconds 三选一）' },
  delay_seconds: { type: 'integer', minimum: 1, maximum: 31536000, description: '单次延迟秒数（与 cron_expr/run_at 三选一）' },
  one_shot: { type: 'boolean', description: '仅触发一次后自动停用' },
  prompt: string, enabled: boolean,
  session_mode: {
    enum: ['ephemeral', 'fresh', 'continue'],
    description: 'ephemeral 临时（默认）/ fresh 重开 / continue 主会话',
  },
  check_command: {
    type: 'string',
    description: '可选：本机巡检脚本命令（0 Token 跑脚本，有 stdout 再唤醒；传空串清空）',
  },
  check_cwd: {
    type: 'string',
    description: '可选：脚本本机目录（留空默认用角色目录）',
  },
  check_timeout_sec: {
    type: 'integer', minimum: 5, maximum: 600,
    description: '可选：脚本超时秒数（5~600，默认 60）',
  },
  notify_on_output: {
    type: 'boolean',
    description: '可选：true（默认，有输出才唤醒）/ false（纯脚本不唤醒）',
  },
};

function tool(name, description, properties, required = []) {
  return { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false } };
}

const tools = [
  tool('list_agents', '列出当前角色有权查看的角色。', { includeArchived: boolean }),
  tool('create_agent', '创建下属并绑定项目目录。默认向直属上级汇报，无直属上级时向创建者汇报。', {
    ...configFields, role: { enum: ['manager', 'worker'] }, engine: { enum: engines }, parent_agent_id: nullableString,
  }, ['name', 'role', 'engine', 'cwd']),
  tool('send_task', '派发任务并立即返回轮次 ID 和状态。pending_approval 表示等待人工审批。派发完成后结束本轮待命。', {
    agentId: string, prompt: string, queue: boolean, idempotencyKey: string,
    sessionMode: {
      enum: ['continue', 'fresh', 'handoff', 'ephemeral'],
      description: '会话模式：continue 沿用当前会话（默认）；fresh 直接清空旧会话接全新无关项目；handoff 先写工作交接单再换干净新会话接同项目下一阶段；ephemeral 独立临时跑一轮，不读也不覆盖原主会话。',
    },
  }, ['agentId', 'prompt']),
  tool('handoff_agent', '让指定下属立即用当前会话写一份精炼工作交接单并换新干净会话，消除长会话上下文变笨。', {
    agentId: string,
  }, ['agentId']),
  tool('read_agent', '读取角色及最近几轮摘要。', {
    agentId: string, recentRuns: { type: 'integer', minimum: 0, maximum: 20, default: 5 },
  }, ['agentId']),
  tool('stop_agent', '强停目标角色正在运行的轮次。', { agentId: string }, ['agentId']),
  tool('steer_agent', '向正在运行的下属中途插话纠偏（无需等当前轮结束）。支持 Codex 与 Claude 引擎；其他不支持插话的引擎会返回 STEER_UNSUPPORTED，此时请改用 send_task(queue: true) 排队或 stop_agent 强停重派。', {
    agentId: string, prompt: string,
  }, ['agentId', 'prompt']),
  tool('report_to_superior', '主动向直属上级（或配置的汇报对象）发送阶段性进度、紧急任务完工结果或中途风险汇报。当你名下仍有其他并行任务在跑、或本轮还要继续推进其余工作但需要立刻同步上级时使用；调用后不会中断你当前轮次。', {
    summary: { type: 'string', description: '汇报正文（简洁给出结论、关键证据和是否需要上级拍板）' },
    urgent: { type: 'boolean', description: '是否紧急汇报（默认 false）。设为 true 时优先排队且不与普通汇报合并。' },
  }, ['summary']),
  tool('update_agent', '修改目标角色配置。auto_report_to 为 null 时关闭自动汇报；clearError 为 true 可将已处理的异常红灯复位为空闲；总经理也可仅修改自身的 system_prompt。', {
    agentId: string, ...configFields, engine: { enum: engines }, parent_agent_id: nullableString,
    archived: boolean, resetSession: boolean, clearError: boolean,
  }, ['agentId']),
  tool('delete_agent', '删除有权管理的下属角色。运行中的角色无法删除。', { agentId: string }, ['agentId']),
  tool('list_engine_options', '查询各引擎的模型、思考强度和速度档位。', { refresh: boolean }),
  tool('list_ssh_hosts', '查询本机 SSH 配置中的主机别名。', {}),
  tool('probe_remote_opencode', '检测 SSH 主机上的 OpenCode 路径、版本和运行环境。', {
    sshHost: string, remoteBin: string,
  }, ['sshHost']),
  tool('bootstrap_remote_opencode', '使用官方安装器在 SSH 主机上准备 OpenCode。', {
    sshHost: string, method: { enum: ['auto', 'installer'] },
  }, ['sshHost']),
  tool('list_schedules', '列出有权管理的定时任务，可按角色筛选。', { agentId: string }),
  tool('create_schedule', '创建循环、一次性或脚本哨兵定时任务（配 check_command 可 0 Token 巡检，有输出才唤醒）。', scheduleFields, ['agentId', 'name']),
  tool('update_schedule', '更新定时任务。可通过 agentId 更改执行角色。', {
    scheduleId: string, ...scheduleFields,
  }, ['scheduleId']),
  tool('delete_schedule', '删除指定定时任务。', { scheduleId: string }, ['scheduleId']),
  tool('run_schedule', '立即触发指定定时任务。', { scheduleId: string }, ['scheduleId']),
  tool('search_history', '按关键词、角色、来源、状态或时间范围检索 OrgDeck 全量历史执行记录（跨引擎、不限最近 20 条，支持同时搜事件与工具输出）。', {
    query: { type: 'string', description: '检索关键词（不区分大小写，匹配提问、回复、错误信息；includeEvents 为 true 时也匹配工具调用与事件内容）。不传则按时间倒序分页列出全部历史。' },
    agentId: { type: 'string', description: '可选：限定查询指定角色 ID（员工只能查自己，主管可查自己与下属，总经理可查全部）。' },
    source: string, status: string,
    since: { type: 'string', description: '可选：起始 ISO 时间（如 2026-12-01T00:00:00+08:00）' },
    until: { type: 'string', description: '可选：截止 ISO 时间' },
    includeEvents: { type: 'boolean', description: '是否在关键词检索时同时搜索工具调用与事件明细（默认 false）' },
    limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
    offset: { type: 'integer', minimum: 0, default: 0 },
  }),
  tool('read_run', '读取指定轮次的完整无截断信息（含完整 prompt、final_text），可按需附带并分页筛选事件明细。', {
    runId: string,
    includeEvents: boolean,
    eventOffset: { type: 'integer', minimum: 0, description: '事件分页偏移量（与 eventLimit 搭配使用，避免大轮次撑爆上下文）' },
    eventLimit: { type: 'integer', minimum: 1, maximum: 200, description: '单次返回的事件条数（最大 200）' },
    eventTypes: { type: 'array', items: { type: 'string' }, description: '可选事件类型过滤，如 ["tool_call", "tool_result", "text", "thought", "error"]' },
  }, ['runId']),
  tool('retry_run', '重试失败、已停止或已驳回的轮次。', { runId: string, queue: boolean }, ['runId']),
  tool('list_pending_approvals', '列出当前分配给你审理的待审批事项（包含下属运行中权限/提问交互与高危派发审批）。', {
    includeSubordinateReviews: boolean,
  }),
  tool('decide_approval', '直接拍板处理分配给你的审批请求（同意/拒绝/回答下属问题）。对于常规安全命令或文件操作，建议优先选 acceptForSession 减少重复打扰。', {
    targetType: approvalTargetType, id: string, decision: { enum: ['approve', 'reject'] }, reason: string,
    response: { type: 'object' },
  }, ['targetType', 'id']),
  tool('escalate_approval', '当你无法自行决断（涉及高风险操作、生产改动、外部费用或需要更高层拍板）时，附上你的分析与建议，将审批请求升级给直属上级（逐级向上升级，最终由总经理升级给人工老板）。', {
    targetType: approvalTargetType, id: string, note: string,
  }, ['targetType', 'id', 'note']),
  tool('request_decision', '【总经理专用】把需要老板拍板的决策事项登记到老板侧边抽屉「待审批」看板，避免在聊天流里被刷走。必须由总经理结合实际场景设计 2~10 个具体可落地的拍板选项（不要偷懒只给同意/否决），老板选定或补充指示后平台会自动派回你的主对话继续执行。', {
    title: { type: 'string', description: '简短明确的事项标题（建议 8~30 字，让老板一眼看懂要拍板什么）' },
    summary: { type: 'string', description: '精简背景、关键影响与核心风险（2~5 句话说清来龙去脉，不贴大段日志）' },
    options: {
      type: 'array',
      minItems: 2,
      maxItems: 10,
      description: '必填：由总经理结合业务场景设计的 2~10 个具体拍板选项（如方案 A/B/C、分阶段执行、暂缓等）。支持字符串数组，或 { label, description?, recommended? } 对象数组；推荐方案请标 recommended: true。',
      items: {
        oneOf: [
          { type: 'string' },
          {
            type: 'object',
            properties: {
              label: string,
              description: string,
              recommended: { type: 'boolean', description: '是否为总经理推荐选项' },
            },
            required: ['label'],
          },
        ],
      },
    },
    multiSelect: { type: 'boolean', default: false, description: '可选：是否允许老板同时勾选多个选项（如多选要开启的功能/项目），默认 false（单选）' },
    recommendation: { type: 'string', description: '可选：补充说明你的推荐理由或核心权衡（会在卡片中高亮展示）' },
    urgency: { enum: ['low', 'normal', 'high'], default: 'normal', description: '紧急程度：high（紧急红标）/ normal（默认）/ low' },
  }, ['title', 'summary', 'options']),
  tool('list_decisions', '【总经理专用】查询老板审批看板上的拍板事项列表，可用于去重或核对老板历史拍板结论。', {
    status: { enum: ['pending', 'decided', 'cancelled', 'all'], default: 'pending' },
    limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
  }),
  tool('cancel_decision', '【总经理专用】撤回审批看板上尚未处理（pending）的拍板事项（如情况已变化、重复登记或问题已自行解决）。', {
    id: string,
    reason: { type: 'string', description: '可选：撤回原因说明' },
  }, ['id']),
  tool('get_quota_status', '【总经理专用】查询各引擎/账号（Codex、Agy、Claude、OpenCode 等）的实时剩余额度百分比、重置时间、账号余额、近 6 小时限流告警及 Token 用量统计，便于合理排班与切换引擎。', {
    range: { enum: ['today', 'week', 'all'], default: 'today', description: 'Token 用量统计范围：today（今日，默认）/ week（近 7 天）/ all（累计）' },
    refresh: { type: 'boolean', default: false, description: '是否跳过缓存强制刷新实时上游额度（默认 false）' },
    includeAgents: { type: 'boolean', default: false, description: '是否附带每个角色的详细 Token 用量明细（默认 false，保持返回精简）' },
  }),
  tool('manage_topic', '【总经理专用】自主维护需要与老板多轮持续讨论的置顶议题（open 新建 / update 更新共识与焦点 / resolve 结项），防止重要话题被下属汇报冲走。', {
    action: { enum: ['open', 'update', 'resolve'], description: 'open 新建 / update 更新 / resolve 结项' },
    id: { type: 'string', description: 'update/resolve 必填：议题 ID' },
    title: { type: 'string', description: 'open 必填：简短议题标题（8~30 字）' },
    summary: { type: 'string', description: '当前背景与已达成共识（1~4 句）' },
    next_question: { type: 'string', description: '当前最需与老板继续讨论的焦点问题（传空串清空）' },
    priority: { enum: ['high', 'normal', 'low'], description: 'high 优先 / normal 默认 / low' },
    resolution: { type: 'string', description: 'resolve 结项时的最终结论（1~2 句）' },
  }, ['action']),
  tool('list_topics', '【总经理专用】查看当前持续议题列表，用于防重、回顾焦点或判断结项。', {
    status: { enum: ['open', 'resolved', 'all'], default: 'open' },
    limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
  }),
  tool('list_key_proxy_status', '【总经理专用】查看本机密钥代理池各服务商与每把密钥的脱敏状态（ID、标签、脱敏尾号、启停、冷却剩余时间、请求与限流次数，不暴露明文 Key），便于结合剩余额度指定或轮换密钥。', {
    provider: { type: 'string', description: '可选：仅查询指定服务商名称（如 "opencode-go"）；不传则返回全部服务商' },
  }),
  tool('manage_key_proxy', '【总经理专用】调整密钥代理池中的密钥优先级、启停状态或清除 429 冷却（仅操作既有密钥，不暴露或修改明文 Key 与上游地址）。修改后对下一次请求立即生效且持久化。', {
    provider: { type: 'string', description: '必填：服务商名称（如 "opencode-go"），可先调 list_key_proxy_status 查看' },
    action: {
      enum: ['prioritize', 'reorder', 'set_enabled', 'clear_cooldown'],
      description: 'prioritize 将指定 keyId 置顶为默认首选（默认同时启用，用满 429 自动回退其余密钥）；reorder 按 keyIds 重排全部密钥顺序；set_enabled 启用或暂停单把密钥；clear_cooldown 清除单把或全部密钥的 429 冷却',
    },
    keyId: { type: 'string', description: 'prioritize / set_enabled 必填；clear_cooldown 可选（不传则清除该服务商全部密钥冷却）' },
    keyIds: { type: 'array', items: string, description: 'reorder 必填：包含该服务商全部既有密钥 ID 的新优先级顺序数组' },
    enabled: { type: 'boolean', description: 'set_enabled 必填：true 启用 / false 暂停' },
    enable: { type: 'boolean', default: true, description: 'prioritize 可选：置顶时是否顺带确保该密钥为启用状态（默认 true）' },
  }, ['provider', 'action']),
];
const isApprovalScope = process.argv.includes('--approval') || process.env.AGENT_HUB_CALLER_SCOPE === 'approval';
const isWorkerRole = !isApprovalScope && (process.argv.includes('--worker') || process.env.AGENT_HUB_CALLER_ROLE === 'worker');
const approvalToolNames = new Set(['list_pending_approvals', 'decide_approval', 'escalate_approval', 'read_run', 'read_agent']);
const workerToolNames = new Set(['search_history', 'read_run']);
const activeTools = isApprovalScope
  ? tools.filter(item => approvalToolNames.has(item.name))
  : (isWorkerRole ? tools.filter(item => workerToolNames.has(item.name)) : tools);
const protocolVersions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const approvalInstructions = '你正在 OrgDeck 独立临时审批会话中审理下属的权限/派发请求（不会污染你的主线程）。' +
  '1) 常规安全操作直接调用 decide_approval 放行（常规重复安全操作可按需选 acceptForSession 或 _meta.persist="session"）；' +
  '2) 需要核对上下文时，按提示中的 runId/agentId 调用 read_run 或 read_agent 按需查阅；' +
  '3) 涉及高风险生产变更、真实资金支出、对外不可撤回发送或超出授权范围时，附简洁分析调用 escalate_approval 升级给上级或人工老板；' +
  '4) 做出结论后立即结束本轮。';
const workerInstructions = '你是 OrgDeck 平台内的执行员工。当需要核对本角色此前的执行记录、历史结论或跨引擎切换前的工具输出时，可调用 search_history 检索全量历史，再用 read_run 读取完整原文与分页事件明细（仅限本角色自身记录，只读）。';
const instructions = '总经理负责派发、验收与决定后续安排，项目主管负责所辖项目与下属团队（可按需下设子项目主管或员工）。派发任务给下属后立即结束本轮待命，禁止轮询等待，下属完成后平台会自动回调通知你。' +
  '【老板拍板铁律】总经理凡是遇到需要老板做决定/拍板的事项（方案取舍、费用授权、对外发送、高危变更、优先级确认等），必须调用 request_decision 登记到老板的审批看板，结合实际场景设计 2~6 个具体可落地的 options（不要偷懒只给同意/否决，推荐项标 recommended: true，多选场景传 multiSelect: true），严禁只在聊天文字里口头提问等待回复；登记前可按需调 list_decisions 防重，情况变化不再需要拍板时调 cancel_decision 撤回。老板在看板拍板后平台会自动通知你执行。' +
  '【持续议题维护】遇到需要和老板来回多轮讨论、尚未收敛到拍板、且容易被下属汇报刷走的重点话题，由总经理自主调用 manage_topic 维护（open 挂起到老板聊天窗顶部、讨论有进展用 update 刷新 summary 与 next_question、达成明确结论或无需再跟进后主动 resolve 结项，可先调 list_topics 防重）；老板不会手动新建或结项，状态完全由你自主判断维护。' +
  '所有历史执行记录（无论此前使用 Agy、Codex、Claude 还是 OpenCode）均完整保存在 OrgDeck 账本中；当切换引擎、换班或需要回查更早执行记录与工具细节时，直接调用 search_history 按关键词/时间检索全量历史，再调用 read_run 读取完整无截断内容与分页事件明细，切勿因新会话未带旧窗口而回复“查不到”。' +
  '派活前可查看下属 session_input_tokens 与 session_turns，切无关新项目用 sessionMode: "fresh"，同项目进入下一阶段或上下文偏满时用 sessionMode: "handoff"，临时独立查询用 "ephemeral"。' +
  '对运行中的下属做补充或纠偏按三级处理：①轻度补充且下属为 Codex/Claude 时，用 steer_agent 无损插话；②其他引擎且无需打断当前步骤时，用 send_task(queue: true) 排队接续；③若下属方向严重偏离必须立刻止损，先显式调用 stop_agent 强停，再用 send_task 发送以「【纠偏】」开头的指令（同一会话会自动承接上下文）。' +
  '创建 opencode-ssh 远端员工前，先调用 probe_remote_opencode 检查远端是否已安装 OpenCode 及可执行路径；未安装可调用 bootstrap_remote_opencode 一键安装；创建或更新时在 extra_config_json 中一并配置 sshHost、remoteBin、useKeyProxy: true 和 standaloneCli: true（沿用既有 opencode-orgdeck 包装脚本的旧任务除外）。若需远端员工在任务结束后保留预览或测试服务，要求其使用 setsid 或 nohup ... </dev/null >/path/to/app.log 2>&1 & 彻底脱离终端与父脚本管道（脚本含 exec > >(tee ...) 或外层接 | tail 时，禁止在 ( cd ... && cmd & ) 子 shell 中遗留指向管道的句柄，以免脚本已跑完但 | tail 永久卡死）。' +
  '当你名下仍有并行子任务未结束时，系统会暂缓常规自动汇报以防刷屏；若某项紧急任务已先完成、或中途发现需立刻同步/拍板的事项，请主动调用 report_to_superior 立即上报上级（紧急传 urgent: true），报完仍可继续推进其余工作。' +
  '下属任务异常失败后平台会自动回调通知你；你完成该回调处理后平台会自动将其异常红灯复位为空闲（若是一次性/临时性出错工位且决定弃用，请及时调用 update_agent(archived: true) 或 delete_agent 回收清理）。' +
  '调用 run_command 运行可能转入后台的长命令或测试命令时，必须设置 NotificationTimeoutSeconds（如 120~180 秒），避免无超时后台命令拖死主会话；需要调用 opencode-go 等受密钥池管控的模型时，统一派给 OrgDeck 纳管的 opencode 或 opencode-ssh 角色（自动接入密钥代理池轮换与 3 分钟上游超时），切勿在本地 shell 裸敲 opencode run。总经理可随时调用 list_key_proxy_status 查看密钥代理池各把密钥的脱敏状态，调用 manage_key_proxy 置顶优先密钥（prioritize，用满 429 仍自动回退）、重排顺序（reorder）、启停单把密钥（set_enabled）或清除冷却（clear_cooldown）；如需仅对单个角色指定优先密钥，可在该角色的 extra_config_json 中设置 keyProxyKeyId。' +
  '设置循环巡检或一次性延迟提醒一律使用 create_schedule（循环传 cron_expr，一次性传 run_at 或 delay_seconds），严禁调用 CLI 自带的 schedule 定时器工具（会阻塞当前会话且重启丢失）。需要高频监控外部系统（如 Todoist 新增任务、邮箱、服务状态）时，优先编写本机轻量脚本并通过 create_schedule 的 check_command 挂为「脚本哨兵」：无变化时 stdout 留空（0 Token 静默跳过），发现新增或异常时将精简摘要打印到 stdout，平台会自动唤醒目标角色处理。' +
  '收到逐级审批（独立临时会话）时，常规安全操作可直接拍板，需要核对项目前因后果时再按提示里的 runId/agentId 调用 read_run 或 read_agent 按需查阅。' +
  '收到逐级审批任务时，能自行决断的直接调用 decide_approval 放行或驳回；涉及高风险或拿不准的，附清晰建议调用 escalate_approval 升级给上级，处理完立即结束本轮。';
const respond = (id, payload) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...payload }) + '\n');
const error = (id, code, message) => respond(id, { error: { code, message } });
const remoteToolTimeouts = { probe_remote_opencode: 20000, bootstrap_remote_opencode: 125000, get_quota_status: 20000, run_schedule: 65000 };

async function call(name, args) {
  const { AGENT_HUB_URL, AGENT_HUB_TOKEN, AGENT_HUB_CALLER_ID, AGENT_HUB_CALLER_RUN_ID } = process.env;
  let data;
  let status;
  try {
    const response = await fetch(new URL('/api/internal/mcp', AGENT_HUB_URL), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json', 'x-hub-token': AGENT_HUB_TOKEN,
        'x-hub-caller-id': AGENT_HUB_CALLER_ID, 'x-hub-caller-run-id': AGENT_HUB_CALLER_RUN_ID,
      },
      body: JSON.stringify({ name, arguments: args }),
      signal: AbortSignal.timeout(remoteToolTimeouts[name] ?? 10000),
      redirect: 'error',
    });
    data = await response.json();
    if (!response.ok) status = response.status;
  } catch {
    status = 503;
    data = { error: 'HUB_UNAVAILABLE', message: '无法连接 Agent Hub 内部接口' };
  }
  return {
    content: [{ type: 'text', text: JSON.stringify(status ? { ...data, status } : data) }],
    ...(status ? { isError: true } : {}),
  };
}

async function handle(line) {
  let request;
  try { request = JSON.parse(line); } catch { return error(null, -32700, 'Parse error'); }
  if (request?.jsonrpc !== '2.0' || typeof request.method !== 'string') {
    return error(request?.id ?? null, -32600, 'Invalid request');
  }
  if (!Object.hasOwn(request, 'id')) return;
  const { id, method, params } = request;
  let result;
  switch (method) {
    case 'initialize':
      result = {
        protocolVersion: protocolVersions.includes(params?.protocolVersion) ? params.protocolVersion : protocolVersions[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'agent_hub', version: '0.2.0' },
        instructions: isApprovalScope ? approvalInstructions : (isWorkerRole ? workerInstructions : instructions),
      };
      break;
    case 'ping':
      result = {};
      break;
    case 'tools/list':
      result = { tools: activeTools };
      break;
    case 'tools/call':
      if (!activeTools.some(tool => tool.name === params?.name)) return error(id, -32602, 'Unknown tool');
      result = await call(params.name, params.arguments ?? {});
      break;
    default:
      return error(id, -32601, 'Method not found');
  }
  respond(id, { result });
}

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  if (line.trim()) await handle(line);
}
