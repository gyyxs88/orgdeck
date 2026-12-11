import { basename } from 'node:path';
import { HubError } from '../hub-error.mjs';
import { isKeyProxyKeyId, isKeyProxyProvider } from '../key-proxy.mjs';
import { buildOpenCodeProviderConfig, OpenCodeAdapter, openCodeArguments } from './opencode.mjs';
import { spawnWithPrompt } from './process-utils.mjs';

export function validateSshHost(sshHost) {
  if (typeof sshHost !== 'string' || !sshHost || /[^a-zA-Z0-9._-]/.test(sshHost)) {
    throw new HubError(400, 'INVALID_INPUT', '请填写有效的 SSH 主机别名（字母、数字、点、下划线或短横线）');
  }
}

export function validateRemoteBin(remoteBin) {
  if (typeof remoteBin !== 'string' || !remoteBin || /[^a-zA-Z0-9_./-]/.test(remoteBin) || remoteBin.startsWith('-')) {
    throw new HubError(400, 'INVALID_INPUT', '远端命令路径仅接受字母、数字、点、下划线、斜杠或短横线');
  }
}

export function remoteOpenCodeConfig({ cwd, model, extra_config_json }) {
  if (typeof cwd !== 'string' || !cwd.startsWith('/') || /[\0\r\n]/.test(cwd)) {
    throw new HubError(400, 'INVALID_INPUT', 'opencode-ssh 的工作目录必须是 POSIX 绝对路径');
  }
  const extra = JSON.parse(extra_config_json ?? '{}') ?? {};
  const { sshHost, remoteBin = 'opencode', useKeyProxy = false, standaloneCli = false } = extra;
  let { keyProxyProvider } = extra;
  if (keyProxyProvider === undefined) {
    const modelProvider = typeof model === 'string' && model.includes('/') ? model.split('/')[0].trim() : null;
    keyProxyProvider = isKeyProxyProvider(modelProvider) ? modelProvider : 'opencode-go';
  }
  validateSshHost(sshHost);
  validateRemoteBin(remoteBin);
  if (typeof useKeyProxy !== 'boolean') throw new HubError(400, 'INVALID_INPUT', 'useKeyProxy 必须为布尔值');
  if (!isKeyProxyProvider(keyProxyProvider)) throw new HubError(400, 'INVALID_INPUT', 'keyProxyProvider 无效');
  if (extra.keyProxyKeyId !== undefined && extra.keyProxyKeyId !== null && !isKeyProxyKeyId(extra.keyProxyKeyId)) {
    throw new HubError(400, 'INVALID_INPUT', 'keyProxyKeyId 无效');
  }
  const keyProxyKeyId = isKeyProxyKeyId(extra.keyProxyKeyId) ? extra.keyProxyKeyId.trim() : null;
  if (typeof standaloneCli !== 'boolean') throw new HubError(400, 'INVALID_INPUT', 'standaloneCli 必须为布尔值');
  return { sshHost, remoteBin, useKeyProxy, keyProxyProvider, keyProxyKeyId, standaloneCli };
}

export const shellQuote = value => "'" + value.replaceAll("'", "'\\''") + "'";

function standaloneArguments(agent, remoteBin) {
  const args = [shellQuote(remoteBin), 'run', '--format', 'json', '--standalone'];
  if (agent.session_id) args.push('--session', shellQuote(agent.session_id));
  if (agent.model) args.push('--model', shellQuote(agent.model + (agent.effort ? '#' + agent.effort : '')));
  return args.join(' ');
}

export class OpenCodeSshAdapter extends OpenCodeAdapter {
  #ports = new Map();

  constructor({ command = 'ssh', env, keyProxy = null, tunnelPortStart = 18910, tunnelPortEnd = 18999 } = {}) {
    super({ command, env });
    this.keyProxy = keyProxy;
    this.tunnelPortStart = tunnelPortStart;
    this.tunnelPortEnd = tunnelPortEnd;
  }

