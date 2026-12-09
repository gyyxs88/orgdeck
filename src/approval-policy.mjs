import { HubError } from './hub-error.mjs';

export const allowedRuleKinds = new Set(['mcp_elicitation']);

const dangerousToolPattern =
  /(?:^|[_.:-])(?:send_email|send_mail|forward_email|reply_email|delete|remove|drop|destroy|wipe|purge|truncate|transfer|charge|refund|payout|merge|exec|shell|run_command|execute|write|edit|patch|create_token|revoke|reset|update_dns|deploy|publish)(?:$|[_.:-])/i;

const allowedMatchKeys = new Set(['server', 'tool_name', 'connector_id', 'server_id', 'account', 'tool_params']);
const maxExpiresHours = 24 * 365;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function canonicalizeValue(value, depth = 0) {
  if (depth > 8) return { ok: false };
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return { ok: true, value };
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return { ok: false };
    return { ok: true, value };
  }
  if (Array.isArray(value)) {
    const out = [];
    for (const item of value) {
      const res = canonicalizeValue(item, depth + 1);
      if (!res.ok) return { ok: false };
      out.push(res.value);
    }
    return { ok: true, value: out };
  }
  if (isPlainObject(value)) {
    if (Object.prototype.hasOwnProperty.call(value, '__proto__')) return { ok: false };
    const out = {};
    for (const key of Object.keys(value).sort()) {
      const v = value[key];
      if (v === undefined) continue;
      const res = canonicalizeValue(v, depth + 1);
      if (!res.ok) return { ok: false };
      out[key] = res.value;
    }
    return { ok: true, value: out };
  }
  return { ok: false };
}

export function canonicalizeParams(value) {
  const res = canonicalizeValue(value);
  if (!res.ok || !isPlainObject(res.value)) return null;
  const json = JSON.stringify(res.value);
  if (json.length > 4096) return null;
  return { normalized: res.value, json };
}

export function extractInteractionSignature(kind, params = {}) {
  if (kind !== 'mcp_elicitation') {
    return { server: '', tool_name: '', connector_id: '', server_id: '', account: '', tool_params: null, tool_params_json: null };
  }
  const meta = isPlainObject(params?._meta) ? params._meta : {};
  const rawToolParams = meta.tool_params !== undefined ? meta.tool_params : params?.tool_params;
  const toolParamsObj = isPlainObject(rawToolParams) ? rawToolParams : null;
  const canonical = toolParamsObj ? canonicalizeParams(toolParamsObj) : null;
  const accountRaw = toolParamsObj?.account ?? toolParamsObj?.account_id ?? toolParamsObj?.user_id
    ?? meta.account_id ?? meta.account ?? '';

  return {
    server: String(params?.serverName ?? params?.server ?? '').trim(),
    tool_name: String(meta.tool_name ?? params?.tool_name ?? '').trim(),
    connector_id: String(meta.connector_id ?? '').trim(),
    server_id: String(toolParamsObj?.server_id ?? '').trim(),
    account: typeof accountRaw === 'string' || typeof accountRaw === 'number' ? String(accountRaw).trim() : '',
    tool_params: canonical ? canonical.normalized : null,
    tool_params_json: canonical ? canonical.json : null,
  };
}

export function isUnsafeForAutoApprove(kind, params = {}) {
  if (!allowedRuleKinds.has(kind)) return 'unsupported_kind';
  if (typeof params?.url === 'string' && params.url.trim()) return 'external_url';
  const schemaProps = params?.requestedSchema?.properties;
  if (isPlainObject(schemaProps) && Object.keys(schemaProps).length > 0) return 'form_input_required';
  const sig = extractInteractionSignature(kind, params);
  if (!sig.tool_name) return 'missing_tool_name';
  if (!sig.server && !sig.connector_id) return 'missing_server_or_connector';
  if (sig.tool_params_json === null) return 'non_canonical_tool_params';
  if (dangerousToolPattern.test(sig.tool_name)) return 'dangerous_tool';
  return null;
}

