import { HubError } from '../hub-error.mjs';
import { isKeyProxyKeyId, isKeyProxyProvider } from '../key-proxy.mjs';
import { hubEnvironment, hubMcpArgsFor, spawnWithPrompt } from './process-utils.mjs';

const protocolNpmMap = {
  'openai-compatible': '@ai-sdk/openai-compatible',
  anthropic: '@ai-sdk/anthropic',
  openai: '@ai-sdk/openai',
};

export function buildOpenCodeProviderConfig(providerName, providerMeta, { baseURL, apiKey, activeModel, existing } = {}) {
  const protocol = providerMeta?.protocol ?? 'openai-compatible';
  const configuredModels = Array.isArray(providerMeta?.models) ? providerMeta.models : [];
  const isBuiltInDefault = providerName === 'opencode-go' && !configuredModels.length && protocol === 'openai-compatible';
  if (isBuiltInDefault) {
    return {
      ...existing,
      options: { ...existing?.options, baseURL, apiKey },
    };
  }
  const models = { ...existing?.models };
  for (const model of configuredModels) {
    if (model?.id) models[model.id] = { name: model.label || model.id, ...models[model.id] };
  }
  if (typeof activeModel === 'string' && activeModel.startsWith(providerName + '/')) {
    const subId = activeModel.slice(providerName.length + 1).trim();
    if (subId && !models[subId]) models[subId] = { name: subId };
  }
  return {
    ...existing,
    npm: protocolNpmMap[protocol] ?? '@ai-sdk/openai-compatible',
    name: providerMeta?.displayName || existing?.name || providerName,
    options: { ...existing?.options, baseURL, apiKey },
    ...(Object.keys(models).length ? { models } : {}),
  };
}

export function localOpenCodeProxyConfig(agent, keyProxy = null) {
  const extra = JSON.parse(agent.extra_config_json ?? '{}') ?? {};
  if (extra.useKeyProxy !== undefined && typeof extra.useKeyProxy !== 'boolean') {
    throw new HubError(400, 'INVALID_INPUT', 'useKeyProxy 必须为布尔值');
  }
  if (extra.keyProxyProvider !== undefined && !isKeyProxyProvider(extra.keyProxyProvider)) {
    throw new HubError(400, 'INVALID_INPUT', 'keyProxyProvider 无效');
  }
  if (extra.keyProxyKeyId !== undefined && extra.keyProxyKeyId !== null && !isKeyProxyKeyId(extra.keyProxyKeyId)) {
    throw new HubError(400, 'INVALID_INPUT', 'keyProxyKeyId 无效');
  }
  const keyProxyKeyId = isKeyProxyKeyId(extra.keyProxyKeyId) ? extra.keyProxyKeyId.trim() : null;
  if (extra.useKeyProxy === false) return { use: false, provider: null, keyProxyKeyId: null };
  const modelProvider = typeof agent.model === 'string' && agent.model.includes('/')
    ? agent.model.split('/')[0].trim()
    : null;
  if (extra.useKeyProxy === true) {
    const provider = extra.keyProxyProvider ?? (isKeyProxyProvider(modelProvider) ? modelProvider : 'opencode-go');
    return { use: true, provider, keyProxyKeyId };
  }
  const provider = extra.keyProxyProvider ?? (isKeyProxyProvider(modelProvider) ? modelProvider : null);
  if (provider && (keyProxy?.hasUsableKeys?.(provider) ||
      (provider !== 'opencode-go' && keyProxy?.hasProvider?.(provider)))) {
    return { use: true, provider, keyProxyKeyId };
  }
  return { use: false, provider: null, keyProxyKeyId: null };
}

export function openCodeArguments(agent, attachments = []) {
  const args = ['run', '--format', 'json', '--dir', agent.cwd, '--thinking'];
  if (agent.session_id) args.push('-s', agent.session_id);
  if (agent.model) args.push('-m', agent.model);
  if (agent.effort) args.push('--variant', agent.effort);
  if (agent.permission_mode === 'readonly') args.push('--agent', 'plan');
  if (['auto', 'full'].includes(agent.permission_mode)) args.push('--auto');
  for (const path of attachments) args.push('-f', path);
  return args;
}

export class OpenCodeAdapter {
  constructor({ command = 'opencode', env = process.env, keyProxy = null } = {}) {
    this.command = command;
    this.env = env;
    this.keyProxy = keyProxy;
  }

  prepare(agent) {
    const { use } = localOpenCodeProxyConfig(agent, this.keyProxy);
    if (!use) return;
    if (!this.keyProxy) throw new HubError(400, 'KEY_PROXY_NOT_CONFIGURED', '未配置本机密钥代理');
    return this.keyProxy.ensureStarted();
  }

  buildArgs(agent, { attachments = [] } = {}) {
    return openCodeArguments(agent, attachments);
  }

