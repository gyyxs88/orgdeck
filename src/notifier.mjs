const states = { completed: '已完成', failed: '失败', pending_approval: '待人工审批' };
const interactionLabels = {
  command_approval: '命令执行审批', file_approval: '文件改动审批', permissions_approval: '权限审批',
  mcp_elicitation: '连接器请求', user_input: '角色提问', acp_permission: 'Agy 工具权限审批',
};

function excerpt(value, limit) {
  return String(value ?? '').slice(0, limit).trim().replace(/\s+/g, ' ')
    .replace(/[<>&]/g, character => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' })[character])
    .replace(/[\\`*_\[\]]/g, '\\$&');
}

export function parseWecomWebhook(webhook, { allowAnyHost = false } = {}) {
  if (typeof webhook !== 'string' || !/^https:\/\//i.test(webhook.trim())) return null;
  let url;
  try { url = new URL(webhook); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password) return null;
  if (allowAnyHost || url.hostname === 'qyapi.weixin.qq.com') return url;
  const allowedHosts = (process.env.AGENT_HUB_WECOM_ALLOW_HOSTS ?? '').toLowerCase().split(/[,\s]+/);
  return allowedHosts.includes(url.hostname) ? url : null;
}

async function sendMarkdown(url, content, fetchImpl) {
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msgtype: 'markdown', markdown: { content } }),
      signal: AbortSignal.timeout(8000),
      redirect: 'error',
    });
  } catch {
    throw new Error('企微通知发送失败');
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error('企微通知失败，HTTP ' + response.status);
  }
  const result = await response.json().catch(() => null);
  if (result?.errcode !== 0) throw new Error('企微通知被拒绝，错误码 ' + Number(result?.errcode));
}

export async function sendWecomTest(webhook, { fetchImpl = fetch } = {}) {
  const url = parseWecomWebhook(webhook);
  if (!url) throw new Error('无效的企微 Webhook 地址');
  return sendMarkdown(url, '【Agent Hub】测试通知发送成功', fetchImpl);
}

export function createWecomNotifier({
  webhook = process.env.AGENT_HUB_WECOM_WEBHOOK, getWebhook, fetchImpl = fetch,
} = {}) {
  const staticUrl = getWebhook ? null : parseWecomWebhook(webhook);
  if (!getWebhook && !staticUrl) return;

  return async (agent, run, warning, interaction) => {
    if (interaction?.assignee_type === 'agent') return;
    if (!warning && !interaction && (run.source === 'approval' || run.source === 'handoff' ||
      (run.status === 'pending_approval' && run.approval_assignee_id))) return;

    const state = interaction ? '待用户答复' : warning ? '链深熔断' : states[run.status];
    if (!agent || !state) return;
    const url = getWebhook ? parseWecomWebhook(getWebhook()) : staticUrl;
    if (!url) return;
    const duration = Date.parse(run.finished_at ?? new Date().toISOString()) - Date.parse(run.started_at);
    const elapsed = Number.isFinite(duration) ? (Math.max(duration, 0) / 1000).toFixed(1) + ' 秒' : '未知';
    const pending = run.status === 'pending_approval' && !warning;
    const summary = interaction ? interactionLabels[interaction.kind] ?? '运行时交互' :
      excerpt(pending ? run.prompt : warning || run.error_message || run.final_text, 260) || '无摘要';
    let content = '**Agent Hub · ' + state + '**\n' +
      '> ' + excerpt(agent.name, 70) + ' · ' + agent.engine + (pending ? '' : ' · ' + elapsed) + '\n> ' + summary;
    let trail = interaction?.escalation_trail;
    if (!Array.isArray(trail) || !trail.length) {
      try { trail = JSON.parse(run.escalation_trail_json ?? 'null'); } catch { trail = null; }
    }
    if (Array.isArray(trail) && trail.length) {
      const opinions = trail.map(({ from_name, from_role, note }) => `${excerpt(from_name || from_role, 70)}：${excerpt(note, 80)}`);
      content += '\n> 审批意见：' + opinions.join(' → ');
    }
    try {
      await sendMarkdown(url, content, fetchImpl);
    } catch (error) {
      console.error(error.message);
    }
  };
}
