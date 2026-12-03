import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { createAdapterFactory, engines } from '../src/adapters/index.mjs';
import { ClaudeAdapter } from '../src/adapters/claude.mjs';
import { ClaudeInteractiveAdapter } from '../src/adapters/claude-interactive.mjs';
import { OpenCodeAdapter } from '../src/adapters/opencode.mjs';
import { OpenCodeSshAdapter } from '../src/adapters/opencode-ssh.mjs';
import { hubEnvNames, hubMcpArgs, resolveNpmShim } from '../src/adapters/process-utils.mjs';
import { testHub, until } from './fixtures/hub.mjs';

const context = { url: 'http://127.0.0.1:1234', token: 'turn-token', callerId: 'manager', runId: 'turn' };
const inspectedEnv = Object.fromEntries(hubEnvNames.map((name, i) => [name, Object.values(context)[i]]));
const prompt = "中文星河 \"引号\" & | % ! ^\n青铜密钥 7318 < > [ ] '";
const imageData = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aGM0AAAAASUVORK5CYII=';
const extra = (sshHost, remoteBin) => JSON.stringify({ sshHost, remoteBin });

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-hub-phase3-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function probe(adapter, cwd) {
  const script = join(cwd, 'inspect.mjs');
  writeFileSync(script, `
    import { readFileSync } from 'node:fs';
    const args = process.argv.slice(2);
    const mcpFile = args.includes('--mcp-config') ? args[args.indexOf('--mcp-config') + 1] : undefined;
    console.log(JSON.stringify({
      args, input: readFileSync(0, 'utf8'), mcpFile,
      mcp: mcpFile && readFileSync(mcpFile, 'utf8'),
      openCodeConfig: process.env.OPENCODE_CONFIG_CONTENT,
      env: Object.fromEntries(${JSON.stringify(hubEnvNames)}.map(name => [name, process.env[name]])),
    }));
  `);
  const original = adapter.buildArgs.bind(adapter);
  adapter.buildArgs = (...args) => [script, ...original(...args)];
  return adapter;
}

async function inspect(child) {
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', data => { stdout += data; });
  child.stderr.setEncoding('utf8').on('data', data => { stderr += data; });
  assert.equal((await once(child, 'close'))[0], 0, stderr);
  return JSON.parse(stdout);
}

function fixture(name) {
  return readFileSync(new URL('./fixtures/' + name + '.jsonl', import.meta.url), 'utf8')
    .trim().split(/\r?\n/).map(JSON.parse);
}

function parse(adapter, events) {
  const handler = adapter.createParser();
  return events.flatMap(handler);
}

test('Phase 3 factory and Claude arguments include continuation, model, effort and all permission modes', () => {
  const get = createAdapterFactory();
  assert.deepEqual(engines, ['agy', 'codex', 'claude', 'opencode', 'opencode-ssh']);
  assert.ok(get('claude') instanceof ClaudeInteractiveAdapter);
  assert.ok(get('opencode') instanceof OpenCodeAdapter);
  assert.ok(get('opencode-ssh') instanceof OpenCodeSshAdapter);
  const claude = new ClaudeAdapter();
  for (const [permission_mode, args] of Object.entries({
    readonly: ['--permission-mode', 'plan'], workspace: ['--permission-mode', 'acceptEdits'],
    auto: ['--permission-mode', 'auto'], full: ['--dangerously-skip-permissions'],
  })) {
    assert.deepEqual(claude.buildArgs({ permission_mode }), ['--print', '--output-format', 'stream-json', '--verbose', ...args]);
    assert.deepEqual(claude.buildArgs({ permission_mode, model: 'sonnet', effort: 'high', session_id: 'prior' },
      { attachments: ['one.png'], mcpConfig: 'mcp.json' }), [
      '--print', '--output-format', 'stream-json', '--verbose', ...args, '--resume', 'prior',
      '--model', 'sonnet', '--effort', 'high', '--input-format', 'stream-json',
      '--mcp-config', 'mcp.json', '--allowedTools', 'mcp__agent_hub__*',
    ]);
  }
});

test('native Windows npm shim resolves the executable directly', t => {
  const root = temp(t);
  const shim = join(root, 'cli.cmd');
  const exe = join(root, 'node_modules', 'sample', 'bin', 'cli.exe');
  mkdirSync(dirname(exe), { recursive: true });
  writeFileSync(exe, '');
  writeFileSync(shim, '@ECHO off\r\nSET dp0=%~dp0\r\n"%dp0%\\node_modules\\sample\\bin\\cli.exe"   %*\r\n');
  assert.deepEqual(resolveNpmShim(shim), { command: exe });
});