  prepare(agent) {
    if (!remoteOpenCodeConfig(agent).useKeyProxy) return;
    if (!this.keyProxy) throw new HubError(400, 'KEY_PROXY_NOT_CONFIGURED', '未配置本机密钥代理');
    return this.keyProxy.ensureStarted();
  }

  buildArgs(agent, { attachments = [], tunnel } = {}) {
    if (attachments.length) {
      throw new HubError(400, 'REMOTE_ATTACHMENTS_UNSUPPORTED', 'opencode-ssh 无法接收本机图片附件');
    }
    const { sshHost, remoteBin, standaloneCli } = remoteOpenCodeConfig(agent);
    const remote = standaloneCli ? standaloneArguments(agent, remoteBin)
      : [remoteBin, ...openCodeArguments(agent)].map(shellQuote).join(' ');
    const args = [
      '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15',
      '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=3',
    ];
    let env = 'OPENCODE_DISABLE_AUTOUPDATE=true ';
    if (tunnel) {
      const { remotePort, port, provider, token } = tunnel;
      args.push('-o', 'ExitOnForwardFailure=yes', '-R', `127.0.0.1:${remotePort}:127.0.0.1:${port}`);
      const providerMeta = tunnel.providerMeta ?? this.keyProxy?.getProviderConfig?.(provider) ?? null;
      const providerConfig = buildOpenCodeProviderConfig(provider, providerMeta, {
        baseURL: `http://127.0.0.1:${remotePort}/proxy/${provider}`,
        apiKey: token,
        activeModel: agent.model,
      });
      env += 'OPENCODE_CONFIG_CONTENT=' + shellQuote(JSON.stringify({ provider: { [provider]: providerConfig } })) + ' ';
    }
    // Explicit launcher wrappers retain the command format they received before.
    const prefix = /^ssh(?:\.exe)?$/i.test(basename(this.command))
      ? 'env ' + env
      : env + 'exec ';
    const cd = standaloneCli ? 'cd ' + shellQuote(agent.cwd) + ' && ' : '';
    return [...args, '--', sshHost, cd + prefix + remote];
  }

  start(agent, prompt, { attachments = [], runId } = {}) {
    const { sshHost, useKeyProxy, keyProxyProvider, keyProxyKeyId } = remoteOpenCodeConfig(agent);
    const launch = tunnel => spawnWithPrompt(this.command, this.buildArgs(agent, { attachments, tunnel }),
      { input: prompt, env: this.env });
    if (!useKeyProxy || attachments.length) return launch();
    if (!this.keyProxy) throw new HubError(400, 'KEY_PROXY_NOT_CONFIGURED', '未配置本机密钥代理');
    if (!this.keyProxy.port) throw new HubError(503, 'KEY_PROXY_NOT_RUNNING', '本机密钥代理尚未启动');

    const ports = this.#ports.get(sshHost) ?? new Set();
    let remotePort = this.tunnelPortStart;
    while (remotePort <= this.tunnelPortEnd && ports.has(remotePort)) remotePort++;
    if (remotePort > this.tunnelPortEnd) throw new HubError(503, 'SSH_TUNNEL_PORTS_EXHAUSTED', '远端 SSH 转发端口已用完');
    ports.add(remotePort);
    this.#ports.set(sshHost, ports);
    let auth;
    let released = false;
    const cleanup = () => {
      if (released) return;
      released = true;
      auth?.revoke();
      ports.delete(remotePort);
      if (!ports.size) this.#ports.delete(sshHost);
    };
    try {
      auth = this.keyProxy.issueToken({
        agentId: agent.id, runId, provider: keyProxyProvider,
        ...(keyProxyKeyId ? { preferredKeyId: keyProxyKeyId } : {}),
      });
      const child = launch({ ...auth, remotePort });
      child.once('close', cleanup);
      child.once('error', cleanup);
      return child;
    } catch (error) {
      cleanup();
      throw error;
    }
  }
}