export function sanitizeRuleResponse(response) {
  if (!isPlainObject(response)) return null;
  if (response.action !== 'accept') return null;
  const clean = { action: 'accept' };
  if (response.content !== undefined) {
    if (!isPlainObject(response.content)) return null;
    const canonical = canonicalizeParams(response.content);
    if (!canonical) return null;
    clean.content = canonical.normalized;
  }
  return clean;
}

export function validateApprovalRuleInput(body) {
  if (!isPlainObject(body)) throw new HubError(400, 'INVALID_INPUT', '无效的审批规则对象');
  if (typeof body.agent_id !== 'string' || !body.agent_id.trim()) {
    throw new HubError(400, 'INVALID_INPUT', '必须显式指定 agent_id（不允许省略）');
  }
  const agent_id = body.agent_id.trim();
  if (agent_id === '*' && body.allow_global !== true) {
    throw new HubError(400, 'INVALID_INPUT', '创建全局规则（agent_id="*"）必须显式传入 allow_global: true');
  }
  const kind = typeof body.kind === 'string' ? body.kind.trim() : '';
  if (!allowedRuleKinds.has(kind)) {
    throw new HubError(400, 'INVALID_INPUT', '当前 L0 自动审批仅允许 mcp_elicitation，不支持：' + kind);
  }
  if (!isPlainObject(body.match)) throw new HubError(400, 'INVALID_INPUT', '无效字段：match');
  const match = {};
  for (const [k, v] of Object.entries(body.match)) {
    if (!allowedMatchKeys.has(k)) throw new HubError(400, 'INVALID_INPUT', '不支持的匹配字段：' + k);
    if (k === 'tool_params') {
      const canonical = canonicalizeParams(v);
      if (!canonical) throw new HubError(400, 'INVALID_INPUT', '无效的匹配值：tool_params');
      match.tool_params = canonical.normalized;
      continue;
    }
    if (typeof v !== 'string' || !v.trim() || v.length > 300) {
      throw new HubError(400, 'INVALID_INPUT', '无效的匹配值：' + k);
    }
    const clean = v.trim();
    if (k === 'tool_name' && dangerousToolPattern.test(clean)) {
      throw new HubError(400, 'UNSAFE_RULE', '高危或写操作类工具禁止设为 L0 自动放行规则');
    }
    match[k] = clean;
  }
  if (!match.tool_name) {
    throw new HubError(400, 'INVALID_INPUT', 'mcp_elicitation 自动审批规则必须精确指定 tool_name');
  }
  if (!match.server && !match.connector_id) {
    throw new HubError(400, 'INVALID_INPUT', 'mcp_elicitation 自动审批规则必须指定 server 或 connector_id');
  }
  if (!Object.prototype.hasOwnProperty.call(match, 'tool_params')) {
    throw new HubError(400, 'INVALID_INPUT', 'mcp_elicitation 自动审批规则必须显式绑定精确的 tool_params 对象');
  }

  const response = sanitizeRuleResponse(body.response);
  if (!response) {
    throw new HubError(400, 'INVALID_INPUT', 'L0 规则仅允许单次批准响应 { action: "accept" }，不支持拒绝/取消或会话持久授权');
  }
  if (body.response?.persist || body.response?._meta?.persist) {
    throw new HubError(400, 'UNSAFE_RULE', 'L0 自动审批规则禁止透传 persist 会话级持久授权');
  }

  let expires_at = null;
  if (body.expires_at !== undefined && body.expires_at !== null && body.expires_at !== '') {
    if (typeof body.expires_at !== 'string' || Number.isNaN(Date.parse(body.expires_at))) {
      throw new HubError(400, 'INVALID_INPUT', '无效字段：expires_at');
    }
    const parsedMs = Date.parse(body.expires_at);
    if (parsedMs <= Date.now()) {
      throw new HubError(400, 'INVALID_INPUT', 'expires_at 必须晚于当前时间');
    }
    expires_at = new Date(parsedMs).toISOString();
  }
  const note = typeof body.note === 'string' && body.note.trim() ? body.note.trim().slice(0, 300) : null;
  return { agent_id, kind, match, response, expires_at, note };
}

