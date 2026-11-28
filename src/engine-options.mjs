import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { killProcessTree, spawnWithPrompt } from './adapters/process-utils.mjs';

export const efforts = ['low', 'medium', 'high', 'xhigh', 'max'];
const primaryCodex = ['gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6.2-astra'];
const claudeAliases = ['sonnet', 'opus', 'haiku'];
const openCodeEfforts = ['low', 'medium', 'high', 'max'];
const primaryOpenCode = [
  'opencode-go/deepseek-v4.1-flash', 'opencode-go/deepseek-v4-pro',
  'opencode-go/kimi-k3.1-pro', 'opencode-go/mimo-v2.6-pro', 'opencode/deepseek-v4.1-flash-free',
];
const withLabels = ids => ids.map(id => ({ id, label: id }));
const fallbackAgy = [
  { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
  { id: 'gemini-4-carbon-medium', label: 'Gemini 4 Carbon (Medium)' },
  { id: 'gemini-3.8-flash-low', label: 'Gemini 3.8 Flash (Low)' },
];

function uniqueModels(models) {
  return [...new Map(models.map(model => [model.id, model])).values()];
}

export function parseAgyModels(output) {
  const models = [];
  for (const line of output.split(/\r?\n/)) {
    const [id, label] = line.split('\t').map(value => value.trim());
    if (/^[\w.-]+$/.test(id) && label) models.push({ id, label });
  }
  return uniqueModels(models);
}

export function parseCodexCatalog(catalog) {
  const entries = Array.isArray(catalog) ? catalog : catalog?.models;
  if (!Array.isArray(entries)) return [];
  const models = [];
  for (const entry of entries) {
    const id = entry?.slug ?? entry?.id;
    if (typeof id !== 'string' || !id.trim() || ['hide', 'hidden'].includes(entry.visibility)) continue;
    const label = entry.display_name ?? entry.label ?? entry.name;
    models.push({ id, label: typeof label === 'string' && label.trim() ? label : id });
  }
  const rank = id => {
    const index = primaryCodex.indexOf(id);
    return index < 0 ? primaryCodex.length : index;
  };
  return uniqueModels(models).sort((a, b) => rank(a.id) - rank(b.id));
}

export function parseClaudeSettings(settings, env = {}) {
  const modelKeys = ['ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL',
    'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL'];
  const configured = [
    settings?.model, ...Object.keys(settings?.modelSettings ?? {}),
    ...modelKeys.flatMap(key => [settings?.env?.[key], env[key]]),
  ];
  const models = configured.flatMap(id => typeof id === 'string' && /^[\w./:@+\[\]-]+$/.test(id.trim()) ? [id.trim()] : []);
  return withLabels([...new Set([...claudeAliases, ...models])]);
}

export function parseOpenCodeModels(output) {
  const models = output.split(/\r?\n/).map(line => line.trim())
    .filter(line => /^[\w.-]+\/[\w./:@+-]+$/.test(line));
  const rank = id => {
    const index = primaryOpenCode.indexOf(id);
    return index < 0 ? primaryOpenCode.length : index;
  };
  return withLabels([...new Set(models)].sort((a, b) => rank(a) - rank(b)));
}

function modelsOutput(command, env) {
  return new Promise((resolve, reject) => {
    const child = spawnWithPrompt(command, ['models'], { env });
    const timer = setTimeout(() => {
      if (child.pid) killProcessTree(child.pid).catch(() => child.kill());
      reject(new Error(command + ' models timed out'));
    }, 8000);
    let output = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
    child.stderr.resume();
    child.once('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', code => {
      clearTimeout(timer);
      if (code === 0) resolve(output);
      else reject(new Error(command + ' models failed'));
    });
  });
}

async function discoverCodex(codexDir) {
  for (const file of ['models_cache.json', 'opencodex-catalog.json']) {
    try {
      const models = parseCodexCatalog(JSON.parse(await readFile(join(codexDir, file), 'utf8')));
      if (models.length) return models;
    } catch { /* Try the next local catalog. */ }
  }
  return withLabels(primaryCodex);
}

async function discoverClaude(claudeDir) {
  let settings;
  try { settings = JSON.parse(await readFile(join(claudeDir, 'settings.json'), 'utf8')); } catch { /* Alias fallback. */ }
  return parseClaudeSettings(settings, process.env);
}

export function createEngineOptions({
  loadAgy = () => modelsOutput('agy'),
  loadOpenCode = () => modelsOutput('opencode', { ...process.env, OPENCODE_DISABLE_AUTOUPDATE: 'true' }),
  codexDir = process.env.CODEX_HOME || join(homedir(), '.codex'),
  claudeDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), ttlMs = 300000,
} = {}) {
  let cached;
  let expires = 0;
  let loading;
  return async (refresh = false) => {
    if (loading) return loading;
    if (!refresh && Date.now() < expires) return cached;
    loading = Promise.all([
      Promise.resolve().then(loadAgy).then(parseAgyModels).catch(() => []),
      discoverCodex(codexDir),
      discoverClaude(claudeDir),
      Promise.resolve().then(loadOpenCode).then(parseOpenCodeModels).catch(() => []),
    ]).then(([agy, codex, claude, openCode]) => {
      const openCodeOptions = { models: openCode.length ? openCode : withLabels(primaryOpenCode),
        efforts: openCodeEfforts, serviceTiers: [], supportsServiceTier: false };
      cached = {
        agy: { models: agy.length ? agy : fallbackAgy, efforts, serviceTiers: [], supportsServiceTier: false },
        codex: { models: codex, efforts, serviceTiers: withLabels(['fast', 'ultrafast']), supportsServiceTier: true },
        claude: { models: claude, efforts, serviceTiers: [], supportsServiceTier: false },
        opencode: openCodeOptions,
        'opencode-ssh': openCodeOptions,
      };
      expires = Date.now() + ttlMs;
      return cached;
    }).finally(() => {
      loading = undefined;
    });
    return loading;
  };
}
