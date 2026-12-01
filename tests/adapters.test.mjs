import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { AgyAdapter } from '../src/adapters/agy.mjs';
import { CodexAdapter } from '../src/adapters/codex.mjs';
import { createAdapterFactory } from '../src/adapters/index.mjs';
import { hubEnvNames, hubMcpArgs, readNdjson, resolveCommand, resolveNpmShim, spawnWithPrompt } from '../src/adapters/process-utils.mjs';

const cwd = 'D:\\项目 A&B';
const config = { cwd, model: 'example', effort: 'xhigh', service_tier: 'fast' };

test('agy new and resumed arguments for all permission modes', () => {
  const a = new AgyAdapter();
  const expected = {
    readonly: ['--mode', 'plan', '--sandbox'],
    workspace: ['--mode', 'accept-edits', '--sandbox'],
    auto: ['--mode', 'auto'],
    full: ['--dangerously-skip-permissions'],
  };
  for (const [permission_mode, flags] of Object.entries(expected)) {
    assert.deepEqual(a.buildArgs({ ...config, permission_mode }), [
      '--print=', '--input-format', 'stream-json', '--output-format', 'stream-json',
      '--model', 'example', '--effort', 'xhigh', ...flags,
    ]);
    const resume = a.buildArgs({ ...config, permission_mode, session_id: 'agy-id',
      extra_config_json: JSON.stringify({ addDirs: [cwd, 'D:\\额外'], project: '项目 1' }) });
    assert.deepEqual(resume.slice(5), [
      '--resume', 'agy-id', '--model', 'example', '--effort', 'xhigh',
      '--add-dir', cwd, '--add-dir', 'D:\\额外', '--project', '项目 1', ...flags,
    ]);
  }
  assert.deepEqual(a.buildArgs({ cwd, model: 'gemini-4-neon-high', effort: 'low', permission_mode: 'workspace' }), [
    '--print=', '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--model', 'gemini-4-neon-high', '--mode', 'accept-edits', '--sandbox',
  ]);
});

test('Codex start and resume use supported flags for every permission mode', () => {
  const a = new CodexAdapter();
  const expected = { readonly: 'read-only', workspace: 'workspace-write', auto: 'danger-full-access', full: 'danger-full-access' };
  const prefix = ['--json', '--skip-git-repo-check'];
  for (const [permission_mode, sandbox] of Object.entries(expected)) {
    const settings = [
      '--model', 'example', '-c', 'model_reasoning_effort=xhigh', '-c', 'service_tier=fast',
      '-c', 'sandbox_mode=' + sandbox, '-c', 'approval_policy=never', '-',
    ];
    assert.deepEqual(a.buildArgs({ ...config, permission_mode }), ['exec', ...prefix, '-C', cwd, ...settings]);
    assert.deepEqual(a.buildArgs({ ...config, permission_mode, session_id: 'thread-id' }), [
      'exec', 'resume', 'thread-id', ...prefix, ...settings,
    ]);
  }
  assert.ok(!a.buildArgs({ cwd }).includes('--model'));
});

async function parseFixture(adapter, filename) {
  const parse = adapter.createParser();
  const result = [];
  for await (const { value } of readNdjson(createReadStream(new URL('fixtures/' + filename, import.meta.url)))) {
    result.push(...parse(value));
  }
  return result;
}

test('agy 1.5.17 captured init, deltas, thinking usage, denied tool, and result', async () => {
  const events = await parseFixture(new AgyAdapter(), 'agy.jsonl');
  assert.match(events.find(e => e.type === 'session').payload.sessionId, /^[\da-f-]{36}$/);
  assert.equal(events.filter(e => e.type === 'text').map(e => e.payload.text).join(''), 'READY\n');
  assert.ok(events.some(e => e.type === 'thought' && e.payload.tokens > 0));
  assert.equal(events.find(e => e.type === 'tool_call').payload.tool_info.name, 'run_command');
  assert.equal(events.find(e => e.type === 'tool_result').payload.state, 'ERROR');
  assert.equal(events.find(e => e.type === 'final').payload.text.trim(), 'READY');
  assert.match(events.find(e => e.type === 'error' && e.payload.fatal).payload.message, /权限被拒绝/);
});