  start(agent, prompt, { hubContext, attachments = [], runId } = {}) {
    let env = { ...this.env, OPENCODE_DISABLE_AUTOUPDATE: 'true' };
    const { use, provider, keyProxyKeyId } = localOpenCodeProxyConfig(agent, this.keyProxy);
    let auth = null;
    if (use) {
      if (!this.keyProxy) throw new HubError(400, 'KEY_PROXY_NOT_CONFIGURED', '未配置本机密钥代理');
      if (!this.keyProxy.port) throw new HubError(503, 'KEY_PROXY_NOT_RUNNING', '本机密钥代理尚未启动');
      auth = this.keyProxy.issueToken({
        agentId: agent.id, runId, provider,
        ...(keyProxyKeyId ? { preferredKeyId: keyProxyKeyId } : {}),
      });
    }
    let released = false;
    const cleanup = () => {
      if (released) return;
      released = true;
      auth?.revoke();
    };
    try {
      if (hubContext || auth) {
        let config = {};
        try { config = JSON.parse(env.OPENCODE_CONFIG_CONTENT || '{}') ?? {}; }
        catch { /* Use a fresh inline config when the inherited one cannot be parsed. */ }
        const merged = { ...config };
        if (hubContext) {
          merged.mcp = {
            ...config.mcp,
            agent_hub: { type: 'local', command: [process.execPath, ...hubMcpArgsFor(agent, hubContext)], enabled: true },
          };
          env = hubEnvironment(hubContext, env);
        }
        if (auth) {
          const baseURL = `http://127.0.0.1:${auth.port}/proxy/${auth.provider}`;
          const providerMeta = this.keyProxy?.getProviderConfig?.(auth.provider) ?? null;
          merged.provider = {
            ...config.provider,
            [auth.provider]: buildOpenCodeProviderConfig(auth.provider, providerMeta, {
              baseURL,
              apiKey: auth.token,
              activeModel: agent.model,
              existing: config.provider?.[auth.provider],
            }),
          };
        }
        env.OPENCODE_CONFIG_CONTENT = JSON.stringify(merged);
      }
      const child = spawnWithPrompt(this.command, this.buildArgs(agent, { attachments }), { cwd: agent.cwd, input: prompt, env });
      if (auth) {
        child.once('close', cleanup);
        child.once('error', cleanup);
      }
      return child;
    } catch (error) {
      cleanup();
      throw error;
    }
  }

  createParser() {
    let sessionId;
    const finalText = [];
    const tokenTotals = {};
    return event => {
      if (!event) return [];
      const { type, part } = event;
      const output = [];
      const id = event.sessionID ?? event.session_id ?? part?.sessionID ?? part?.session_id;
      if (id && !sessionId) {
        sessionId = id;
        output.push({ type: 'session', payload: { sessionId } });
      }
      if (type === 'text' || type === 'reasoning') {
        if (typeof part?.text !== 'string') return output;
        if (type === 'text') finalText.push(part.text);
        output.push({ type: type === 'reasoning' ? 'thought' : 'text', payload: { text: part.text, itemId: part.id } });
      } else if (type === 'tool_use' && part) {
        // The CLI reports tool_use once, after completing the tool.
        output.push({ type: 'tool_call', payload: { tool: part.tool, callID: part.callID, input: part.state?.input } });
        output.push({ type: 'tool_result', payload: part });
      } else if (type === 'background_wait') {
        const jobs = Array.isArray(event.jobs) ? event.jobs : [];
        const summary = jobs.map(job => job?.title || job?.id).filter(Boolean).join('；');
        output.push({ type: 'background_wait', payload: { jobs, summary } });
      } else if (type === 'error' || (type === 'step_finish' && part?.reason === 'error')) {
        const error = event.error ?? part?.error;
        const message = error?.data?.message ?? error?.message ?? event.message ??
          (typeof error === 'string' ? error : error?.name) ?? 'OpenCode 执行失败';
        output.push({ type: 'error', payload: { message, fatal: true } });
      } else if (type === 'step_finish' && part) {
        for (const key of ['input', 'output', 'total']) {
          const count = part.tokens?.[key];
          if (Number.isFinite(count)) tokenTotals[key] = (tokenTotals[key] ?? 0) + count;
        }
        const cacheRead = Number.isFinite(part.tokens?.cache?.read) ? part.tokens.cache.read : 0;
        const cacheWrite = Number.isFinite(part.tokens?.cache?.write) ? part.tokens.cache.write : 0;
        const hasCache = part.tokens?.cache && (cacheRead > 0 || cacheWrite > 0);
        const stepContext = hasCache && Number.isFinite(part.tokens?.input)
          ? part.tokens.input + cacheRead + cacheWrite : null;
        const usage = part.tokens || Object.keys(tokenTotals).length
          ? { ...part.tokens, ...tokenTotals, ...(stepContext != null ? { context_tokens: stepContext } : {}) }
          : undefined;
        if (part.reason !== 'tool-calls') {
          output.push({ type: 'final', payload: { text: finalText.join('\n'), usage } });
        } else if (usage) {
          output.push({ type: 'usage', payload: { usage } });
        }
      }
      return output;
    };
  }
}
