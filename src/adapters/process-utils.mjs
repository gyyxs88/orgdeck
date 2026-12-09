import { spawn } from 'node:child_process';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { delimiter, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const windows = process.platform === 'win32';
export const hubMcpArgs = [fileURLToPath(new URL('../mcp-server.mjs', import.meta.url))];
export const hubMcpArgsFor = (agent, hubContext = null) => {
  if (hubContext?.scope === 'approval') return [...hubMcpArgs, '--approval'];
  return agent?.role === 'worker' ? [...hubMcpArgs, '--worker'] : hubMcpArgs;
};
export const hubEnvNames = ['AGENT_HUB_URL', 'AGENT_HUB_TOKEN', 'AGENT_HUB_CALLER_ID', 'AGENT_HUB_CALLER_RUN_ID'];
const isFile = candidate => statSync(candidate, { throwIfNoEntry: false })?.isFile();

export function hubEnvironment(context, env = process.env) {
  if (!context) return env;
  const { url, token, callerId, runId } = context;
  return {
    ...env, AGENT_HUB_URL: url, AGENT_HUB_TOKEN: token, AGENT_HUB_CALLER_ID: callerId,
    AGENT_HUB_CALLER_RUN_ID: runId,
  };
}

export function resolveCommand(command, cwd = process.cwd(), env = process.env) {
  const names = extname(command) ? [command] : ['.exe', '.cmd', '.bat'].map(ext => command + ext);
  if (isAbsolute(command) || /[/\\]/.test(command)) {
    return names.map(name => resolve(cwd, name)).find(isFile) || resolve(cwd, command);
  }
  const path = Object.entries(env).find(([key]) => key.toLowerCase() === 'path')?.[1];
  for (const dir of (path ?? '').split(delimiter)) {
    if (!dir) continue;
    const found = names.map(name => resolve(dir.replace(/^"|"$/g, ''), name)).find(isFile);
    if (found) return found;
  }
  return command;
}

const codexWinTargets = {
  x64: { pkg: '@openai/codex-win32-x64', triple: 'x86_64-pc-windows-msvc' },
  arm64: { pkg: '@openai/codex-win32-arm64', triple: 'aarch64-pc-windows-msvc' },
};

export function resolveCodexNativeBinary(script) {
  if (!windows || typeof script !== 'string') return null;
  if (!/[\\/]@openai[\\/]codex[\\/]bin[\\/]codex\.js$/i.test(script)) return null;
  const target = codexWinTargets[process.arch];
  if (!target) return null;
  const packageRoot = dirname(dirname(script));
  let executable = null;
  try {
    const req = createRequire(script);
    const pkgJson = req.resolve(target.pkg + '/package.json');
    const candidate = join(dirname(pkgJson), 'vendor', target.triple, 'bin', 'codex.exe');
    if (isFile(candidate)) executable = candidate;
  } catch { /* fall back to vendored layout check */ }
  if (!executable) {
    const vendored = join(packageRoot, 'vendor', target.triple, 'bin', 'codex.exe');
    if (isFile(vendored)) executable = vendored;
  }
  if (!executable) return null;
  let canonicalRoot = packageRoot;
  try { canonicalRoot = realpathSync(packageRoot); } catch { /* keep lexical path */ }
  const envOverrides = { CODEX_MANAGED_PACKAGE_ROOT: canonicalRoot };
  if (/[\\/]node_modules[\\/]/i.test(canonicalRoot) && !/[\\/](?:\.pnpm|bun)[\\/]/i.test(canonicalRoot)) {
    envOverrides.CODEX_MANAGED_BY_NPM = '1';
  }
  return { command: executable, envOverrides };
}

export function resolveNpmShim(command, env = process.env) {
  if (!/\.cmd$/i.test(command) || !isFile(command)) return null;
  const shim = readFileSync(command, 'utf8');
  if (!/^SET dp0=%~dp0\s*$/im.test(shim)) return null;
  const dir = dirname(command);
  const native = shim.match(/^"%dp0%[\\/](node_modules[\\/][^"\r\n]+\.exe)"\s+%\*\s*$/im)?.[1];
  if (native) {
    const executable = join(dir, ...native.split(/[\\/]/));
    if (isFile(executable)) return { command: executable };
  }
  const entry = shim.match(/"%_prog%"\s+"%dp0%[\\/](node_modules[\\/][^"\r\n]+\.[cm]?js)"\s+%\*/i)?.[1];
  if (!entry) return null;
  const script = join(dir, ...entry.split(/[\\/]/));
  if (!isFile(script)) return null;
  const codexNative = resolveCodexNativeBinary(script);
  if (codexNative) return codexNative;
  const bundledNode = join(dir, 'node.exe');
  const node = isFile(bundledNode) ? bundledNode : resolveCommand('node', dir, env);
  return { command: node === 'node' ? process.execPath : node, script };
}