export function matchApprovalRule(rules, agent, kind, params, nowMs = Date.now()) {
  if (!Array.isArray(rules) || !rules.length) return null;
  if (isUnsafeForAutoApprove(kind, params)) return null;
  const sig = extractInteractionSignature(kind, params);

  for (const rule of rules) {
    if (!rule?.enabled || rule.kind !== kind) continue;
    if (rule.agent_id !== '*' && rule.agent_id !== agent?.id) continue;
    if (rule.expires_at && Date.parse(rule.expires_at) <= nowMs) continue;
    const match = rule.match;
    if (!isPlainObject(match) || !match.tool_name || (!match.server && !match.connector_id)) continue;
    if (!Object.prototype.hasOwnProperty.call(match, 'tool_params')) continue;
    if (sig.server && match.server !== sig.server) continue;
    if (sig.connector_id && match.connector_id !== sig.connector_id) continue;
    if (sig.server_id && match.server_id !== sig.server_id) continue;
    if (sig.account && match.account !== sig.account) continue;
    const cleanResponse = sanitizeRuleResponse(rule.response);
    if (!cleanResponse) continue;

    let ok = true;
    for (const [k, expected] of Object.entries(match)) {
      if (k === 'tool_params') {
        const expectedCanon = canonicalizeParams(expected);
        if (!expectedCanon || sig.tool_params_json !== expectedCanon.json) {
          ok = false; break;
        }
      } else if (sig[k] !== expected) {
        ok = false; break;
      }
    }
    if (ok) {
      return { rule, response: cleanResponse, matched: match };
    }
  }
  return null;
}

export function buildRuleFromInteraction(info, response, { scope = 'agent', allowGlobal = false, note = null, expiresInHours = null } = {}) {
  if (!isPlainObject(info)) throw new HubError(400, 'INVALID_INPUT', '无效的交互上下文');
  if (scope !== 'agent' && scope !== 'global') {
    throw new HubError(400, 'INVALID_INPUT', '无效字段：rememberRule.scope');
  }
  if (scope === 'global' && allowGlobal !== true) {
    throw new HubError(400, 'INVALID_INPUT', '全局记住规则必须显式传入 allowGlobal: true');
  }
  if (expiresInHours !== null && expiresInHours !== undefined) {
    if (typeof expiresInHours !== 'number' || !Number.isFinite(expiresInHours) || expiresInHours <= 0 || expiresInHours > maxExpiresHours) {
      throw new HubError(400, 'INVALID_INPUT', '无效字段：rememberRule.expiresInHours');
    }
  }
  if (!isPlainObject(response) || response.action !== 'accept') {
    return { skippedReason: 'non_approval_decision' };
  }
  const unsafe = isUnsafeForAutoApprove(info.kind, info.params);
  if (unsafe) return { skippedReason: unsafe };

  const sig = extractInteractionSignature(info.kind, info.params);
  const match = {
    tool_name: sig.tool_name,
    tool_params: sig.tool_params,
  };
  if (sig.server) match.server = sig.server;
  if (sig.connector_id) match.connector_id = sig.connector_id;
  if (sig.server_id) match.server_id = sig.server_id;
  if (sig.account) match.account = sig.account;

  const expires_at = expiresInHours ? new Date(Date.now() + expiresInHours * 3600 * 1000).toISOString() : null;
  const cleanResponse = sanitizeRuleResponse(response);
  if (!cleanResponse) return { skippedReason: 'invalid_response' };

  const validated = validateApprovalRuleInput({
    agent_id: scope === 'global' ? '*' : info.agent_id,
    allow_global: scope === 'global' ? true : undefined,
    kind: info.kind,
    match,
    response: cleanResponse,
    expires_at,
    note: note || `自动沉淀自 ${info.agent_name || info.agent_id} 的 MCP 批准操作`,
  });
  return { ruleInput: validated };
}
