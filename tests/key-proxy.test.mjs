import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { OpenCodeAdapter } from '../src/adapters/opencode.mjs';
import { OpenCodeSshAdapter } from '../src/adapters/opencode-ssh.mjs';
import { LocalKeyProxy } from '../src/key-proxy.mjs';
import { bootstrapRemoteOpenCode, probeRemoteOpenCode } from '../src/remote-bootstrap.mjs';
import { createHubServer } from '../src/server.mjs';
import { testHub, until } from './fixtures/hub.mjs';
import { client, turn } from './fixtures/mcp.mjs';

const key = (id, enabled = true) => ({ id, label: 'Key ' + id, apiKey: 'secret-' + id + '-1234', enabled });
const provider = (...keys) => ({ upstreamBaseUrl: 'https://upstream.test/v1/', cooldownMs: 6000, keys });
const go = 'opencode-go';
const route = '/proxy/' + go;
const request = (port, path, token, options) => fetch('http://127.0.0.1:' + port + path, {
  ...options, headers: { ...options?.headers, ...(token && { authorization: 'Bearer ' + token }) },
});

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'orgdeck-key-proxy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function proxyFor(t, options) {
  const proxy = new LocalKeyProxy({ dataDir: temp(t), ...options });
  t.after(() => proxy.close());
  return proxy;
}

test('key proxy saves readable config atomically, preserves masked secrets, and reports only masks', t => {
  const dataDir = temp(t);
  const proxy = new LocalKeyProxy({ dataDir });
  assert.deepEqual(proxy.getConfig(), { providers: {
    [go]: { upstreamBaseUrl: 'https://opencode.ai/inference/go/openai/v1', cooldownMs: 3600000, keys: [] },
  } });
  assert.throws(() => proxy.issueToken({ agentId: 'worker' }), { status: 400, code: 'KEY_PROXY_NOT_CONFIGURED' });
  proxy.saveProviders({ [go]: provider(key('a'), key('off', false)) });
  const { maskedKey } = proxy.getStatus().providers[go].keys[0];
  proxy.saveProviders({ [go]: provider(
    { id: 'a', label: 'Renamed', enabled: false, apiKey: maskedKey },
    { id: 'off', label: 'Enabled', enabled: true },
  ) });
  const saved = JSON.parse(readFileSync(join(dataDir, 'key-proxy.json'), 'utf8'));
  assert.deepEqual(saved.providers[go].keys, [
    { ...key('a', false), label: 'Renamed' }, { ...key('off'), label: 'Enabled' },
  ]);
  assert.deepEqual(new LocalKeyProxy({ dataDir }).getConfig(), saved);
  assert.deepEqual(readdirSync(dataDir), ['key-proxy.json']);
  const status = proxy.getStatus();
  assert.deepEqual(status.providers[go].keys.map(entry => entry.status), ['disabled', 'active']);
  assert.ok(!JSON.stringify(status).includes('secret-'));
  assert.ok(status.providers[go].keys.every(entry => !Object.hasOwn(entry, 'apiKey')));
  for (const config of [null, { 'bad/name': provider(key('a')) },
    { [go]: { ...provider(), upstreamBaseUrl: 'file:///etc' } },
    { [go]: { ...provider(), cooldownMs: 0 } },
    { [go]: provider({ id: 'new', enabled: true, label: 'missing key' }) },
    { [go]: provider(key('a'), key('a')) }]) {
    assert.throws(() => proxy.saveProviders(config), { status: 400, code: 'INVALID_INPUT' });
  }
  assert.deepEqual(proxy.getConfig(), saved);
});

test('key proxy shares startup, scopes bearer tokens to their provider, and revokes them on close', async t => {
  const proxy = proxyFor(t, { fetchImpl: async () => new Response('authorized') });
  proxy.saveProviders({ [go]: provider(key('a')), other: provider(key('b')) });
  const [port, second] = await Promise.all([proxy.ensureStarted(), proxy.ensureStarted()]);
  assert.equal(port, second);
  const issued = proxy.issueToken({ agentId: 'worker', runId: 'run-1' });
  assert.match(issued.token, /^[a-f0-9]{64}$/);
  assert.equal(issued.port, port);
  for (const [path, token] of [[route], [route, '0'.repeat(64)], ['/proxy/other', issued.token]]) {
    const response = await request(port, path, token);
    assert.equal(response.status, 401);
    assert.equal((await response.json()).error, 'UNAUTHORIZED');
  }
  assert.equal(await (await request(port, route, issued.token)).text(), 'authorized');
  issued.revoke();
  assert.equal((await request(port, route, issued.token)).status, 401);
  const other = proxy.issueToken({ provider: 'other' });
  assert.equal(proxy.getStatus().activeTunnels, 1);
  await proxy.close();
  assert.equal(proxy.getStatus().running, false);
  assert.equal(proxy.getStatus().activeTunnels, 0);
  assert.equal((await request(await proxy.ensureStarted(), '/proxy/other', other.token)).status, 401);
});