test('Claude sends text and native image blocks over UTF-8 stdin and cleans its MCP config', async t => {
  const cwd = temp(t);
  const adapter = probe(new ClaudeAdapter({ command: process.execPath }), cwd);
  const image = join(cwd, '图片.png');
  writeFileSync(image, Buffer.from(imageData, 'base64'));
  const worker = await inspect(adapter.start({ cwd, role: 'worker' }, prompt, { hubContext: context }));
  assert.equal(worker.input, prompt);
  assert.deepEqual(JSON.parse(worker.mcp), {
    mcpServers: { agent_hub: { command: process.execPath, args: [...hubMcpArgs, '--worker'] } },
  });
  assert.deepEqual(worker.env, inspectedEnv);
  assert.equal(existsSync(dirname(worker.mcpFile)), false);
  const workerNoHub = await inspect(adapter.start({ cwd, role: 'worker' }, prompt));
  assert.equal(workerNoHub.mcpFile, undefined);
  assert.deepEqual(workerNoHub.env, {});
  const manager = await inspect(adapter.start({ cwd, role: 'manager', session_id: 'prior' }, prompt,
    { hubContext: context, attachments: [image] }));
  assert.deepEqual(JSON.parse(manager.input), {
    type: 'user', message: { role: 'user', content: [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: imageData } },
      { type: 'text', text: prompt },
    ] }, parent_tool_use_id: null, session_id: 'prior',
  });
  assert.deepEqual(JSON.parse(manager.mcp), { mcpServers: { agent_hub: { command: process.execPath, args: hubMcpArgs } } });
  assert.deepEqual(manager.env, inspectedEnv);
  assert.ok(![manager.mcp, ...manager.args].join(' ').includes(context.token));
  assert.equal(existsSync(dirname(manager.mcpFile)), false);
});

test('Claude cleans its temporary MCP config on synchronous and asynchronous start failures', async t => {
  const cwd = temp(t);
  const agent = { cwd, role: 'gm' };
  for (const synchronous of [false, true]) {
    let config;
    const adapter = new ClaudeAdapter({ command: join(cwd, 'missing.exe') });
    adapter.buildArgs = (_, { mcpConfig }) => {
      config = mcpConfig;
      assert.ok(existsSync(config));
      if (synchronous) throw new Error('start failed');
      return [];
    };
    if (synchronous) assert.throws(() => adapter.start(agent, prompt, { hubContext: context }), /start failed/);
    else {
      const child = adapter.start(agent, prompt, { hubContext: context });
      const closed = new Promise(resolve => child.once('close', resolve));
      assert.equal((await once(child, 'error'))[0].code, 'ENOENT');
      assert.equal(existsSync(dirname(config)), false);
      await closed;
    }
    assert.equal(existsSync(dirname(config)), false);
  }
});

test('Claude captured account errors, and captured local mock success, tool calls, thoughts and resume', () => {
  const adapter = new ClaudeAdapter();
  const account = fixture('claude');
  const mock = fixture('claude-local-mock');
  for (const [lines, success] of [[account, false], [mock, true]]) {
    const init = lines.findIndex((event, index) => index > 0 && event.subtype === 'init');
    const [first, second] = [lines.slice(0, init), lines.slice(init)].map(turn => parse(adapter, turn));
    assert.equal(first[0].type, 'session');
    assert.deepEqual(first[0], second[0]);
    assert.equal(first.at(-1).type, success ? 'final' : 'error');
    assert.equal(second.at(-1).type, first.at(-1).type);
    if (!success) {
      assert.deepEqual(first.at(-1), second.at(-1));
      assert.match(first.at(-1).payload.message, /weekly limit/);
      assert.equal(first.at(-1).payload.fatal, true);
      assert.equal(first.some(event => event.type === 'text' || event.type === 'final'), false);
    } else {
      assert.equal(first.at(-1).payload.text, 'Local mock received image');
      assert.equal(second.at(-1).payload.text, first.at(-1).payload.text);
      assert.deepEqual(first.at(-1).payload.usage, lines[init - 1].usage);
      assert.equal(first.find(event => event.type === 'tool_call').payload.name, 'Read');
      assert.equal(first.find(event => event.type === 'tool_result').payload.is_error, true);
      assert.equal(first.find(event => event.type === 'thought').payload.text, 'Local mock thought.');
      assert.equal(first.find(event => event.type === 'text').payload.text, 'Local mock received image');
    }
  }
});