test('Codex 0.172.0 captured thread, messages, MCP tool, reasoning usage and fatal error', async () => {
  const events = await parseFixture(new CodexAdapter(), 'codex.jsonl');
  assert.match(events[0].payload.sessionId, /^[\da-f-]{36}$/);
  assert.deepEqual(events.filter(e => e.type === 'text').map(e => e.payload.text), ['I’ll call the ping tool once.', 'READY']);
  assert.equal(events.find(e => e.type === 'tool_call').payload.tool, 'phase1_ping');
  assert.equal(events.find(e => e.type === 'tool_result').payload.result.content[0].text, 'PHASE1-TOOL-OK');
  assert.equal(events.find(e => e.type === 'final').payload.text, 'READY');
  assert.ok(events.some(e => e.type === 'thought' && e.payload.tokens > 0));
  assert.match(events.find(e => e.type === 'error' && e.payload.fatal).payload.message, /not supported/);
});

test('NDJSON tolerates diagnostics, CRLF, UTF-8 chunks, and a final unterminated line', async () => {
  const input = Buffer.from('diagnostic\r\n{"text":"中文"}\r\n{"last":true}');
  const parsed = [];
  for await (const result of readNdjson(Readable.from([...input].map(byte => Buffer.of(byte))))) parsed.push(result);
  assert.deepEqual(parsed, [
    { line: 'diagnostic', value: undefined },
    { line: '{"text":"中文"}', value: { text: '中文' } },
    { line: '{"last":true}', value: { last: true } },
  ]);
});

test('factory supports mocks and rejects unknown engines', () => {
  const fake = {};
  const get = createAdapterFactory({ agy: fake });
  assert.equal(get('agy'), fake);
  assert.ok(get('codex') instanceof CodexAdapter);
  assert.throws(() => get('unknown'), /Unknown engine/);
});

test('Windows launches .exe and .cmd with UTF-8 stdin and literal arguments', { skip: process.platform !== 'win32' }, async t => {
  mkdirSync('data', { recursive: true });
  const directory = mkdtempSync(join(process.cwd(), 'data/test-路径 & '));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const script = join(directory, '回声.mjs');
  const shim = join(directory, '命令.cmd');
  writeFileSync(script, "import { readFileSync } from 'node:fs'; console.log(JSON.stringify([process.argv.slice(2), readFileSync(0, 'utf8')]));");
  // cmd.exe reads batch source in its current code page, so refer to the UTF-8 test path via argv.
  writeFileSync(shim, '@echo off\r\n"' + process.execPath + '" %*\r\n', 'ascii');
  const env = { ...process.env, PATH: directory + ';' + dirname(process.execPath) };
  assert.equal(resolveCommand('命令', directory, env), shim);
  const input = '中文 & %PATH% ! ^ " \n'.repeat(3000);
  const args = [script, '空 格', 'D:\\甲 & 乙\\', 'a|b>c<x', '%PATH% ! ^'];
  for (const command of [process.execPath, '命令']) {
    const child = spawnWithPrompt(command, args, { cwd: directory, input, env });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', data => { stdout += data; });
    child.stderr.setEncoding('utf8').on('data', data => { stderr += data; });
    const [code] = await once(child, 'close');
    assert.equal(code, 0, stderr);
    assert.deepEqual(JSON.parse(stdout), [args.slice(1), input]);
  }
  assert.throws(() => spawnWithPrompt(shim, ['x="hi & there"'], { cwd: directory, input, env }), /unsupported/);
});

const context = { url: 'http://127.0.0.1:12345', token: 'unit-test-token', callerId: 'gm-id', runId: 'run-id' };
const inspectedEnv = Object.fromEntries(hubEnvNames.map((name, i) => [name, Object.values(context)[i]]));