test('key proxy retries 429 with the same body and headers and streams SSE before the upstream ends', { timeout: 5000 }, async t => {
  let now = Date.parse('2026-01-01T00:00:00Z');
  const initialTime = now;
  const requests = [];
  let stream;
  let rateLimited = true;
  const proxy = proxyFor(t, { now: () => now, fetchImpl: async (url, init) => {
    const headers = new Headers(init.headers);
    requests.push({ url, method: init.method, headers, body: Buffer.from(init.body) });
    if (!rateLimited) return new Response('recovered');
    if (headers.get('authorization') === 'Bearer ' + key('a').apiKey) {
      return new Response('first limit', { status: 429, headers: { 'Retry-After': '2' } });
    }
    if (headers.get('authorization') === 'Bearer ' + key('b').apiKey) {
      return new Response('second limit', { status: 429, headers: { 'Retry-After': new Date(now + 4000).toUTCString() } });
    }
    return new Response(new ReadableStream({ start(controller) {
      stream = controller;
    } }), { headers: { 'content-type': 'text/event-stream', 'x-response': 'streamed', connection: 'x-hop', 'x-hop': 'never' } });
  } });
  proxy.saveProviders({ [go]: provider(key('off', false), key('a'), key('b'), key('c')) });
  await proxy.ensureStarted();
  const { port, token } = proxy.issueToken({ agentId: 'worker' });
  const body = JSON.stringify({ stream: true, prompt: '中文' });
  const send = () => request(port, route + '/chat/completions?stream=1', token, {
    method: 'POST', body, headers: { 'x-opencode-session': 'session-1', 'x-session-affinity': 'same',
      'content-type': 'application/json' },
  });
  const response = await send();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/event-stream');
  assert.equal(response.headers.get('x-response'), 'streamed');
  assert.equal(response.headers.get('x-hop'), null);
  const reader = response.body.getReader();
  stream.enqueue(Buffer.from('data: first\n\n'));
  assert.equal(Buffer.from((await reader.read()).value).toString(), 'data: first\n\n');
  stream.enqueue(Buffer.from('data: second\n\n'));
  stream.close();
  assert.equal(Buffer.from((await reader.read()).value).toString(), 'data: second\n\n');
  assert.equal((await reader.read()).done, true);
  assert.deepEqual(requests.map(item => item.headers.get('authorization')),
    ['a', 'b', 'c'].map(id => 'Bearer ' + key(id).apiKey));
  for (const item of requests) {
    assert.equal(item.url, 'https://upstream.test/v1/chat/completions?stream=1');
    assert.equal(item.method, 'POST');
    assert.equal(item.body.toString(), body);
    assert.equal(item.headers.get('x-opencode-session'), 'session-1');
    assert.equal(item.headers.get('x-session-affinity'), 'same');
    for (const name of ['connection', 'host', 'content-length']) assert.equal(item.headers.get(name), null);
  }
  const status = () => proxy.getStatus().providers[go].keys;
  assert.deepEqual(status().map(item => [item.status, item.requests, item.rateLimits]),
    [['disabled', 0, 0], ['cooldown', 1, 1], ['cooldown', 1, 1], ['active', 1, 0]]);
  assert.equal(status()[1].cooldownUntil, initialTime + 2000);
  assert.equal(status()[1].lastError, 'HTTP 429');
  assert.equal(status()[2].cooldownRemainingMs, 4000);
  rateLimited = false;
  now += 2001;
  assert.equal(await (await send()).text(), 'recovered');
  assert.equal(requests.at(-1).headers.get('authorization'), 'Bearer ' + key('a').apiKey);
  assert.equal(status()[1].status, 'active');
  assert.equal(status()[1].lastUsedAt, now);
  assert.equal(status()[2].status, 'cooldown');
});

test('key proxy relays the final 429 and makes a best-effort attempt on the earliest cooling key', async t => {
  const calls = [];
  const now = 1000;
  const proxy = proxyFor(t, { now: () => now, fetchImpl: async (url, { headers }) => {
    const first = headers.authorization === 'Bearer ' + key('a').apiKey;
    calls.push(first ? 'a' : 'b');
    return new Response(first ? 'quota A' : 'quota B', {
      status: 429, headers: first ? { 'retry-after': '4' } : { 'retry-after': 'junk' },
    });
  } });
  proxy.saveProviders({ [go]: provider(key('b'), key('a')) });
  const port = await proxy.ensureStarted();
  const { token } = proxy.issueToken({});
  for (let i = 0; i < 2; i++) {
    const response = await request(port, route, token);
    assert.equal(response.status, 429);
    assert.equal(response.headers.get('retry-after'), '4');
    assert.equal(await response.text(), 'quota A');
  }
  assert.deepEqual(calls, ['b', 'a', 'a']);
  assert.deepEqual(proxy.getStatus().providers[go].keys.map(entry => entry.cooldownUntil), [now + 6000, now + 4000]);
});

test('key proxy rejects bodies larger than 32 MiB before sending them upstream', async t => {
  const upstream = t.mock.fn(async () => new Response('unexpected'));
  const proxy = proxyFor(t, { fetchImpl: upstream });
  proxy.saveProviders({ [go]: provider(key('a')) });
  const port = await proxy.ensureStarted();
  const { token } = proxy.issueToken({});
  const result = await request(port, route, token, { method: 'POST', body: Buffer.alloc(32 * 1024 * 1024 + 1) });
  assert.equal(result.status, 413);
  assert.equal((await result.json()).error, 'TOO_LARGE');
  assert.equal(upstream.mock.callCount(), 0);
});

function mockSpawn(t, spawn) {
  const mock = t.mock.method(childProcess, 'spawn', spawn);
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
}

function fakeChild() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => child.emit('close', null);
  return child;
}

function sshAgent(extra = {}) {
  return { id: 'worker', cwd: "/srv/中文 o'clock", model: 'opencode-go/model', effort: 'high', session_id: 'session-id',
    extra_config_json: JSON.stringify({ sshHost: 'compute', remoteBin: '/opt/opencode', ...extra }) };
}

function tunnelArgs(args) {
  const [, remote, local] = args[args.indexOf('-R') + 1].match(/^127\.0\.0\.1:(\d+):127\.0\.0\.1:(\d+)$/);
  const config = JSON.parse(args.at(-1).match(/OPENCODE_CONFIG_CONTENT='([^']+)'/)[1]);
  return { remote: Number(remote), local: Number(local), config };
}

