import { realpathSync, statSync } from 'node:fs';
import { extname, isAbsolute } from 'node:path';
import { killProcessTree, spawnPiped } from './adapters/process-utils.mjs';
import { HubError } from './hub-error.mjs';

const metadata = {
  agy: { command: 'agy', npmPackage: null, nativeUpgradeArgs: ['update'], label: 'Antigravity CLI (agy)' },
  codex: { command: 'codex', npmPackage: '@openai/codex', nativeUpgradeArgs: ['update'], label: 'OpenAI Codex CLI' },
  claude: { command: 'claude', npmPackage: '@anthropic-ai/claude-code', nativeUpgradeArgs: ['update'], label: 'Claude Code CLI' },
  opencode: { command: 'opencode', npmPackage: 'opencode-ai', nativeUpgradeArgs: ['upgrade'], label: 'OpenCode CLI' },
};
export const cliEngines = Object.freeze(Object.keys(metadata));
const checkTimeoutMs = 10000;
const outputLimit = 4000;
const windowsExtensions = ['.exe', '.cmd', '.bat', '.com', ''];
const core = String.raw`(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)`;
const identifiers = String.raw`[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*`;
const version = new RegExp(String.raw`^${core}(?:-(${identifiers}))?(?:\+${identifiers})?$`);
const versionInOutput = new RegExp(String.raw`\bv?(${core}(?:-${identifiers})?)(?!\d|\.\d)`, 'i');

export function parseSemver(text) {
  return typeof text === 'string' ? versionInOutput.exec(text)?.[1] ?? null : null;
}

function versionParts(value) {
  const match = typeof value === 'string' && version.exec(value);
  if (!match) return null;
  const prerelease = match[4]?.split('.');
  if (prerelease?.some(id => /^0\d+$/.test(id))) return null;
  return { numbers: match.slice(1, 4).map(BigInt), prerelease };
}

const order = (a, b) => a === b ? 0 : a < b ? -1 : 1;

export function compareSemver(a, b) {
  const left = versionParts(a);
  const right = versionParts(b);
  if (!left || !right) return null;
  for (let i = 0; i < 3; i++) {
    const difference = order(left.numbers[i], right.numbers[i]);
    if (difference) return difference;
  }
  if (!left.prerelease || !right.prerelease) return order(Boolean(right.prerelease), Boolean(left.prerelease));
  for (let i = 0; i < Math.min(left.prerelease.length, right.prerelease.length); i++) {
    const first = left.prerelease[i];
    const second = right.prerelease[i];
    if (first === second) continue;
    const firstNumeric = /^\d+$/.test(first);
    const secondNumeric = /^\d+$/.test(second);
    if (firstNumeric !== secondNumeric) return firstNumeric ? -1 : 1;
    return firstNumeric ? order(BigInt(first), BigInt(second)) : order(first, second);
  }
  return order(left.prerelease.length, right.prerelease.length);
}

export function detectInstallMethod(binaryPath, npmPackage) {
  if (!npmPackage || typeof binaryPath !== 'string') return 'native';
  const npmPath = /(?:^|[\\/])(?:\.?npm(?:-global)?|node_modules)(?=[\\/]|$)/i;
  if (npmPath.test(binaryPath)) return 'npm';
  try {
    if (npmPath.test(realpathSync(binaryPath))) return 'npm';
  } catch { /* The executable may have been moved or removed. */ }
  return 'native';
}

function engineMetadata(engine) {
  if (!cliEngines.includes(engine)) throw new HubError(400, 'INVALID_INPUT', '无效字段：engine');
  return metadata[engine];
}

export function buildUpgradeCommand(engine, installMethod) {
  const { command, npmPackage, nativeUpgradeArgs } = engineMetadata(engine);
  if (installMethod === 'npm' && npmPackage) {
    return { command: 'npm', args: ['install', '-g', npmPackage + '@latest', '--no-audit', '--no-fund'] };
  }
  return { command, args: [...nativeUpgradeArgs] };
}

function runProcess(command, args, { timeoutMs, limit = outputLimit }) {
  return new Promise(resolve => {
    const env = command === 'opencode' && args[0] === '--version'
      ? { ...process.env, OPENCODE_DISABLE_AUTOUPDATE: 'true' } : process.env;
    const child = spawnPiped(command, args, { env });
    let output = '';
    let error;
    let stopping;
    const timer = setTimeout(() => {
      error = '命令执行超时';
      if (child.pid) stopping = killProcessTree(child.pid).catch(() => child.kill());
    }, timeoutMs);
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8').on('data', chunk => { output = (output + chunk).slice(-limit); });
    }
    child.once('error', cause => { error ??= cause.message; });
    child.once('close', async status => {
      clearTimeout(timer);
      await stopping;
      resolve({ status, output, error });
    });
    child.stdin.end();
  });
}

export function selectBinaryPath(output, platform = process.platform) {
  const files = output.split(/\r?\n/).map(line => line.trim())
    .filter(path => isAbsolute(path) && statSync(path, { throwIfNoEntry: false })?.isFile());
  if (platform !== 'win32') return files[0] ?? null;
  for (const extension of windowsExtensions) {
    const file = files.find(path => extname(path).toLowerCase() === extension);
    if (file) return file;
  }
  return null;
}

