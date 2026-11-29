import { createReadStream, statSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { shellQuote, validateRemoteBin, validateSshHost } from './adapters/opencode-ssh.mjs';
import { spawnPiped } from './adapters/process-utils.mjs';
import { HubError } from './hub-error.mjs';

const probeTimeoutMs = 15000;
const bootstrapTimeoutMs = 120000;
const probeMarker = 'orgdeck-opencode';
const methods = ['auto', 'installer', 'upload'];
const installer = "OPENCODE_NO_MODIFY_PATH=1 bash -o pipefail -c " +
  shellQuote('curl -fsSL https://opencode.ai/install | bash -s -- --no-modify-path');

function runSsh(sshHost, script, { command, env, timeoutMs }, inputPath) {
  return new Promise(resolve => {
    let child;
    try {
      const args = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10'];
      if (inputPath) args.push('-T');
      child = spawnPiped(command, [...args, '--', sshHost, script], { env });
    } catch (error) {
      resolve({ ok: false, stdout: '', stderr: '', error: error.message });
      return;
    }

    let stdout = '';
    let stderr = '';
    let failure;
    let inputDone;
    const timer = setTimeout(() => {
      failure = 'SSH 命令执行超时';
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.once('error', error => { failure ??= error.message; });
    child.once('close', async code => {
      clearTimeout(timer);
      await inputDone;
      const error = failure ?? (code !== 0 ? stderr.trim() || 'SSH exit ' + code : undefined);
      resolve({ ok: !error, stdout, stderr, error });
    });
    if (inputPath) {
      inputDone = pipeline(createReadStream(inputPath), child.stdin).catch(error => {
        failure ??= error.message;
        child.kill('SIGKILL');
      });
    } else child.stdin.end();
  });
}

function probeScript(remoteBin, extraBin) {
  return `BIN=${remoteBin}
case "$BIN" in
  */*) FOUND="$BIN" ;;
  *) FOUND=$(command -v "$BIN" 2>/dev/null) ;;
esac
if [ ! -f "$FOUND" ] || [ ! -x "$FOUND" ]; then
  FOUND=
  for CANDIDATE in "$HOME/.opencode/bin/opencode" "$HOME/.local/bin/opencode" /usr/local/bin/opencode${extraBin ? ' ' + extraBin : ''}; do
    if [ -f "$CANDIDATE" ] && [ -x "$CANDIDATE" ]; then FOUND="$CANDIDATE"; break; fi
  done
fi
VERSION=
if [ -n "$FOUND" ]; then VERSION=$("$FOUND" --version 2>/dev/null) || VERSION=; fi
HAS_CURL=0; command -v curl >/dev/null 2>&1 && HAS_CURL=1
HAS_BWRAP=0; command -v bwrap >/dev/null 2>&1 && HAS_BWRAP=1
printf '${probeMarker}\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n' "$(uname -s)" "$(uname -m)" "$FOUND" "$HAS_CURL" "$HAS_BWRAP" "$VERSION"`;
}

async function probe(sshHost, remoteBin, options, extraBin) {
  const result = await runSsh(sshHost, probeScript(remoteBin, extraBin), options);
  const line = result.stdout.split(/\r?\n/).find(value => value.startsWith(probeMarker + '\t'));
  const [, os, arch, binPath, curl, bwrap, version] = line?.split('\t') ?? [];
  const reachable = Boolean(result.ok && os && arch);
  return {
    sshHost, reachable, os: reachable ? os : null, arch: reachable ? arch : null,
    installed: reachable && Boolean(binPath), binPath: reachable ? binPath || null : null,
    version: reachable ? version?.trim() || null : null,
    hasCurl: reachable && curl === '1', hasBwrap: reachable && bwrap === '1',
    ...(!reachable && { error: result.error || '无法解析远端 OpenCode 探测结果' }),
  };
}

export async function probeRemoteOpenCode(sshHost, {
  remoteBin = 'opencode', command = 'ssh', env, timeoutMs = probeTimeoutMs,
} = {}) {
  validateSshHost(sshHost);
  validateRemoteBin(remoteBin);
  return probe(sshHost, shellQuote(remoteBin), { command, env, timeoutMs });
}

function installDirectory(value) {
  if (typeof value !== 'string' || !/^(?:\$HOME)?\/[a-zA-Z0-9_./-]*$/.test(value) ||
      value.split('/').includes('..')) {
    throw new HubError(400, 'INVALID_INPUT', 'installDir 必须为安全的绝对 POSIX 路径或以 $HOME/ 开头');
  }
  const path = value.replace(/\/+$/, '');
  return path.startsWith('$HOME') ? '"$HOME"' + shellQuote(path.slice(5)) : shellQuote(path || '/');
}

function uploadScript(dir, size) {
  return `DIR=${dir}
mkdir -p "$DIR" || exit
TMP=$(mktemp "$DIR/opencode.tmp.XXXXXXXX") || exit
trap 'rm -f "$TMP"' EXIT
cat > "$TMP" || exit
SIZE=$(wc -c < "$TMP") || exit
if [ "$SIZE" -ne ${size} ]; then echo 'Incomplete OpenCode upload' >&2; exit 1; fi
chmod 700 "$TMP" && mv -f "$TMP" "$DIR/opencode"`;
}

export async function bootstrapRemoteOpenCode(sshHost, {
  method = 'auto', installDir = '$HOME/.opencode/bin', localBinaryPath = null,
  command = 'ssh', env, timeoutMs = bootstrapTimeoutMs,
} = {}) {
  validateSshHost(sshHost);
  if (!methods.includes(method)) throw new HubError(400, 'INVALID_INPUT', '无效的 OpenCode 安装方式');
  const dir = installDirectory(installDir);
  if (localBinaryPath !== null && (typeof localBinaryPath !== 'string' || !localBinaryPath || localBinaryPath.includes('\0'))) {
    throw new HubError(400, 'INVALID_INPUT', 'localBinaryPath 必须为本机二进制文件路径');
  }
  const deadline = Date.now() + timeoutMs;
  const options = limit => ({ command, env, timeoutMs: Math.max(1, Math.min(limit, deadline - Date.now())) });
  const defaultBin = shellQuote('opencode');
  const uploadBin = dir + '/opencode';
  const first = await probe(sshHost, defaultBin, options(probeTimeoutMs), method !== 'installer' ? uploadBin : undefined);
  if (first.installed) {
    return { ok: true, alreadyInstalled: true, binPath: first.binPath, version: first.version, method: 'existing' };
  }
  if (!first.reachable) return { ok: false, binPath: null, version: null, method, alreadyInstalled: false, log: first.error };

  const file = method !== 'installer' && localBinaryPath && statSync(localBinaryPath, { throwIfNoEntry: false });
  const upload = method === 'upload' || (method === 'auto' && Boolean(file));
  method = upload ? 'upload' : 'installer';
  if (upload && !file?.isFile()) throw new HubError(400, 'INVALID_INPUT', 'localBinaryPath 必须是可读取的普通文件');
  if (!upload && !first.hasCurl) {
    return { ok: false, binPath: null, version: null, method, alreadyInstalled: false, log: '远端未安装 curl' };
  }
  const result = await runSsh(sshHost, upload ? uploadScript(dir, file.size) : installer, options(timeoutMs),
    upload ? localBinaryPath : undefined);
  const log = [result.stdout.trim(), result.stderr.trim(), result.error].filter(Boolean);
  const after = result.ok ? await probe(sshHost, upload ? uploadBin : defaultBin, options(probeTimeoutMs)) : {};
  if (after.error) log.push(after.error);
  if (result.ok && !after.version && !after.error) log.push('未能确认远端 OpenCode 版本');
  return {
    ok: result.ok && after.installed && Boolean(after.version), binPath: after.binPath ?? null,
    version: after.version ?? null, method, alreadyInstalled: false, log: [...new Set(log)].join('\n'),
  };
}
