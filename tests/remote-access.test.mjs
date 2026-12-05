import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { RemoteAccessManager } from '../src/remote-access.mjs';
import { createHubServer } from '../src/server.mjs';

function rawRequest(port, { method = 'GET', path = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ hostname: '127.0.0.1', port, method, path, headers }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}

test('RemoteAccessManager protects proxied requests with Feishu OTP and backup password while keeping localhost direct', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'orgdeck-remote-test-'));
  const sentCodes = [];
  const spawned = [];

  const mockFeishu = {
    start() {},
    close() {},
    getStatus: () => ({ enabled: true, state: 'connected' }),
    canSendLoginCode: () => true,
    async sendLoginCode(code, meta) {
      sentCodes.push({ code, meta });
      return { ok: true };
    },
  };

  const mockSpawn = (cmd, args) => {
    const child = new EventEmitter();
    child.pid = 42424;
    child.stderr = new PassThrough();
    child.killed = false;
    child.kill = () => {
      child.killed = true;
      child.emit('close', 0);
    };
    spawned.push({ cmd, args, child });
    return child;
  };

  const remoteAccess = new RemoteAccessManager({
    dataDir,
    feishuBridge: mockFeishu,
    spawnImpl: mockSpawn,
  });

  const hub = createHubServer({
    dataDir,
    defaultCwd: dataDir,
    gmSystemPrompt: null,
    enableCron: false,
    enableFeishu: false,
    remoteAccess,
    enableRemoteTunnel: true,
  });
  hub.server.listen(0, '127.0.0.1');
  await once(hub.server, 'listening');
  const port = hub.server.address().port;

  t.after(async () => {
    await hub.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  // 1. Localhost direct access bypasses auth completely
  const localAgents = await rawRequest(port, { path: '/api/agents' });
  assert.equal(localAgents.status, 200);

  // Configure remote domain, backup password & SSH tunnel
  const saveRes = await rawRequest(port, {
    method: 'PUT',
    path: '/api/remote-access',
    headers: { 'Content-Type': 'application/json' },
    body: {
      tunnelEnabled: true,
      sshHost: 'my-vps',
      remotePort: 18800,
      publicUrl: 'https://orgdeck.example.com',
      password: 'my-strong-password',
      sessionDays: 30,
    },
  });
  assert.equal(saveRes.status, 200);
  const cfg = JSON.parse(saveRes.body);
  assert.equal(cfg.hasPassword, true);
  assert.equal(cfg.feishuOtpAvailable, true);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].cmd, 'ssh');
  assert.ok(spawned[0].args.includes(`127.0.0.1:18800:127.0.0.1:${port}`));
  assert.ok(spawned[0].args.includes('my-vps'));

  // 2. Unknown Host rejected with 403
  const evilHost = await rawRequest(port, {
    path: '/api/agents',
    headers: { Host: 'evil.example.com', 'X-Forwarded-For': '8.8.8.8' },
  });
  assert.equal(evilHost.status, 403);

  const proxyHeaders = {
    Host: 'orgdeck.example.com',
    'X-Forwarded-For': '203.0.113.9',
    'X-Forwarded-Proto': 'https',
  };

  // 3. Unauthenticated remote GET / serves login.html; /api/agents returns 401; /manifest.json is allowed
  const loginPage = await rawRequest(port, { path: '/', headers: proxyHeaders });
  assert.equal(loginPage.status, 200);
  assert.match(loginPage.body, /飞书验证码/);

  const manifestRes = await rawRequest(port, { path: '/manifest.json', headers: proxyHeaders });
  assert.equal(manifestRes.status, 200);
  assert.match(manifestRes.body, /OrgDeck/);

  const unauthApi = await rawRequest(port, { path: '/api/agents', headers: proxyHeaders });
  assert.equal(unauthApi.status, 401);

  // /api/internal/mcp must be blocked when proxy headers exist
  const proxiedMcp = await rawRequest(port, {
    method: 'POST',
    path: '/api/internal/mcp',
    headers: { ...proxyHeaders, 'Content-Type': 'application/json' },
    body: { name: 'list_agents' },
  });
  assert.equal(proxiedMcp.status, 403);

  // 4. Feishu OTP request + login sets Secure HttpOnly cookie
  const otpReq = await rawRequest(port, {
    method: 'POST',
    path: '/api/auth/feishu-code',
    headers: { ...proxyHeaders, Origin: 'https://orgdeck.example.com' },
  });
  assert.equal(otpReq.status, 200);
  assert.equal(sentCodes.length, 1);
  assert.match(sentCodes[0].code, /^\d{6}$/);
  assert.equal(sentCodes[0].meta.ip, '203.0.113.9');

  // Cooldown rejects immediate second OTP request
  const otpCooldown = await rawRequest(port, {
    method: 'POST',
    path: '/api/auth/feishu-code',
    headers: proxyHeaders,
  });
  assert.equal(otpCooldown.status, 429);

  // Wrong code rejected
  const badLogin = await rawRequest(port, {
    method: 'POST',
    path: '/api/auth/login',
    headers: { ...proxyHeaders, 'Content-Type': 'application/json' },
    body: { code: '000000' },
  });
  assert.equal(badLogin.status, 401);

  // Correct OTP succeeds
  const goodLogin = await rawRequest(port, {
    method: 'POST',
    path: '/api/auth/login',
    headers: { ...proxyHeaders, 'Content-Type': 'application/json', Origin: 'https://orgdeck.example.com' },
    body: { code: sentCodes[0].code },
  });
  assert.equal(goodLogin.status, 200);
  const setCookie = goodLogin.headers['set-cookie']?.[0] || '';
  assert.match(setCookie, /orgdeck_session=v1\./);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /Secure/);
  const cookiePair = setCookie.split(';')[0];

  // Reusing same OTP fails
  const replayOtp = await rawRequest(port, {
    method: 'POST',
    path: '/api/auth/login',
    headers: { ...proxyHeaders, 'Content-Type': 'application/json' },
    body: { code: sentCodes[0].code },
  });
  assert.equal(replayOtp.status, 401);

  // Authenticated remote requests succeed for both / and /api/agents
  const authAgents = await rawRequest(port, {
    path: '/api/agents',
    headers: { ...proxyHeaders, Cookie: cookiePair },
  });
  assert.equal(authAgents.status, 200);

  const authIndex = await rawRequest(port, {
    path: '/',
    headers: { ...proxyHeaders, Cookie: cookiePair },
  });
  assert.equal(authIndex.status, 200);
  assert.match(authIndex.body, /mobile-team-list/);

  // Foreign Origin is rejected even with valid cookie
  const badOrigin = await rawRequest(port, {
    method: 'POST',
    path: '/api/stop-all',
    headers: { ...proxyHeaders, Cookie: cookiePair, Origin: 'https://attacker.evil' },
  });
  assert.equal(badOrigin.status, 403);

  // 5. Rotating sessions revokes existing cookie immediately
  const rotateRes = await rawRequest(port, {
    method: 'PUT',
    path: '/api/remote-access',
    headers: { 'Content-Type': 'application/json' },
    body: { rotateSessions: true },
  });
  assert.equal(rotateRes.status, 200);
  const revokedRes = await rawRequest(port, {
    path: '/api/agents',
    headers: { ...proxyHeaders, Cookie: cookiePair },
  });
  assert.equal(revokedRes.status, 401);

  // 6. Backup password login works
  const pwdLogin = await rawRequest(port, {
    method: 'POST',
    path: '/api/auth/login',
    headers: { ...proxyHeaders, 'Content-Type': 'application/json' },
    body: { password: 'my-strong-password' },
  });
  assert.equal(pwdLogin.status, 200);
  const pwdCookie = (pwdLogin.headers['set-cookie']?.[0] || '').split(';')[0];
  const pwdAgents = await rawRequest(port, {
    path: '/api/agents',
    headers: { ...proxyHeaders, Cookie: pwdCookie },
  });
  assert.equal(pwdAgents.status, 200);

  // 7. Tailscale Serve (*.ts.net) works alongside publicUrl with auth and origin protection
  const tsHeaders = {
    Host: 'my-host.tail12345.ts.net',
    'X-Forwarded-For': '100.64.0.10',
    'X-Forwarded-Proto': 'https',
    Origin: 'https://my-host.tail12345.ts.net',
  };
  const tsUnauth = await rawRequest(port, { path: '/api/agents', headers: tsHeaders });
  assert.equal(tsUnauth.status, 401);
  const tsLogin = await rawRequest(port, {
    method: 'POST',
    path: '/api/auth/login',
    headers: { ...tsHeaders, 'Content-Type': 'application/json' },
    body: { password: 'my-strong-password' },
  });
  assert.equal(tsLogin.status, 200);
  const tsCookie = (tsLogin.headers['set-cookie']?.[0] || '').split(';')[0];
  const tsAuthed = await rawRequest(port, { path: '/api/agents', headers: { ...tsHeaders, Cookie: tsCookie } });
  assert.equal(tsAuthed.status, 200);
  const tsSpoofHost = await rawRequest(port, {
    path: '/api/auth/status',
    headers: { Host: 'my-host.tail12345.ts.net.evil.com', 'X-Forwarded-For': '100.64.0.10' },
  });
  assert.equal(tsSpoofHost.status, 403);
});