test('SSH adapter scopes port allocations to each host, injects inline config, and cleans up on every launch path', async t => {
  const proxy = proxyFor(t, { fetchImpl: async () => new Response('ok') });
  proxy.saveProviders({ 'custom.go': provider(key('a')) });
  const calls = [];
  let throwNext = false;
  mockSpawn(t, (command, args) => {
    if (throwNext) {
      throwNext = false;
      throw new Error('synchronous spawn failure');
    }
    const child = fakeChild();
    calls.push({ args, child });
    return child;
  });
  const adapter = new OpenCodeSshAdapter({ keyProxy: proxy, tunnelPortStart: 18910, tunnelPortEnd: 18911 });
  const agent = sshAgent({ useKeyProxy: true, keyProxyProvider: 'custom.go', standaloneCli: true });
  assert.throws(() => adapter.start(agent, 'message'), { code: 'KEY_PROXY_NOT_RUNNING' });
  const localPort = await adapter.prepare(agent);
  const first = adapter.start(agent, 'message', { runId: 'run-1' });
  adapter.start(agent, 'also running');
  adapter.start(sshAgent({ useKeyProxy: true, keyProxyProvider: 'custom.go', sshHost: 'other' }), 'other host');
  assert.throws(() => adapter.start(agent, 'no port'), { code: 'SSH_TUNNEL_PORTS_EXHAUSTED' });
  assert.deepEqual(calls.map(({ args }) => tunnelArgs(args).remote), [18910, 18911, 18910]);
  assert.deepEqual(calls[0].args.slice(0, 14), [
    '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15',
    '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=3',
    '-o', 'ExitOnForwardFailure=yes',
    '-R', `127.0.0.1:18910:127.0.0.1:${localPort}`, '--', 'compute',
  ]);
  assert.match(calls[0].args.at(-1), /^cd '\/srv\/中文 o'\\''clock' && .* '\/opt\/opencode' run --format json --standalone --session 'session-id' --model 'opencode-go\/model#high'$/);
  const { baseURL, apiKey } = tunnelArgs(calls[0].args).config.provider['custom.go'].options;
  assert.equal(baseURL, 'http://127.0.0.1:18910/proxy/custom.go');
  assert.match(apiKey, /^[0-9a-f]{64}$/);
  assert.equal(first.stdin.read().toString(), 'message');
  assert.equal((await request(localPort, '/proxy/custom.go', apiKey)).status, 200);
  first.emit('error', new Error('async spawn failure'));
  assert.equal((await request(localPort, '/proxy/custom.go', apiKey)).status, 401);
  throwNext = true;
  assert.throws(() => adapter.start(agent, 'fails'), /synchronous spawn failure/);
  assert.equal(proxy.getStatus().activeTunnels, 2);
  const replacement = adapter.start(agent, 'reused');
  first.emit('close', 1);
  assert.equal(tunnelArgs(calls.at(-1).args).remote, 18910);
  assert.throws(() => adapter.start(agent, 'still full'), { code: 'SSH_TUNNEL_PORTS_EXHAUSTED' });
  replacement.emit('close', 0);
  for (const { child } of calls.slice(1, 3)) child.emit('close', 0);
  assert.equal(proxy.getStatus().activeTunnels, 0);

  adapter.start(sshAgent(), 'legacy');
  const legacy = calls.at(-1).args;
  assert.deepEqual(legacy.slice(0, -1), [
    '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15',
    '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=3',
    '--', 'compute',
  ]);
  assert.equal(legacy.at(-1), "env OPENCODE_DISABLE_AUTOUPDATE=true '/opt/opencode' 'run' '--format' 'json' '--dir' " +
    "'/srv/中文 o'\\''clock' '--thinking' '-s' 'session-id' '-m' 'opencode-go/model' '--variant' 'high'");
});

const probeLine = (bin = '', version = '', curl = 1, bwrap = 0) =>
  `orgdeck-opencode\tLinux\tx86_64\t${bin}\t${curl}\t${bwrap}\t${version}\n`;

function scriptedSsh(t, respond) {
  const calls = [];
  mockSpawn(t, (command, args) => {
    const child = fakeChild();
    const done = async () => {
      const chunks = [];
      for await (const chunk of child.stdin) chunks.push(chunk);
      const call = { args, script: args.at(-1), input: Buffer.concat(chunks) };
      calls.push(call);
      const { stdout, stderr, code = 0 } = respond(call, calls.length - 1);
      child.stdout.end(stdout);
      child.stderr.end(stderr);
      child.emit('close', code);
    };
    done().catch(error => {
      child.emit('error', error);
      child.emit('close', 1);
    });
    return child;
  });
  return calls;
}

test('SSH probe reports installed, missing and unreachable hosts and validates commands', async t => {
  const calls = scriptedSsh(t, ({ args }) => {
    if (args.at(-2) === 'installed') return { stdout: 'login banner\n' + probeLine('/opt/oc', '2.2.6', 1, 1) };
    if (args.at(-2) === 'missing') return { stdout: probeLine('', '', 0) };
    return { code: 255, stderr: 'ssh: access denied\n' };
  });
  const installed = await probeRemoteOpenCode('installed', { remoteBin: '/opt/oc' });
  assert.deepEqual(installed, { sshHost: 'installed', reachable: true, os: 'Linux', arch: 'x86_64',
    installed: true, binPath: '/opt/oc', version: '2.2.6', hasCurl: true, hasBwrap: true });
  const missing = await probeRemoteOpenCode('missing');
  assert.deepEqual(missing, { sshHost: 'missing', reachable: true, os: 'Linux', arch: 'x86_64',
    installed: false, binPath: null, version: null, hasCurl: false, hasBwrap: false });
  const offline = await probeRemoteOpenCode('offline');
  assert.equal(offline.reachable, false);
  assert.equal(offline.installed, false);
  assert.match(offline.error, /access denied/);
  assert.deepEqual(calls[0].args.slice(0, -1), ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '--', 'installed']);
  assert.match(calls[0].script, /^BIN='\/opt\/oc'/);
  assert.match(calls[0].script, /"\$FOUND" --version/);
  assert.match(calls[0].script, /\$HOME\/\.local\/bin\/opencode/);
  await assert.rejects(probeRemoteOpenCode('host;id'), { code: 'INVALID_INPUT' });
  await assert.rejects(probeRemoteOpenCode('host', { remoteBin: '$(id)' }), { code: 'INVALID_INPUT' });
  assert.equal(calls.length, 3);
});