function tempProject(t) {
  const path = mkdtempSync(join(tmpdir(), 'agent-hub-adapters-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

function profileEnv(path) {
  return { ...process.env, [process.platform === 'win32' ? 'USERPROFILE' : 'HOME']: path };
}

async function outputOf(child) {
  let output = '';
  let error = '';
  child.stdout.setEncoding('utf8').on('data', data => { output += data; });
  child.stderr.setEncoding('utf8').on('data', data => { error += data; });
  assert.equal((await once(child, 'close'))[0], 0, error);
  return JSON.parse(output);
}

test('Codex npm shim preserves quoted TOML and passes credentials only in the environment',
  { skip: process.platform !== 'win32' }, async t => {
    const cwd = tempProject(t);
    const shim = join(cwd, 'codex.cmd');
    const script = join(cwd, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    mkdirSync(dirname(script), { recursive: true });
    writeFileSync(shim, [
      '@ECHO off', 'SET dp0=%~dp0',
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*',
    ].join('\r\n'));
    writeFileSync(script, `
      const { readFileSync } = require('node:fs');
      const names = ${JSON.stringify(hubEnvNames)};
      console.log(JSON.stringify({ args: process.argv.slice(2), prompt: readFileSync(0, 'utf8'),
        env: Object.fromEntries(names.map(name => [name, process.env[name]])) }));
    `);
    assert.deepEqual(resolveNpmShim(shim), { command: process.execPath, script });
    assert.equal(resolveNpmShim(script), null);
    const adapter = new CodexAdapter({ command: shim });
    const gm = { ...config, cwd, role: 'gm' };
    const launched = await outputOf(adapter.start(gm, '中文 prompt', { hubContext: context }));
    const mcp = {
      command: process.execPath, args: hubMcpArgs, env_vars: hubEnvNames, default_tools_approval_mode: 'approve',
    };
    for (const [name, value] of Object.entries(mcp)) {
      assert.ok(launched.args.includes('mcp_servers.agent_hub.' + name + '=' + JSON.stringify(value)));
    }
    assert.ok(launched.args.includes('sandbox_mode=workspace-write'));
    assert.deepEqual(launched.env, inspectedEnv);
    assert.equal(launched.prompt, '中文 prompt');
    assert.ok(!launched.args.join(' ').includes(context.token));
    assert.ok(adapter.buildArgs({ ...gm, session_id: 'session' }, { hubContext: context })
      .some(arg => arg.startsWith('mcp_servers.agent_hub.')));
    const worker = await outputOf(adapter.start({ ...gm, role: 'worker' }, 'employee', { hubContext: context }));
    assert.ok(worker.args.includes('mcp_servers.agent_hub.args=' + JSON.stringify([...hubMcpArgs, '--worker'])));
    assert.deepEqual(worker.env, inspectedEnv);
    const noHub = await outputOf(adapter.start({ ...gm, role: 'worker' }, 'employee'));
    assert.ok(!noHub.args.some(arg => arg.includes('mcp_servers.agent_hub')));
    assert.deepEqual(noHub.env, {});
  });

test('Agy loads MCP via an isolated additional directory and cleans it when the child closes', async t => {
  const cwd = tempProject(t);
  const profile = join(cwd, 'profile');
  const globalSettings = join(profile, '.gemini', 'antigravity-cli', 'settings.json');
  mkdirSync(dirname(globalSettings), { recursive: true });
  const original = JSON.stringify({ permissions: { allow: ['mcp(other_server/*)'], deny: ['command(example)'] } });
  writeFileSync(globalSettings, original);
  const script = join(cwd, 'agy-probe.mjs');
  writeFileSync(script, `
    import {readFileSync} from 'node:fs';
    import {join} from 'node:path';
    const args = process.argv.slice(2);
    const dir = args[args.indexOf('--add-dir') + 1];
    const file = args[args.indexOf('--settings') + 1];
    const config = readFileSync(join(dir, '.agents', 'mcp_config.json'), 'utf8');
    const settings = readFileSync(file, 'utf8');
    const names = ${JSON.stringify(hubEnvNames)};
    console.log(JSON.stringify({ args, dir, config, settings, cwd: process.cwd(),
      env: Object.fromEntries(names.map(name => [name, process.env[name]])) }));
  `);
  const adapter = new AgyAdapter({ command: process.execPath, env: profileEnv(profile) });
  const buildArgs = adapter.buildArgs.bind(adapter);
  adapter.buildArgs = (...args) => [script, ...buildArgs(...args)];
  const launched = await outputOf(adapter.start({ cwd, role: 'manager', permission_mode: 'readonly' }, '中文',
    { hubContext: context }));
  assert.equal(launched.cwd, cwd);
  assert.deepEqual(JSON.parse(launched.config), { mcpServers: { agent_hub: { command: process.execPath, args: hubMcpArgs } } });
  assert.deepEqual(JSON.parse(launched.settings), { permissions: { allow: ['mcp(other_server/*)', 'mcp(agent_hub/*)'] } });
  assert.deepEqual(launched.args.slice(5, 8), ['--mode', 'plan', '--sandbox']);
  assert.deepEqual(launched.env, inspectedEnv);
  assert.ok(![launched.config, launched.settings, ...launched.args].join(' ').includes(context.token));
  assert.equal(existsSync(launched.dir), false);
  assert.equal(existsSync(join(cwd, '.agents')), false);
  assert.equal(readFileSync(globalSettings, 'utf8'), original);
});

test('Agy cleans the per-turn MCP directory when starting the CLI fails', async t => {
  const cwd = tempProject(t);
  const temporary = () => readdirSync(tmpdir()).filter(name => name.startsWith('agent-hub-mcp-')).sort();
  const before = temporary();
  const adapter = new AgyAdapter({ command: join(cwd, 'missing.exe'), env: profileEnv(cwd) });
  const child = adapter.start({ cwd, role: 'gm' }, 'test', { hubContext: context });
  const created = temporary().filter(name => !before.includes(name));
  assert.equal(created.length, 1);
  const closed = new Promise(resolve => child.once('close', resolve));
  assert.equal((await once(child, 'error'))[0].code, 'ENOENT');
  await closed;
  assert.equal(existsSync(join(tmpdir(), created[0])), false);
});

test('Codex adds an image flag for each attachment on new and resumed turns', t => {
  const cwd = tempProject(t);
  const attachments = [join(cwd, 'uploads', '测试 图片.png'), join(cwd, 'uploads', 'next.jpg')];
  const adapter = new CodexAdapter();
  for (const session_id of [null, 'previous']) {
    const args = adapter.buildArgs({ cwd, session_id }, { attachments });
    assert.equal(args[1] === 'resume', Boolean(session_id));
    assert.deepEqual(args.slice(-5), ['-i', attachments[0], '-i', attachments[1], '-']);
  }
});

test('Agy mounts the attachment directory once and sends exact paths in stream JSON', async t => {
  const cwd = tempProject(t);
  const script = join(cwd, 'inspect.mjs');
  writeFileSync(script, [
    "import { readFileSync } from 'node:fs';",
    "console.log(JSON.stringify({ args: process.argv.slice(2), input: JSON.parse(readFileSync(0, 'utf8')) }));",
  ].join('\n'));
  const adapter = new AgyAdapter({ command: process.execPath });
  const buildArgs = adapter.buildArgs.bind(adapter);
  adapter.buildArgs = (...args) => [script, ...buildArgs(...args)];
  const directory = join(cwd, '测试 uploads');
  const attachments = [join(directory, 'first.png'), join(directory, 'second.gif')];
  const extra_config_json = JSON.stringify({ addDirs: [directory, join(cwd, 'shared')] });
  const { args, input } = await outputOf(adapter.start({ cwd, session_id: 'prior', extra_config_json }, '描述附图', { attachments }));
  assert.deepEqual(args.filter((_, i) => args[i - 1] === '--add-dir'), [directory, join(cwd, 'shared')]);
  assert.equal(args[args.indexOf('--resume') + 1], 'prior');
  assert.equal(input.event, 'user');
  assert.equal(input.message.role, 'user');
  assert.ok(input.message.content.startsWith('描述附图'));
  assert.ok(input.message.content.includes(attachments.join('\n')));
  assert.ok(input.message.content.includes('view_file'));
});
