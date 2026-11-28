import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildUpgradeCommand, compareSemver, createCliManager, detectInstallMethod, parseSemver } from '../src/cli-manager.mjs';
import { HubDatabase } from '../src/db.mjs';
import { createHubServer } from '../src/server.mjs';
import { until } from './fixtures/hub.mjs';

function interactiveAdapter() {
  const turns = new Map();
  const sessions = new Set();
  const evicted = [];
  function finish(id, interrupted = false) {
    const turn = turns.get(id);
    turns.delete(id);
    turn.resolve({ exitCode: 0, final: { text: 'done' }, interrupted });
  }
  return {
    interactive: true, idleTimeoutMs: 600000, sessions, evicted, finish,
    runTurn(agent) {
      sessions.add(agent.id);
      const turn = Promise.withResolvers();
      turns.set(agent.id, turn);
      return { done: turn.promise, interrupt: () => finish(agent.id, true) };
    },
    async evictSession(id) {
      if (sessions.delete(id)) evicted.push(id);
    },
  };
}

function mockCli({ onUpgrade = () => assert.fail('unexpected upgrade'), ...options } = {}) {
  const versions = { agy: '1.5.18', codex: '0.172.0', claude: '2.1.332', opencode: null };
  const paths = {
    agy: '/opt/agy/bin/agy', codex: 'C:\\Users\\Fixture\\AppData\\Roaming\\npm\\codex.cmd',
    claude: '/opt/claude/bin/claude', opencode: '/opt/opencode/bin/opencode',
  };
  const latest = { '@openai/codex': '0.173.0', '@anthropic-ai/claude-code': '2.1.332' };
  const calls = [];
  const manager = createCliManager({
    resolveBinary: async command => versions[command] ? paths[command] : null,
    async runCommand(command, args, { timeoutMs }) {
      calls.push({ command, args, timeoutMs });
      if (args[0] === '--version') return { status: 0, output: command + ' v' + versions[command] };
      if (command === 'npm' && args[0] === 'view') {
        assert.equal(args[2], 'version');
        return latest[args[1]] ? { status: 0, output: latest[args[1]] } : { status: 1, output: 'registry offline' };
      }
      return onUpgrade(command, args, timeoutMs);
    },
    ...options,
  });
  return { manager, calls, versions };
}

function hubFixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'agent-hub-phase9-'));
  let hub;
  t.after(async () => {
    await hub?.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  return {
    dataDir,
    async open(options = {}) {
      await hub?.close();
      hub = undefined;
      hub = createHubServer({
        dataDir, defaultCwd: dataDir, enableCron: false, wecom: { webhook: null },
        fetchImpl: () => assert.fail('unexpected webhook'), cliManager: mockCli().manager,
        engineOptions: () => assert.fail('unexpected model refresh'), ...options,
      });
      hub.server.listen(0, '127.0.0.1');
      await once(hub.server, 'listening');
      const port = hub.server.address().port;
      return {
        ...hub, port,
        async request(path, method = 'GET', body) {
          const response = await fetch(`http://127.0.0.1:${port}/api${path}`, {
            method, headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          });
          return { status: response.status, body: await response.json() };
        },
      };
    },
  };
}

test('CLI semantic versions are extracted and compared numerically', () => {
  for (const [output, expected] of [
    ['1.5.18', '1.5.18'], ['codex-cli 0.172.0', '0.172.0'], ['2.1.332 (Claude Code)', '2.1.332'],
    ['v1.19.6', '1.19.6'], ['CLI v1.2.3-rc.1+build then 2.0.0', '1.2.3-rc.1'], ['no version', null], [null, null],
  ]) assert.equal(parseSemver(output), expected);
  for (const [a, b, expected] of [
    ['1.10.0', '1.9.9', 1], ['1.2.3', '2.0.0', -1], ['1.2.3', '1.2.3', 0], ['1.2.3', '1.2.4', -1],
    ['1.2.3-rc.1', '1.2.3', -1], ['1.2.3-rc.10', '1.2.3-rc.2', 1], ['1.2.3-alpha', '1.2.3-alpha.1', -1],
    ['1.2.3+build.1', '1.2.3+build.2', 0], ['1.2', '1.2.3', null], ['1.2.3', '1.2.3-01', null],
    ['01.2.3', '1.2.3', null], ['codex-cli 1.2.3', '1.2.3', null], [null, '1.2.3', null],
  ]) assert.equal(compareSemver(a, b), expected);
});

test('CLI upgrade commands distinguish npm shims and native binaries', () => {
  assert.equal(detectInstallMethod('C:\\Users\\Fixture\\npm\\codex.cmd', '@openai/codex'), 'npm');
  assert.equal(detectInstallMethod('/opt/lib/node_modules/opencode-ai/bin/opencode', 'opencode-ai'), 'npm');
  assert.equal(detectInstallMethod('/opt/npm/bin/agy', null), 'native');
  assert.equal(detectInstallMethod('/opt/claude/bin/claude', '@anthropic-ai/claude-code'), 'native');
  assert.deepEqual(buildUpgradeCommand('codex', 'npm'), { command: 'npm', args: ['install', '-g', '@openai/codex@latest'] });
  assert.deepEqual(buildUpgradeCommand('agy', 'npm'), { command: 'agy', args: ['update'] });
  assert.deepEqual(buildUpgradeCommand('opencode', 'native'), { command: 'opencode', args: ['upgrade'] });
  assert.throws(() => buildUpgradeCommand('opencode-ssh', 'native'), { status: 400, code: 'INVALID_INPUT' });
});

test('settings storage upserts JSON and rolls back an incomplete patch', () => {
  const db = new HubDatabase(':memory:');
  try {
    assert.deepEqual(db.getSettings(), {});
    assert.deepEqual(db.setSettings({ enabled: true, object: { value: 1 } }), { enabled: true, object: { value: 1 } });
    assert.deepEqual(db.setSettings({ enabled: undefined, object: null }), { enabled: true, object: null });
    assert.throws(() => db.setSettings({ enabled: false, invalid: 1n }), TypeError);
    assert.deepEqual(db.getSettings(), { enabled: true, object: null });
  } finally {
    db.close();
  }
});

test('settings defaults, PATCH, hot application and persistence through SQLite restart', async t => {
  const handoffDefaults = { auto_handoff_tokens: 100000, auto_handoff_turns: 20 };
  const fixture = hubFixture(t);
  const configuredCwd = join(fixture.dataDir, 'project');
  mkdirSync(configuredCwd);
  const notifications = [];
  const options = {
    getAdapter: engine => adapters[engine],
    fetchImpl: async (url, request) => {
      notifications.push({ url: String(url), ...JSON.parse(request.body) });
      return new Response('{"errcode":0}');
    },
  };
  let adapters = { agy: interactiveAdapter(), codex: interactiveAdapter() };
  let hub = await fixture.open(options);
  assert.deepEqual(await hub.request('/settings'), {
    status: 200,
    body: {
      settings: {
        max_chain_depth: Number(process.env.AGENT_HUB_MAX_CHAIN_DEPTH ?? 6), idle_session_minutes: 10,
        default_cwd: fixture.dataDir, wecom_webhook: null, approval_escalation_minutes: 0,
        ...handoffDefaults,
      },
      runtime: { nodeVersion: process.version, platform: process.platform, dataDir: fixture.dataDir, port: hub.port },
    },
  });
  assert.equal(hub.scheduler.getAdapter('agy').idleTimeoutMs, 600000);
  assert.equal((await hub.request('/settings/test-wecom', 'POST')).body.error, 'INVALID_INPUT');

  const hook = 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=fixture';
  const patch = { max_chain_depth: 0, idle_session_minutes: 25, default_cwd: configuredCwd, wecom_webhook: hook };
  const updated = await hub.request('/settings', 'PATCH', patch);
  assert.equal(updated.status, 200);
  assert.deepEqual(updated.body.settings, { ...patch, approval_escalation_minutes: 0, ...handoffDefaults });
  assert.equal(hub.coordinator.maxChainDepth, 0);
  assert.equal(adapters.agy.idleTimeoutMs, 1500000);
  assert.equal(hub.scheduler.getAdapter('codex').idleTimeoutMs, 1500000);
  assert.deepEqual(await hub.request('/settings/test-wecom', 'POST'), { status: 200, body: { ok: true } });
  assert.equal(notifications[0].url, hook);
  assert.match(notifications[0].markdown.content, /测试通知发送成功/);

  const [gm] = hub.db.listAgents();
  const { run } = hub.scheduler.sendTask(gm.id, 'notify with new webhook');
  await until(() => adapters.agy.sessions.has(gm.id));
  adapters.agy.finish(gm.id);
  await until(() => notifications.length === 2);
  assert.equal(hub.db.getRun(run.id).status, 'completed');
  assert.equal(notifications[1].url, hook);
  assert.match(notifications[1].markdown.content, /已完成/);

  adapters = { agy: interactiveAdapter(), codex: interactiveAdapter() };
  hub = await fixture.open({ ...options, maxChainDepth: 12, wecom: { webhook: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=fallback' } });
  assert.deepEqual((await hub.request('/settings')).body.settings, { ...patch, approval_escalation_minutes: 0, ...handoffDefaults });
  assert.equal(hub.coordinator.maxChainDepth, 0);
  assert.equal(hub.scheduler.getAdapter('agy').idleTimeoutMs, 1500000);
  assert.equal(hub.scheduler.getAdapter('codex').idleTimeoutMs, 1500000);
  assert.equal((await hub.request('/settings', 'PATCH', { wecom_webhook: '' })).body.settings.wecom_webhook, null);
  hub = await fixture.open({ ...options, wecom: { webhook: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=fallback' } });
  assert.equal((await hub.request('/settings')).body.settings.wecom_webhook, null);
  assert.equal((await hub.request('/settings/test-wecom', 'POST')).status, 400);
  assert.equal(notifications.length, 2);
});

test('settings validation is atomic and the WeCom test can use an override and report upstream errors', async t => {
  const fixture = hubFixture(t);
  const keys = [];
  const configured = 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=configured';
  const hub = await fixture.open({
    maxChainDepth: 4, wecom: { webhook: configured },
    fetchImpl: async url => {
      const key = url.searchParams.get('key');
      keys.push(key);
      if (key === 'reject') return new Response('{"errcode":93000}');
      if (key === 'unavailable') return new Response(null, { status: 503 });
      return new Response('{"errcode":0}');
    },
  });
  assert.equal((await hub.request('/settings')).body.settings.max_chain_depth, 4);
  for (const patch of [
    { max_chain_depth: 31 }, { max_chain_depth: -1 }, { max_chain_depth: '6' },
    { idle_session_minutes: 0 }, { idle_session_minutes: 121 }, { idle_session_minutes: 10.5 },
    { default_cwd: join(fixture.dataDir, 'absent') }, { default_cwd: 'relative' },
    { default_cwd: join(fixture.dataDir, 'hub.sqlite') }, { wecom_webhook: 'ftp://example.test' },
    { wecom_webhook: 'http://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=plain' },
    { wecom_webhook: 'https://evil.example/cgi-bin/webhook/send?key=ssrf' },
    { wecom_webhook: 1 }, { extra: true }, { max_chain_depth: 1, idle_session_minutes: 0 },
  ]) {
    const response = await hub.request('/settings', 'PATCH', patch);
    assert.equal(response.status, 400, JSON.stringify(patch));
    assert.equal(response.body.error, 'INVALID_INPUT');
  }
  assert.deepEqual(hub.db.getSettings(), {});
  assert.equal(hub.coordinator.maxChainDepth, 4);
  assert.deepEqual(await hub.request('/settings/test-wecom', 'POST', { webhook: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=override' }),
    { status: 200, body: { ok: true } });
  assert.equal((await hub.request('/settings')).body.settings.wecom_webhook, configured);
  for (const [target, message] of [['reject', /93000/], ['unavailable', /503/]]) {
    const response = await hub.request('/settings/test-wecom', 'POST', { webhook: `https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=${target}` });
    assert.equal(response.status, 502);
    assert.equal(response.body.error, 'WECOM_FAILED');
    assert.match(response.body.message, message);
  }
  assert.equal((await hub.request('/settings/test-wecom', 'POST', { webhook: 'file:///wecom' })).status, 400);
  assert.equal((await hub.request('/settings/test-wecom', 'POST', { webhook: 'http://127.0.0.1:8080/hook' })).status, 400);
  assert.deepEqual(keys, ['override', 'reject', 'unavailable']);
});

test('engine versions use a cache, support forced refresh, and isolate npm lookup failures', async t => {
  const { manager, calls, versions } = mockCli();
  const hub = await hubFixture(t).open({ cliManager: manager });
  const response = await hub.request('/engines/versions');
  assert.equal(response.status, 200);
  const [agy, codex, claude, opencode] = response.body.engines;
  assert.deepEqual(response.body.engines.map(engine => engine.engine), ['agy', 'codex', 'claude', 'opencode']);
  assert.equal(agy.currentVersion, '1.5.18');
  assert.equal(agy.canCheckLatest, false);
  assert.equal(agy.latestVersion, null);
  assert.equal(agy.hasUpdate, false);
  assert.equal(codex.currentVersion, '0.172.0');
  assert.equal(codex.latestVersion, '0.173.0');
  assert.equal(codex.hasUpdate, true);
  assert.equal(codex.installMethod, 'npm');
  assert.equal(claude.hasUpdate, false);
  assert.equal(opencode.installed, false);
  assert.equal(opencode.currentVersion, null);
  assert.equal(opencode.canUpgrade, false);
  assert.equal(opencode.canCheckLatest, true);
  assert.match(opencode.checkError, /registry offline/);
  assert.equal(calls.length, 6);
  versions.codex = '0.173.0';
  assert.deepEqual(await hub.request('/engines/versions'), response);
  assert.equal(calls.length, 6);
  const refreshed = (await hub.request('/engines/versions?refresh=1')).body.engines[1];
  assert.equal(refreshed.currentVersion, '0.173.0');
  assert.equal(refreshed.hasUpdate, false);
  assert.equal(calls.length, 12);

  const uncached = mockCli({ cacheTtlMs: 0 });
  await uncached.manager.checkAll();
  await uncached.manager.checkAll();
  assert.equal(uncached.calls.length, 12);
});

test('engine upgrade evicts idle sessions, uses npm or native update, and refreshes versions and models', async t => {
  const agy = interactiveAdapter();
  const codex = interactiveAdapter();
  const flow = [];
  const { manager, versions } = mockCli({
    onBeforeUpgrade: engine => { flow.push('before ' + engine); },
    onAfterUpgrade: engine => { flow.push('after ' + engine); },
    onUpgrade(command, args, timeoutMs) {
      assert.equal(timeoutMs, 180000);
      if (command === 'npm') {
        assert.deepEqual(args, ['install', '-g', '@openai/codex@latest']);
        assert.deepEqual(codex.evicted, [worker.id]);
        assert.ok(agy.sessions.has(gm.id));
        versions.codex = '0.173.0';
      } else {
        assert.equal(command, 'agy');
        assert.deepEqual(args, ['update']);
        assert.deepEqual(agy.evicted, [gm.id]);
        versions.agy = '1.5.19';
      }
      flow.push('command ' + command);
      return { status: 0, stdout: 'upgrade log', stderr: 'upgrade diagnostic' };
    },
  });
  const fixture = hubFixture(t);
  const hub = await fixture.open({
    cliManager: manager, getAdapter: engine => ({ agy, codex })[engine],
    engineOptions: async refresh => { assert.equal(refresh, true); flow.push('models'); },
  });
  const [gm] = hub.db.listAgents();
  const worker = hub.db.createAgent({ role: 'worker', name: 'Codex', engine: 'codex', cwd: fixture.dataDir });
  for (const [agent, adapter] of [[gm, agy], [worker, codex]]) {
    const { run } = hub.scheduler.sendTask(agent.id, 'keep a mock session idle');
    await until(() => adapter.sessions.has(agent.id));
    adapter.finish(agent.id);
    await until(() => hub.db.getRun(run.id).status === 'completed');
  }
  hub.db.updateAgent(worker.id, { archived: 1 });
  await hub.request('/engines/versions');

  const npm = await hub.request('/engines/codex/upgrade', 'POST');
  assert.deepEqual(npm, {
    status: 200,
    body: {
      engine: 'codex', ok: true, beforeVersion: '0.172.0', afterVersion: '0.173.0', upgraded: true,
      command: { command: 'npm', args: ['install', '-g', '@openai/codex@latest'] },
      output: 'upgrade log\nupgrade diagnostic', status: 0,
    },
  });
  const native = await hub.request('/engines/agy/upgrade', 'POST');
  assert.equal(native.status, 200);
  assert.equal(native.body.beforeVersion, '1.5.18');
  assert.equal(native.body.afterVersion, '1.5.19');
  assert.equal(native.body.upgraded, true);
  assert.deepEqual(native.body.command, { command: 'agy', args: ['update'] });
  assert.deepEqual(flow, ['before codex', 'command npm', 'after codex', 'models', 'before agy', 'command agy', 'after agy', 'models']);
  assert.deepEqual((await hub.request('/engines/versions')).body.engines.slice(0, 2).map(engine => engine.currentVersion),
    ['1.5.19', '0.173.0']);
});

test('engine upgrades reject active or duplicate work and return failed command output', async t => {
  const { promise, resolve } = Promise.withResolvers();
  const { manager, calls } = mockCli({ onUpgrade: () => promise });
  const adapter = interactiveAdapter();
  const hub = await hubFixture(t).open({ cliManager: manager, getAdapter: () => adapter });
  const [gm] = hub.db.listAgents();
  const { run } = hub.scheduler.sendTask(gm.id, 'active turn');
  const busy = await hub.request('/engines/agy/upgrade', 'POST');
  assert.equal(busy.status, 409);
  assert.equal(busy.body.error, 'BUSY');
  assert.equal(calls.length, 0);
  assert.deepEqual(adapter.evicted, []);
  adapter.finish(gm.id);
  await until(() => hub.db.getRun(run.id).status === 'completed');
  const unknown = await hub.request('/engines/opencode-ssh/upgrade', 'POST');
  assert.equal(unknown.status, 400);
  assert.equal(unknown.body.error, 'INVALID_INPUT');
  assert.equal((await hub.request('/engines/opencode/upgrade', 'POST')).status, 404);

  const request = hub.request('/engines/agy/upgrade', 'POST');
  const log = 'x'.repeat(4500) + '\npermission denied';
  try {
    await until(() => calls.find(call => call.args[0] === 'update'));
    const duplicate = await hub.request('/engines/agy/upgrade', 'POST');
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.body.error, 'BUSY');
    await assert.rejects(manager.upgrade('agy'), { status: 409, code: 'BUSY' });
    assert.throws(() => hub.scheduler.sendTask(gm.id, 'blocked during upgrade'), { status: 409, code: 'BUSY' });
    const status = (await hub.request('/engines/versions?refresh=1')).body.engines[0];
    assert.equal(status.upgrading, true);
    assert.equal(status.currentVersion, '1.5.18');
    assert.equal(calls.filter(call => call.command === 'agy' && call.args[0] === '--version').length, 1);
  } finally {
    resolve({ status: 1, output: log });
    await request;
  }
  const failed = await request;
  assert.equal(failed.status, 200);
  assert.equal(failed.body.ok, false);
  assert.equal(failed.body.status, 1);
  assert.equal(failed.body.beforeVersion, '1.5.18');
  assert.equal(failed.body.afterVersion, '1.5.18');
  assert.equal(failed.body.upgraded, false);
  assert.equal(failed.body.output, log.slice(-4000));
  assert.match(failed.body.error, /1/);
  assert.equal((await hub.request('/engines/versions')).body.engines[0].upgrading, false);
  assert.equal(hub.scheduler.sendTask(gm.id, 'available again').run.status, 'running');
});