test('SSH bootstrap skips existing OpenCode, uses the official installer, and reports a lack of curl', async t => {
  const calls = scriptedSsh(t, ({ args }, index) => {
    if (args.at(-2) === 'existing') return { stdout: probeLine('/opt/opencode', '2.2.6') };
    if (args.at(-2) === 'no-curl') return { stdout: probeLine('', '', 0) };
    if (index === 2) return { stdout: probeLine() };
    if (index === 3) return { stdout: 'installed by script\n' };
    return { stdout: probeLine('/home/worker/.opencode/bin/opencode', '1.2.3') };
  });
  assert.deepEqual(await bootstrapRemoteOpenCode('existing'), {
    ok: true, alreadyInstalled: true, binPath: '/opt/opencode', version: '2.2.6', method: 'existing',
  });
  assert.match((await bootstrapRemoteOpenCode('no-curl')).log, /curl/);
  const result = await bootstrapRemoteOpenCode('install', { method: 'installer' });
  assert.deepEqual(result, { ok: true, binPath: '/home/worker/.opencode/bin/opencode', version: '1.2.3',
    method: 'installer', alreadyInstalled: false, log: 'installed by script' });
  assert.match(calls[3].script, /OPENCODE_NO_MODIFY_PATH=1 .*curl -fsSL https:\/\/opencode\.ai\/install \| bash -s -- --no-modify-path/);
  assert.equal(calls[3].input.length, 0);
});

test('SSH bootstrap streams binary bytes over stdin and validates host, directory, and source file', async t => {
  const dir = temp(t);
  const binary = join(dir, 'opencode');
  const bytes = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0xfa, 0xff, 0x0a]);
  writeFileSync(binary, bytes);
  const installDir = '$HOME/tools';
  const calls = scriptedSsh(t, ({ script }) => ({ stdout: script.startsWith('BIN=') ?
    (script.startsWith('BIN="$HOME"') ? probeLine('/home/worker/tools/opencode', '2.2.6') : probeLine()) : '' }));
  for (const method of ['auto', 'upload']) {
    assert.deepEqual(await bootstrapRemoteOpenCode('upload', { method, localBinaryPath: binary, installDir }), {
      ok: true, binPath: '/home/worker/tools/opencode', version: '2.2.6', method: 'upload', alreadyInstalled: false, log: '',
    });
  }
  for (const call of [calls[1], calls[4]]) {
    assert.deepEqual(call.input, bytes);
    assert.ok(call.args.includes('-T'));
    assert.match(call.script, /DIR="\$HOME"'\/tools'/);
    assert.match(call.script, /mktemp "\$DIR\/opencode\.tmp\./);
    assert.match(call.script, /cat > "\$TMP"/);
    assert.match(call.script, /wc -c/);
    assert.match(call.script, /chmod 700 "\$TMP" && mv -f "\$TMP" "\$DIR\/opencode"/);
  }
  await assert.rejects(bootstrapRemoteOpenCode('bad host'), { code: 'INVALID_INPUT' });
  for (const unsafe of ['relative', '/etc/../tmp', '$HOME/$(id)', '/tmp;id', '/tmp\n']) {
    await assert.rejects(bootstrapRemoteOpenCode('upload', { installDir: unsafe }), { code: 'INVALID_INPUT' });
  }
  await assert.rejects(bootstrapRemoteOpenCode('upload', { method: 'invalid' }), { code: 'INVALID_INPUT' });
  assert.equal(calls.length, 6);
  for (const localBinaryPath of [undefined, dir, join(dir, 'missing')]) {
    await assert.rejects(bootstrapRemoteOpenCode('upload', { method: 'upload', localBinaryPath }), { code: 'INVALID_INPUT' });
  }
  assert.equal(calls.length, 9);
});

test('the default hub adapter starts the proxy lazily and closes it with the hub without a listener', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'orgdeck-key-proxy-hub-'));
  const keyProxy = new LocalKeyProxy({ dataDir });
  const hub = createHubServer({ dataDir, keyProxy, enableCron: false });
  let closed = false;
  t.after(async () => {
    if (!closed) await hub.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const worker = hub.db.createAgent({ name: 'Remote', role: 'worker', engine: 'opencode-ssh', cwd: '/srv/work',
    extra_config_json: JSON.stringify({ sshHost: 'compute', useKeyProxy: true }), auto_report_to: null });
  const issue = t.mock.method(keyProxy, 'issueToken');
  const calls = scriptedSsh(t, () => ({ stdout: JSON.stringify({ type: 'step_finish', part: { reason: 'stop' } }) + '\n' }));
  assert.equal(keyProxy.port, null);
  const { run: failed } = hub.scheduler.sendTask(worker.id, 'unconfigured');
  await until(() => hub.db.getRun(failed.id).status === 'failed');
  assert.equal(calls.length, 0);
  keyProxy.saveProviders({ [go]: provider(key('a')) });
  const { run } = hub.scheduler.sendTask(worker.id, 'work');
  await until(() => hub.db.getRun(run.id).status === 'completed');
  assert.deepEqual(calls[0].input, Buffer.from('work'));
  assert.equal(tunnelArgs(calls[0].args).local, keyProxy.port);
  assert.deepEqual(issue.mock.calls.at(-1).arguments, [{ agentId: worker.id, runId: run.id, provider: go }]);
  assert.equal(keyProxy.getStatus().activeTunnels, 0);
  await hub.close();
  closed = true;
  assert.equal(keyProxy.port, null);
});