function escapeCmd(value) {
  return value.replace(/[()[\]%!^"<>&|;, *?\x60]/g, '^$&');
}

function escapeCmdArg(value) {
  // Quote for the native argv parser, then protect that quoted argument from cmd.exe.
  const quoted = value.replace(/(\\*)$/, '$1$1');
  return escapeCmd('"' + quoted + '"');
}

export function spawnPiped(command, args, { cwd, env = process.env }) {
  const childEnv = {};
  for (const [k, v] of Object.entries(env ?? {})) {
    if (k.toUpperCase() === 'ORGDECK_APPROVAL_ADMIN_TOKEN') continue;
    childEnv[k] = v;
  }
  const options = { cwd, env: childEnv, windowsHide: true, detached: !windows, stdio: 'pipe' };
  if (windows) {
    command = resolveCommand(command, cwd, env);
    const shim = resolveNpmShim(command, env);
    if (shim) {
      command = shim.command;
      if (shim.script) args = [shim.script, ...args];
      if (shim.envOverrides) Object.assign(childEnv, shim.envOverrides);
    }
    if (/\.(cmd|bat)$/i.test(command)) {
      // Batch shims expand %* again. Embedded quotes can expose shell metacharacters on that pass.
      if ([command, ...args].some(arg => /["\r\n\0]/.test(arg))) {
        throw new Error('Quotes, newlines and NUL are unsupported in .cmd arguments');
      }
      const line = [escapeCmd(command), ...args.map(escapeCmdArg)].join(' ');
      const shell = env.ComSpec || join(process.env.SystemRoot, 'System32', 'cmd.exe');
      args = ['/d', '/v:off', '/s', '/c', '"' + line + '"'];
      command = shell;
      options.windowsVerbatimArguments = true;
    }
  }
  const child = spawn(command, args, options);
  child.stdin.on('error', error => { child.inputError = error; });
  return child;
}

export function spawnWithPrompt(command, args, { input, ...options }) {
  const child = spawnPiped(command, args, options);
  child.stdin.end(input, 'utf8');
  return child;
}

export async function* readLines(stream) {
  yield* createInterface({ input: stream, crlfDelay: Infinity });
}

export async function* readNdjson(stream) {
  for await (const line of readLines(stream)) {
    let value;
    try { value = JSON.parse(line); } catch { /* Keep the original line for diagnostics. */ }
    yield { line, value };
  }
}

export async function settlesWithin(promise, ms) {
  let timer;
  try {
    return await Promise.race([promise.then(() => true), new Promise(resolve => { timer = setTimeout(resolve, ms, false); })]);
  } finally {
    clearTimeout(timer);
  }
}

export function killProcessTree(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new TypeError('Invalid process ID');
  if (!windows) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
      try { process.kill(pid, 'SIGKILL'); } catch (fallback) {
        if (fallback.code !== 'ESRCH') throw fallback;
      }
    }
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const killer = spawn(join(process.env.SystemRoot, 'System32', 'taskkill.exe'),
      ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    killer.once('error', reject);
    killer.once('close', code => {
      if (code === 0) return resolve();
      try {
        process.kill(pid, 0);
        reject(new Error('taskkill failed (exit ' + code + ')'));
      } catch (error) {
        if (error.code === 'ESRCH') resolve();
        else reject(error);
      }
    });
  });
}
