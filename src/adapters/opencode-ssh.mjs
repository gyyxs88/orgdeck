import { basename } from 'node:path';
import { HubError } from '../hub-error.mjs';
import { OpenCodeAdapter, openCodeArguments } from './opencode.mjs';
import { spawnWithPrompt } from './process-utils.mjs';

export function remoteOpenCodeConfig({ cwd, extra_config_json }) {
  if (typeof cwd !== 'string' || !cwd.startsWith('/') || /[\0\r\n]/.test(cwd)) {
    throw new HubError(400, 'INVALID_INPUT', 'opencode-ssh 的工作目录必须是 POSIX 绝对路径');
  }
  const { sshHost, remoteBin = 'opencode' } = JSON.parse(extra_config_json ?? '{}') ?? {};
  if (typeof sshHost !== 'string' || !sshHost || /[^a-zA-Z0-9._-]/.test(sshHost)) {
    throw new HubError(400, 'INVALID_INPUT', '请填写有效的 SSH 主机别名（字母、数字、点、下划线或短横线）');
  }
  if (typeof remoteBin !== 'string' || !remoteBin || /[^a-zA-Z0-9_./-]/.test(remoteBin) || remoteBin.startsWith('-')) {
    throw new HubError(400, 'INVALID_INPUT', '远端命令路径仅接受字母、数字、点、下划线、斜杠或短横线');
  }
  return { sshHost, remoteBin };
}

const shellQuote = value => "'" + value.replaceAll("'", "'\\''") + "'";

export class OpenCodeSshAdapter extends OpenCodeAdapter {
  constructor({ command = 'ssh', env } = {}) {
    super({ command, env });
  }

  buildArgs(agent, { attachments = [] } = {}) {
    if (attachments.length) {
      throw new HubError(400, 'REMOTE_ATTACHMENTS_UNSUPPORTED', 'opencode-ssh 无法接收本机图片附件');
    }
    const { sshHost, remoteBin } = remoteOpenCodeConfig(agent);
    const remote = [remoteBin, ...openCodeArguments(agent)].map(shellQuote).join(' ');
    // Explicit launcher wrappers retain the command format they received before.
    const prefix = /^ssh(?:\.exe)?$/i.test(basename(this.command))
      ? 'env OPENCODE_DISABLE_AUTOUPDATE=true '
      : 'OPENCODE_DISABLE_AUTOUPDATE=true exec ';
    return ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', '--', sshHost, prefix + remote];
  }

  start(agent, prompt, { attachments = [] } = {}) {
    return spawnWithPrompt(this.command, this.buildArgs(agent, { attachments }), { input: prompt, env: this.env });
  }
}