test('OpenCode arguments and turn-local MCP preserve the inherited inline config and exact prompt', async t => {
  const cwd = temp(t);
  const flags = ['run', '--format', 'json', '--dir', cwd, '--thinking'];
  const original = JSON.stringify({ share: 'disabled', mcp: { other: { enabled: false } } });
  const env = { ...process.env, OPENCODE_CONFIG_CONTENT: original };
  const adapter = probe(new OpenCodeAdapter({ command: process.execPath, env }), cwd);
  for (const [permission_mode, permissionFlags] of Object.entries({
    readonly: ['--agent', 'plan'], workspace: [], auto: ['--auto'], full: ['--auto'],
  })) {
    assert.deepEqual(adapter.buildArgs({ cwd, permission_mode }).slice(1), [...flags, ...permissionFlags]);
  }
  const attachments = [join(cwd, '中文 一.png'), join(cwd, '二.jpg')];
  const agent = { cwd, role: 'gm', model: 'provider/model', session_id: 'prior', effort: 'max', permission_mode: 'auto' };
  const launch = await inspect(adapter.start(agent, prompt, { hubContext: context, attachments }));
  assert.deepEqual(launch.args, [...flags, '-s', 'prior', '-m', 'provider/model', '--variant', 'max',
    '--auto', '-f', attachments[0], '-f', attachments[1]]);
  assert.equal(launch.input, prompt);
  assert.deepEqual(JSON.parse(launch.openCodeConfig), { share: 'disabled', mcp: {
    other: { enabled: false }, agent_hub: { type: 'local', enabled: true, command: [process.execPath, ...hubMcpArgs] },
  } });
  assert.deepEqual(launch.env, inspectedEnv);
  assert.ok(!launch.openCodeConfig.includes(context.token));
  const worker = await inspect(adapter.start({ ...agent, role: 'worker' }, prompt, { hubContext: context }));
  assert.deepEqual(JSON.parse(worker.openCodeConfig), { share: 'disabled', mcp: {
    other: { enabled: false }, agent_hub: { type: 'local', enabled: true, command: [process.execPath, ...hubMcpArgs, '--worker'] },
  } });
  assert.deepEqual(worker.env, inspectedEnv);
  const workerNoHub = await inspect(adapter.start({ ...agent, role: 'worker' }, prompt));
  assert.equal(workerNoHub.openCodeConfig, original);
  assert.deepEqual(workerNoHub.env, {});
  assert.equal(env.OPENCODE_CONFIG_CONTENT, original);
});

test('OpenCode and SSH share captured JSONL parsing, keeping tool steps and reporting fatal errors', () => {
  const lines = fixture('opencode');
  const turns = [[]];
  for (const line of lines) {
    turns.at(-1).push(line);
    if (line.type === 'step_finish' && line.part.reason === 'stop') turns.push([]);
  }
  for (const adapter of [new OpenCodeAdapter(), new OpenCodeSshAdapter()]) {
    const [first, resumed, tool, image, error] = turns.map(turn => parse(adapter, turn));
    assert.deepEqual(first.map(event => event.type), ['session', 'thought', 'text', 'final']);
    assert.deepEqual(first[0], resumed[0]);
    assert.equal(first.at(-1).payload.text, prompt);
    assert.equal(first.at(-1).payload.text, resumed.at(-1).payload.text);
    assert.equal(tool.find(e => e.type === 'tool_call').payload.tool, 'read');
    assert.equal(tool.find(e => e.type === 'tool_result').payload.state.status, 'completed');
    assert.equal(tool.filter(e => e.type === 'final').length, 1);
    assert.equal(tool.at(-1).payload.text, 'CELESTINE-9142');
    assert.ok(tool.at(-1).payload.usage.output > 0);
    assert.equal(image.at(-1).payload.text, '7394162');
    assert.deepEqual(error.at(-1), { type: 'error', payload: {
      message: 'Unexpected server error. Check server logs for details.', fatal: true,
    } });
    assert.equal(parse(adapter, [{ session_id: 'snake-case', type: 'step_start' }])[0].payload.sessionId, 'snake-case');
  }
});