async function findBinary(command) {
  const lookup = process.platform === 'win32' ? 'where.exe' : 'which';
  const { status, output } = await runProcess(lookup, [command], { timeoutMs: checkTimeoutMs, limit: Infinity });
  if (status !== 0) return null;
  return selectBinaryPath(output);
}

export function createCliManager({
  runCommand = runProcess, resolveBinary = findBinary, cacheTtlMs = 5 * 60 * 1000,
  upgradeTimeoutMs = 10 * 60 * 1000, onBeforeUpgrade, onAfterUpgrade,
} = {}) {
  const cache = new Map(cliEngines.map(engine => [engine, {}]));
  const upgrading = new Set();

  function isUpgrading(engine) { return upgrading.has(engine); }

  async function run(command, args, timeoutMs) {
    try {
      const result = await runCommand(command, args, { timeoutMs });
      const status = result.status ?? result.exitCode ?? result.code ?? null;
      const output = result.output ?? [result.stdout, result.stderr].filter(Boolean).join('\n');
      return { status, output: output.slice(-outputLimit), error: result.error };
    } catch (error) {
      return { status: null, output: '', error: error.message };
    }
  }

  async function readVersion(command, args, title, errors) {
    const { status, output, error } = await run(command, args, checkTimeoutMs);
    const parsed = status === 0 && !error ? parseSemver(output) : null;
    if (!parsed) errors.push(title + '：' + (error || output.trim() || (status === 0 ? '未返回版本号' : '退出码 ' + status)));
    return parsed;
  }

  async function inspect(engine) {
    const { command, label, npmPackage } = metadata[engine];
    const errors = [];
    let binaryPath = null;
    try { binaryPath = await resolveBinary(command) || null; } catch (error) { errors.push(error.message); }
    const installed = Boolean(binaryPath);
    const [currentVersion, latestVersion] = await Promise.all([
      installed ? readVersion(command, ['--version'], '本地版本检查失败', errors) : null,
      npmPackage ? readVersion('npm', ['view', npmPackage, 'version'], 'npm 最新版本检查失败', errors) : null,
    ]);
    return {
      engine, label, command, npmPackage, binaryPath, installed, currentVersion, latestVersion,
      installMethod: installed ? detectInstallMethod(binaryPath, npmPackage) : null,
      hasUpdate: Boolean(currentVersion && latestVersion && compareSemver(currentVersion, latestVersion) === -1),
      canCheckLatest: Boolean(npmPackage), canUpgrade: installed || Boolean(npmPackage), checkError: errors.join('\n') || null,
    };
  }

  function check(engine, refresh) {
    const entry = cache.get(engine);
    if (!refresh && entry.result && Date.now() < entry.expires) return entry.result;
    entry.pending ??= inspect(engine).then(result => {
      entry.result = result;
      entry.expires = Date.now() + cacheTtlMs;
      return result;
    }).finally(() => { entry.pending = undefined; });
    return entry.pending;
  }

  async function checkAll({ refresh = false } = {}) {
    const results = await Promise.all(cliEngines.map(engine => {
      if (!isUpgrading(engine)) return check(engine, refresh);
      const { label, command, npmPackage } = metadata[engine];
      return cache.get(engine).result ?? {
        engine, label, command, npmPackage, binaryPath: null, installed: true,
        currentVersion: null, latestVersion: null, installMethod: null, hasUpdate: false,
        canCheckLatest: Boolean(npmPackage), canUpgrade: true, checkError: null, upgrading: true,
      };
    }));
    return results.map(result => ({ ...result, upgrading: result.upgrading ?? isUpgrading(result.engine) }));
  }

  async function upgrade(engine) {
    engineMetadata(engine);
    if (isUpgrading(engine)) throw new HubError(409, 'BUSY', '该引擎正在升级中，请稍候');
    upgrading.add(engine);
    try {
      await onBeforeUpgrade?.(engine);
      const before = await check(engine, true);
      const { npmPackage } = engineMetadata(engine);
      if (!before.installed && !npmPackage) throw new HubError(404, 'NOT_FOUND', '本机未安装该引擎');
      const command = buildUpgradeCommand(engine, before.installed ? before.installMethod : 'npm');
      const { status, output, error } = await run(command.command, command.args, upgradeTimeoutMs);
      const { currentVersion: afterVersion } = await check(engine, true);
      const beforeVersion = before.currentVersion;
      const ok = status === 0 && !error;
      if (ok) await onAfterUpgrade?.(engine);
      return {
        engine, ok, beforeVersion, afterVersion, command, output, status,
        upgraded: Boolean(afterVersion && beforeVersion !== afterVersion),
        ...(!ok && { error: error || '升级命令退出码：' + status }),
      };
    } finally {
      upgrading.delete(engine);
    }
  }

  return { checkAll, upgrade, isUpgrading };
}