test('hub REST and authenticated MCP expose validated proxy configuration and remote tools', async t => {
  const calls = [];
  const remoteBootstrap = {
    probeRemoteOpenCode(sshHost, { remoteBin }) {
      calls.push({ sshHost, remoteBin });
      return { sshHost, reachable: true, binPath: remoteBin ?? '/usr/bin/opencode' };
    },
    bootstrapRemoteOpenCode(sshHost, options) {
      calls.push({ sshHost, ...options });
      return { ok: true, method: options.method ?? 'installer' };
    },
  };
  const hub = await testHub(t, { remoteBootstrap });
  const api = (path, method = 'GET', body) => fetch(hub.url + '/api' + path, {
    method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const initial = await (await api('/key-proxy')).json();
  assert.equal(initial.running, false);
  assert.deepEqual(initial.providers[go].keys, []);
  assert.equal((await api('/key-proxy', 'PUT', { providers: [] })).status, 400);
  const saved = await (await api('/key-proxy', 'PUT', { providers: { [go]: provider(key('a')) } })).json();
  assert.ok(saved.providers[go].keys[0].maskedKey.endsWith('1234'));
  assert.ok(!JSON.stringify(saved).includes(key('a').apiKey));
  assert.deepEqual(await (await api('/key-proxy')).json(), saved);
  assert.equal((await api('/ssh/probe', 'POST', { sshHost: 'host;whoami' })).status, 400);
  assert.equal((await api('/ssh/probe', 'POST', { sshHost: 'host', remoteBin: '/bin/bad\n' })).status, 400);
  assert.deepEqual(await (await api('/ssh/probe', 'POST', { sshHost: 'host', remoteBin: '/opt/oc' })).json(),
    { sshHost: 'host', reachable: true, binPath: '/opt/oc' });
  assert.equal((await api('/ssh/bootstrap', 'POST', { sshHost: 'host', method: 'anything' })).status, 400);
  assert.equal((await api('/ssh/bootstrap', 'POST', { sshHost: 'host', localBinaryPath: 42 })).status, 400);
  assert.deepEqual(await (await api('/ssh/bootstrap', 'POST',
    { sshHost: 'host', method: 'upload', localBinaryPath: 'local/oc' })).json(), { ok: true, method: 'upload' });

  const gm = hub.db.listAgents().find(agent => agent.role === 'gm');
  const { context } = await turn(hub, gm);
  const mcp = client(t, context);
  const { tools } = await mcp.request('tools/list');
  assert.deepEqual(tools.find(tool => tool.name === 'bootstrap_remote_opencode').inputSchema.properties.method.enum,
    ['auto', 'installer']);
  assert.match(tools.find(tool => tool.name === 'create_agent').inputSchema.properties.extra_config_json.description,
    /useKeyProxy.*keyProxyProvider.*standaloneCli/);
  assert.deepEqual(await mcp.tool('probe_remote_opencode', { sshHost: 'mcp-host' }),
    { isError: false, value: { sshHost: 'mcp-host', reachable: true, binPath: '/usr/bin/opencode' } });
  assert.deepEqual(await mcp.tool('bootstrap_remote_opencode', { sshHost: 'mcp-host' }),
    { isError: false, value: { ok: true, method: 'installer' } });
  for (const extra of [{ method: 'upload' }, { method: 'auto', localBinaryPath: 'local/oc' }]) {
    const rejected = await mcp.tool('bootstrap_remote_opencode', { sshHost: 'mcp-host', ...extra });
    assert.equal(rejected.isError, true);
    assert.equal(rejected.value.status, 400);
  }
  assert.deepEqual(calls, [
    { sshHost: 'host', remoteBin: '/opt/oc' },
    { sshHost: 'host', method: 'upload', localBinaryPath: 'local/oc' },
    { sshHost: 'mcp-host', remoteBin: undefined },
    { sshHost: 'mcp-host', method: undefined },
  ]);

  const agent = { name: 'Remote', role: 'worker', engine: 'opencode-ssh', cwd: '/srv' };
  for (const extra of [{ useKeyProxy: 'true' }, { keyProxyProvider: 'nice/bad' }, { standaloneCli: 1 }]) {
    assert.equal((await api('/agents', 'POST', { ...agent, extra_config_json: { sshHost: 'host', ...extra } })).status, 400);
  }
  const extra = { sshHost: 'host', useKeyProxy: true, keyProxyProvider: go, standaloneCli: true };
  const response = await api('/agents', 'POST', { ...agent, extra_config_json: extra });
  assert.equal(response.status, 201);
  assert.deepEqual(JSON.parse((await response.json()).extra_config_json), extra);
});

test('key proxy returns 504 and records lastError when upstream headers time out', { timeout: 5000 }, async t => {
  let aborted = false;
  const proxy = proxyFor(t, {
    upstreamHeaderTimeoutMs: 60,
    fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        aborted = true;
        reject(new Error('aborted'));
      });
    }),
  });
  proxy.saveProviders({ [go]: provider(key('a')) });
  const port = await proxy.ensureStarted();
  const { token } = proxy.issueToken({ agentId: 'worker' });
  const response = await request(port, route + '/chat/completions', token, { method: 'POST', body: '{}' });
  assert.equal(response.status, 504);
  assert.equal((await response.json()).error, 'UPSTREAM_TIMEOUT');
  assert.equal(aborted, true);
  assert.equal(proxy.getStatus().providers[go].keys[0].lastError, 'Upstream timeout (headers)');
});