test('SSH quotes remote arguments, validates host/executable and preserves stdin', async t => {
  const cwd = temp(t);
  const adapter = probe(new OpenCodeSshAdapter({ command: process.execPath }), cwd);
  const agent = { cwd: "/srv/中文 'x' \"y\"; $HOME", extra_config_json: extra('project-1', '/opt/bin/opencode'),
    model: "provider/a'b", effort: 'low', permission_mode: 'readonly', session_id: 'prior' };
  const result = await inspect(adapter.start(agent, prompt));
  assert.deepEqual(result.args.slice(0, 11), [
    '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15',
    '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=3',
    '--', 'project-1',
    "OPENCODE_DISABLE_AUTOUPDATE=true exec '/opt/bin/opencode' 'run' '--format' 'json' '--dir' " +
    "'/srv/中文 '\\''x'\\'' \"y\"; $HOME' '--thinking' '-s' 'prior' '-m' 'provider/a'\\''b' '--variant' 'low' '--agent' 'plan'"]);
  assert.equal(result.args.length, 11);
  assert.equal(result.input, prompt);
  for (const sshHost of [undefined, '', 'one two', 'one;id', 'one\n', 'a@b', '-oProxyCommand=bad']) {
    assert.throws(() => adapter.buildArgs({ ...agent, extra_config_json: extra(sshHost) }), /SSH 主机别名/);
  }
  for (const remoteBin of [null, 'opencode --auto', '/bin/opencode;id', '$(id)', 'bin\n', '-x']) {
    assert.throws(() => adapter.buildArgs({ ...agent, extra_config_json: extra('project-1', remoteBin) }), /远端命令路径/);
  }
  for (const cwd of ['relative', 'C:\\work', '/path\n', '/path\0']) {
    assert.throws(() => adapter.buildArgs({ ...agent, cwd }), /POSIX 绝对路径/);
  }
  assert.throws(() => adapter.buildArgs(agent, { attachments: ['C:\\local.png'] }), /本机图片附件/);
  assert.match(adapter.buildArgs({ ...agent, extra_config_json: extra('project-1') }).at(-1), /exec 'opencode'/);
});

test('SSH role REST validation checks effective engine, resets changed host sessions, and rejects image sends', async t => {
  const hub = await testHub(t);
  const api = (path, body, method = 'POST') => fetch(hub.url + '/api' + path, {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const source = { name: 'Remote', role: 'worker', engine: 'opencode-ssh', cwd: "/srv/no-local '中文", auto_report_to: null };
  for (const bad of [{}, { extra_config_json: { sshHost: 'a b' } },
    { cwd: hub.cwd, extra_config_json: { sshHost: 'host' } },
    { cwd: '/srv/no-local\n', extra_config_json: { sshHost: 'host' } },
    { cwd: '/srv/no-local\0', extra_config_json: { sshHost: 'host' } }]) {
    assert.equal((await api('/agents', { ...source, ...bad })).status, 400);
  }
  const created = await api('/agents', { ...source, extra_config_json: { sshHost: 'host' } });
  assert.equal(created.status, 201);
  const agent = await created.json();
  assert.equal(agent.cwd, source.cwd);
  const path = '/agents/' + agent.id;
  assert.equal((await api(path, { name: 'New name' }, 'PATCH')).status, 200);
  assert.equal((await api(path, { extra_config_json: null }, 'PATCH')).status, 400);
  assert.equal((await api(path, { engine: 'opencode' }, 'PATCH')).status, 400);
  const image = await (await api('/uploads', { name: 'test.png', mime: 'image/png', dataBase64: imageData })).json();
  const rejected = await api(path + '/send', { attachments: [{ id: image.id }] });
  assert.equal(rejected.status, 400);
  assert.equal((await rejected.json()).error, 'REMOTE_ATTACHMENTS_UNSUPPORTED');
  assert.equal(hub.db.listRuns(agent.id).length, 0);
  const sent = await api(path + '/send', { prompt });
  assert.equal(sent.status, 202);
  await until(() => hub.turns.get(agent.id));
  assert.equal((await api(path, { extra_config_json: { sshHost: 'other' } }, 'PATCH')).status, 409);
  hub.finish(agent.id);
  await until(() => hub.db.getAgent(agent.id).session_id);
  const updated = await api(path, { extra_config_json: { sshHost: 'other', remoteBin: '/opt/bin/opencode' } }, 'PATCH');
  assert.equal(updated.status, 200);
  assert.equal((await updated.json()).session_id, null);
  assert.equal((await api(path, { engine: 'opencode', cwd: hub.cwd }, 'PATCH')).status, 200);
});