test('key proxy aborts stalled SSE stream and records lastError after idle timeout', { timeout: 5000 }, async t => {
  let aborted = false;
  const proxy = proxyFor(t, {
    upstreamHeaderTimeoutMs: 500,
    upstreamIdleTimeoutMs: 70,
    fetchImpl: async (_url, init) => {
      init.signal.addEventListener('abort', () => { aborted = true; });
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(Buffer.from('data: chunk-1\n\n'));
          // Intentionally stall forever after first chunk.
        },
      }), { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  proxy.saveProviders({ [go]: provider(key('a')) });
  const port = await proxy.ensureStarted();
  const { token } = proxy.issueToken({ agentId: 'worker' });
  const response = await request(port, route + '/chat/completions', token, { method: 'POST', body: '{}' });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  const first = await reader.read();
  assert.equal(Buffer.from(first.value).toString(), 'data: chunk-1\n\n');
  await assert.rejects(() => reader.read());
  await until(() => aborted && proxy.getStatus().providers[go].keys[0].lastError === 'Upstream stream idle timeout');
});

test('local OpenCodeAdapter auto-routes configured providers through key-proxy and revokes token on exit', async t => {
  const proxy = proxyFor(t, { fetchImpl: async () => new Response('ok') });
  proxy.saveProviders({ [go]: provider(key('a')) });
  const spawned = [];
  mockSpawn(t, (_command, _args, options) => {
    const child = fakeChild();
    spawned.push({ options, child });
    return child;
  });
  const adapter = new OpenCodeAdapter({ command: 'opencode', keyProxy: proxy });
  const agent = { id: 'local-oc', cwd: process.cwd(), model: 'opencode-go/deepseek-v4-pro', extra_config_json: null };

  const port = await adapter.prepare(agent);
  assert.equal(typeof port, 'number');
  const child = adapter.start(agent, 'hello', {
    runId: 'run-local-1',
    hubContext: { url: 'http://127.0.0.1:18800', token: '0'.repeat(64), callerId: 'local-oc', runId: 'run-local-1' },
  });
  const cfg = JSON.parse(spawned[0].options.env.OPENCODE_CONFIG_CONTENT);
  assert.equal(cfg.provider[go].options.baseURL, `http://127.0.0.1:${port}/proxy/${go}`);
  assert.match(cfg.provider[go].options.apiKey, /^[0-9a-f]{64}$/);
  assert.equal(cfg.mcp.agent_hub.enabled, true);
  assert.equal((await request(port, route, cfg.provider[go].options.apiKey)).status, 200);
  child.emit('close', 0);
  assert.equal((await request(port, route, cfg.provider[go].options.apiKey)).status, 401);

  // Explicit opt-out via useKeyProxy: false skips key-proxy injection
  const optOut = { ...agent, extra_config_json: JSON.stringify({ useKeyProxy: false }) };
  assert.equal(await adapter.prepare(optOut), undefined);
  adapter.start(optOut, 'direct');
  assert.equal(spawned[1].options.env.OPENCODE_CONFIG_CONTENT, undefined);
});

test('key proxy supports Anthropic x-api-key protocol, model discovery, and custom OpenCode provider injection', async t => {
  const seen = [];
  const proxy = proxyFor(t, {
    fetchImpl: async (url, init) => {
      const headers = new Headers(init.headers);
      seen.push({ url, method: init.method, auth: headers.get('authorization'), xApiKey: headers.get('x-api-key') });
      if (url.endsWith('/models')) {
        if (headers.get('x-api-key') === 'bad-key') return new Response('unauthorized', { status: 401 });
        return new Response(JSON.stringify({
          data: [
            { id: 'claude-sonnet-4-5', display_name: 'Claude Sonnet 4.5' },
            { id: 'claude-opus-4-1', display_name: 'Claude Opus 4.1' },
          ],
        }), { headers: { 'content-type': 'application/json' } });
      }
      if (headers.get('x-api-key') === key('a').apiKey) {
        return new Response('rate limited', { status: 429, headers: { 'Retry-After': '10' } });
      }
      return new Response(JSON.stringify({ ok: true }), { headers: { 'content-type': 'application/json' } });
    },
  });

  proxy.saveProviders({
    [go]: provider(key('g')),
    'claude-relay': {
      displayName: '我的中转站',
      protocol: 'anthropic',
      upstreamBaseUrl: 'https://relay.test/v1',
      cooldownMs: 60000,
      keys: [key('a'), key('b')],
      models: [{ id: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5' }],
    },
  });

  // Model discovery using saved key and explicit key
  const fetched = await proxy.fetchUpstreamModels({
    provider: 'claude-relay',
    upstreamBaseUrl: 'https://relay.test/v1',
    protocol: 'anthropic',
  });
  assert.equal(fetched.count, 2);
  assert.deepEqual(fetched.models.map(m => m.id), ['claude-opus-4-1', 'claude-sonnet-4-5']);
  assert.equal(seen[0].xApiKey, key('a').apiKey);
  assert.equal(seen[0].auth, null);
  await assert.rejects(
    () => proxy.fetchUpstreamModels({ upstreamBaseUrl: 'https://relay.test/v1', protocol: 'anthropic', apiKey: 'bad-key' }),
    { status: 502, code: 'UPSTREAM_ERROR' }
  );

  // Anthropic x-api-key incoming token auth + 429 failover to second key via x-api-key
  const port = await proxy.ensureStarted();
  const issued = proxy.issueToken({ agentId: 'worker', provider: 'claude-relay' });
  const okRes = await fetch(`http://127.0.0.1:${port}/proxy/claude-relay/messages`, {
    method: 'POST',
    headers: { 'x-api-key': issued.token, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'claude-sonnet-4-5' }),
  });
  assert.equal(okRes.status, 200);
  const proxyCalls = seen.filter(entry => entry.url.endsWith('/messages'));
  assert.equal(proxyCalls.length, 2);
  assert.deepEqual(proxyCalls.map(entry => entry.xApiKey), [key('a').apiKey, key('b').apiKey]);
  assert.deepEqual(proxyCalls.map(entry => entry.auth), [null, null]);
  issued.revoke();

  // OpenCodeAdapter injects @ai-sdk/anthropic + name + models (including active ad-hoc model)
  const spawned = [];
  mockSpawn(t, (_command, args, options) => {
    const child = fakeChild();
    spawned.push({ args, options, child });
    return child;
  });
  const localAdapter = new OpenCodeAdapter({ command: 'opencode', keyProxy: proxy });
  const localAgent = { id: 'a1', cwd: process.cwd(), model: 'claude-relay/claude-opus-4-1', extra_config_json: null };
  await localAdapter.prepare(localAgent);
  const localChild = localAdapter.start(localAgent, 'hi');
  const localCfg = JSON.parse(spawned[0].options.env.OPENCODE_CONFIG_CONTENT);
  assert.equal(localCfg.provider['claude-relay'].npm, '@ai-sdk/anthropic');
  assert.equal(localCfg.provider['claude-relay'].name, '我的中转站');
  assert.equal(localCfg.provider['claude-relay'].models['claude-sonnet-4-5'].name, 'Claude Sonnet 4.5');
  assert.equal(localCfg.provider['claude-relay'].models['claude-opus-4-1'].name, 'claude-opus-4-1');
  localChild.emit('close', 0);

  // OpenCodeSshAdapter infers custom provider from model prefix and injects full provider config
  const sshAdapter = new OpenCodeSshAdapter({ keyProxy: proxy });
  const sshAgentObj = {
    id: 'a2', cwd: '/srv/app', model: 'claude-relay/claude-sonnet-4-5',
    extra_config_json: JSON.stringify({ sshHost: 'compute', useKeyProxy: true }),
  };
  await sshAdapter.prepare(sshAgentObj);
  const sshChild = sshAdapter.start(sshAgentObj, 'hi');
  const remoteCfg = tunnelArgs(spawned[1].args).config.provider['claude-relay'];
  assert.equal(remoteCfg.npm, '@ai-sdk/anthropic');
  assert.equal(remoteCfg.name, '我的中转站');
  assert.equal(remoteCfg.models['claude-sonnet-4-5'].name, 'Claude Sonnet 4.5');
  sshChild.emit('close', 0);
});

test('hub REST merges custom key-proxy models into OpenCode engine options and exposes fetch-models endpoint', async t => {
  const hub = await testHub(t, {
    keyProxy: new LocalKeyProxy({
      dataDir: temp(t),
      fetchImpl: async () => new Response(JSON.stringify({
        data: [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }],
      }), { headers: { 'content-type': 'application/json' } }),
    }),
    engineOptions: async () => ({
      opencode: { models: [{ id: 'opencode-go/deepseek-v4-pro', label: 'opencode-go/deepseek-v4-pro' }], efforts: ['high'] },
      'opencode-ssh': { models: [{ id: 'opencode-go/deepseek-v4-pro', label: 'opencode-go/deepseek-v4-pro' }], efforts: ['high'] },
    }),
  });
  const api = (path, method = 'GET', body) => fetch(hub.url + '/api' + path, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

  const fetchRes = await api('/key-proxy/fetch-models', 'POST', {
    upstreamBaseUrl: 'https://api.deepseek.com/v1',
    protocol: 'openai-compatible',
    apiKey: 'sk-live-test',
  });
  assert.equal(fetchRes.status, 200);
  const fetched = await fetchRes.json();
  assert.equal(fetched.count, 2);
  assert.deepEqual(fetched.models.map(m => m.id), ['deepseek-chat', 'deepseek-reasoner']);

  const saveRes = await api('/key-proxy', 'PUT', {
    providers: {
      [go]: provider(key('a')),
      deepseek: {
        displayName: 'DeepSeek 官方',
        protocol: 'openai-compatible',
        upstreamBaseUrl: 'https://api.deepseek.com/v1',
        cooldownMs: 60000,
        keys: [key('d')],
        models: [{ id: 'deepseek-chat', label: 'DeepSeek V3' }],
      },
    },
  });
  assert.equal(saveRes.status, 200);

  const optsRes = await api('/engines/options');
  assert.equal(optsRes.status, 200);
  const opts = await optsRes.json();
  assert.deepEqual(opts.opencode.models[0], { id: 'deepseek/deepseek-chat', label: '[DeepSeek 官方] DeepSeek V3' });
  assert.deepEqual(opts['opencode-ssh'].models[0], { id: 'deepseek/deepseek-chat', label: '[DeepSeek 官方] DeepSeek V3' });
  assert.ok(opts.opencode.models.some(m => m.id === 'opencode-go/deepseek-v4-pro'));
});

test('manageKeys prioritizes, reorders, toggles, clears cooldown, and preferredKeyId pins per-agent traffic with 429 failover', async t => {
  let clock = 10_000;
  const usedAuths = [];
  let failKey = null;
  const dir = temp(t);
  const proxy = new LocalKeyProxy({
    dataDir: dir,
    now: () => clock,
    fetchImpl: async (_url, init) => {
      const auth = init.headers.authorization;
      usedAuths.push(auth);
      if (failKey && auth === 'Bearer ' + failKey) {
        return new Response('limited', { status: 429, headers: { 'retry-after': '120' } });
      }
      return new Response('ok');
    },
  });
  t.after(() => proxy.close());
  proxy.saveProviders({
    [go]: provider(
      { id: 'primary', label: 'Primary', apiKey: 'sk-secret-primary-1111', enabled: true },
      { id: 'backup', label: 'Backup', apiKey: 'sk-secret-backup-2222', enabled: true },
      { id: 'reserve', label: 'Reserve', apiKey: 'sk-secret-reserve-3333', enabled: false },
    ),
  });
  const port = await proxy.ensureStarted();

  // Default order picks primary first.
  const tokDefault = proxy.issueToken({ agentId: 'a1' });
  assert.equal((await request(port, route, tokDefault.token)).status, 200);
  assert.equal(usedAuths.at(-1), 'Bearer sk-secret-primary-1111');

  // Prioritize disabled reserve -> moves to index 0 and auto-enables, immediately routing next request to reserve.
  const pri = proxy.manageKeys({ provider: go, action: 'prioritize', keyId: 'reserve' });
  assert.equal(pri.ok, true);
  assert.deepEqual(pri.status.keys.map(k => [k.id, k.enabled]), [['reserve', true], ['primary', true], ['backup', true]]);
  assert.equal((await request(port, route, tokDefault.token)).status, 200);
  assert.equal(usedAuths.at(-1), 'Bearer sk-secret-reserve-3333');

  // Per-agent preferredKeyId routes specifically to backup without altering global pool order.
  const tokPinned = proxy.issueToken({ agentId: 'a2', preferredKeyId: 'backup' });
  assert.equal((await request(port, route, tokPinned.token)).status, 200);
  assert.equal(usedAuths.at(-1), 'Bearer sk-secret-backup-2222');

  // If pinned key hits 429, automatically fails over to pool leader (reserve) and enters cooldown.
  failKey = 'sk-secret-backup-2222';
  assert.equal((await request(port, route, tokPinned.token)).status, 200);
  assert.deepEqual(usedAuths.slice(-2), ['Bearer sk-secret-backup-2222', 'Bearer sk-secret-reserve-3333']);
  assert.equal(proxy.getStatus().providers[go].keys.find(k => k.id === 'backup').status, 'cooldown');

  // clear_cooldown restores backup to active immediately.
  failKey = null;
  const cleared = proxy.manageKeys({ provider: go, action: 'clear_cooldown', keyId: 'backup' });
  assert.equal(cleared.status.keys.find(k => k.id === 'backup').status, 'active');
  assert.equal((await request(port, route, tokPinned.token)).status, 200);
  assert.equal(usedAuths.at(-1), 'Bearer sk-secret-backup-2222');

  // reorder validates exact permutation and persists across reload without corrupting raw apiKeys.
  assert.throws(() => proxy.manageKeys({ provider: go, action: 'reorder', keyIds: ['reserve', 'primary'] }), err => err.code === 'INVALID_INPUT');
  proxy.manageKeys({ provider: go, action: 'reorder', keyIds: ['backup', 'reserve', 'primary'] });
  proxy.manageKeys({ provider: go, action: 'set_enabled', keyId: 'primary', enabled: false });

  const reloaded = new LocalKeyProxy({ dataDir: dir });
  assert.deepEqual(reloaded.getConfig().providers[go].keys.map(k => [k.id, k.apiKey, k.enabled]), [
    ['backup', 'sk-secret-backup-2222', true],
    ['reserve', 'sk-secret-reserve-3333', true],
    ['primary', 'sk-secret-primary-1111', false],
  ]);

  // OpenCodeAdapter & OpenCodeSshAdapter forward extra_config_json.keyProxyKeyId into issueToken.
  const spawned = [];
  mockSpawn(t, (_command, args, options) => {
    const child = fakeChild();
    spawned.push({ args, options, child });
    return child;
  });
  const localAdapter = new OpenCodeAdapter({ command: 'opencode', keyProxy: proxy });
  const localChild = localAdapter.start({
    id: 'a-local', cwd: process.cwd(), model: 'opencode-go/deepseek-v4-pro',
    extra_config_json: JSON.stringify({ keyProxyKeyId: 'reserve' }),
  }, 'hi');
  const localToken = JSON.parse(spawned[0].options.env.OPENCODE_CONFIG_CONTENT).provider[go].options.apiKey;
  assert.equal((await request(port, route, localToken)).status, 200);
  assert.equal(usedAuths.at(-1), 'Bearer sk-secret-reserve-3333');
  localChild.emit('close', 0);

  const sshAdapter = new OpenCodeSshAdapter({ keyProxy: proxy });
  const sshChild = sshAdapter.start({
    id: 'a-ssh', cwd: '/srv/app', model: 'opencode-go/deepseek-v4-pro',
    extra_config_json: JSON.stringify({ sshHost: 'compute', useKeyProxy: true, keyProxyKeyId: 'reserve' }),
  }, 'hi');
  const sshToken = tunnelArgs(spawned[1].args).config.provider[go].options.apiKey;
  assert.equal((await request(port, route, sshToken)).status, 200);
  assert.equal(usedAuths.at(-1), 'Bearer sk-secret-reserve-3333');
  sshChild.emit('close', 0);
});

test('GM can inspect and manage key-proxy pool via MCP without exposing raw API keys, while managers are forbidden', async t => {
  const kp = new LocalKeyProxy({ dataDir: temp(t), fetchImpl: async () => new Response('ok') });
  kp.saveProviders({
    [go]: provider(
      { id: 'primary', label: 'Primary', apiKey: 'sk-top-secret-aaaa', enabled: true },
      { id: 'reserve', label: 'Reserve', apiKey: 'sk-top-secret-bbbb', enabled: true },
    ),
  });
  const hub = await testHub(t, { keyProxy: kp });
  const [gm] = hub.db.listAgents();
  const manager = hub.db.createAgent({
    name: '主管', role: 'manager', engine: 'codex', cwd: hub.cwd, parent_agent_id: gm.id, auto_report_to: gm.id,
  });

  const { context: gmCtx, run: gmRun } = await turn(hub, gm);
  const gmMcp = client(t, gmCtx);
  const { tools } = await gmMcp.request('tools/list');
  assert.ok(tools.some(item => item.name === 'list_key_proxy_status'));
  assert.ok(tools.some(item => item.name === 'manage_key_proxy'));

  const listed = await gmMcp.tool('list_key_proxy_status', { provider: go });
  assert.equal(listed.isError, false);
  assert.deepEqual(listed.value.providers[go].keys.map(k => [k.id, k.maskedKey]), [
    ['primary', '****aaaa'],
    ['reserve', '****bbbb'],
  ]);
  assert.equal(JSON.stringify(listed.value).includes('sk-top-secret'), false);

  const prioritized = await gmMcp.tool('manage_key_proxy', { provider: go, action: 'prioritize', keyId: 'reserve' });
  assert.equal(prioritized.isError, false);
  assert.deepEqual(prioritized.value.status.keys.map(k => k.id), ['reserve', 'primary']);
  assert.equal(JSON.stringify(prioritized.value).includes('sk-top-secret'), false);
  hub.finish(gm.id);
  await until(() => hub.db.getRun(gmRun.id).status === 'completed');

  const { context: mgrCtx, run: mgrRun } = await turn(hub, manager);
  const mgrMcp = client(t, mgrCtx);
  const mgrList = await mgrMcp.tool('list_key_proxy_status', {});
  assert.deepEqual([mgrList.isError, mgrList.value.status], [true, 403]);
  const mgrManage = await mgrMcp.tool('manage_key_proxy', { provider: go, action: 'prioritize', keyId: 'primary' });
  assert.deepEqual([mgrManage.isError, mgrManage.value.status], [true, 403]);
  hub.finish(manager.id);
  await until(() => hub.db.getRun(mgrRun.id).status === 'completed');

  // REST validation rejects invalid keyProxyKeyId on opencode / opencode-ssh agents.
  const badKeyRes = await fetch(hub.url + '/api/agents', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: '翻译', role: 'worker', engine: 'opencode', cwd: hub.cwd,
      extra_config_json: { keyProxyKeyId: '   ' },
    }),
  });
  assert.equal(badKeyRes.status, 400);
});
