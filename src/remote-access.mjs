import { spawn } from 'node:child_process';
import { createHmac, randomBytes, randomInt, scryptSync, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { validateSshHost } from './adapters/opencode-ssh.mjs';
import { HubError } from './hub-error.mjs';

const cookieName = 'orgdeck_session';
const loopbackAddrs = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const proxyHeaders = ['x-forwarded-for', 'x-forwarded-host', 'x-real-ip', 'forwarded', 'cf-connecting-ip'];
const tailscaleHostPattern = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.ts\.net(?::\d{1,5})?$/i;

export function isTailscaleHost(host) {
  return typeof host === 'string' && tailscaleHostPattern.test(host.trim());
}

export function hasProxyHeaders(req) {
  return proxyHeaders.some(name => Boolean(req.headers?.[name]));
}

export function isDirectLocalRequest(req) {
  return loopbackAddrs.has(req.socket?.remoteAddress) && !hasProxyHeaders(req);
}

function clientIp(req) {
  const cf = req.headers?.['cf-connecting-ip'];
  if (typeof cf === 'string' && cf.trim()) return cf.trim();
  const xff = req.headers?.['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) return xff.split(',')[0].trim();
  const xri = req.headers?.['x-real-ip'];
  if (typeof xri === 'string' && xri.trim()) return xri.trim();
  return req.socket?.remoteAddress || 'unknown';
}

function summarizeDevice(ua) {
  const s = String(ua || '');
  if (!s) return '';
  if (/iPhone/i.test(s)) return 'iPhone';
  if (/iPad/i.test(s)) return 'iPad';
  if (/Android/i.test(s)) return 'Android';
  if (/Macintosh|Mac OS/i.test(s)) return 'macOS';
  if (/Windows/i.test(s)) return 'Windows';
  return s.slice(0, 48);
}

function parseCookies(header) {
  const out = {};
  if (typeof header !== 'string' || !header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out[key] = val;
  }
  return out;
}

function hashPassword(password, salt = randomBytes(16).toString('hex')) {
  const hash = scryptSync(password, salt, 32).toString('hex');
  return { salt, hash };
}

function verifyPassword(password, salt, expectedHash) {
  if (!salt || !expectedHash || typeof password !== 'string') return false;
  const actual = Buffer.from(scryptSync(password, salt, 32).toString('hex'), 'hex');
  const expected = Buffer.from(expectedHash, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function isHttpsRequest(req) {
  const proto = String(req.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  if (proto === 'https') return true;
  const cfVisitor = String(req.headers?.['cf-visitor'] || '');
  return cfVisitor.includes('"https"');
}

export class RemoteAccessManager {
  #configPath;
  #feishu;
  #spawn;
  #config;
  #localPort = null;
  #closed = false;
  #tunnelChild = null;
  #tunnelTimer = null;
  #tunnelAttempt = 0;
  #tunnelState = 'disabled';
  #tunnelError = null;
  #tunnelConnectedAt = null;
  #pendingOtp = null; // { code, expiresAt, attempts }
  #lastOtpSentAt = 0;
  #loginFailures = new Map(); // ip -> { count, resetAt }

  constructor({ dataDir, feishuBridge, spawnImpl = spawn }) {
    this.#configPath = join(dataDir, 'remote-access.json');
    this.#feishu = feishuBridge;
    this.#spawn = spawnImpl;
    this.#config = this.#loadConfig();
  }

  #loadConfig() {
    const defaults = {
      cookieSecret: randomBytes(32).toString('hex'),
      passwordSalt: '',
      passwordHash: '',
      sessionDays: 30,
      tunnelEnabled: false,
      sshHost: '',
      remotePort: 18800,
      publicUrl: '',
    };
    try {
      const raw = JSON.parse(readFileSync(this.#configPath, 'utf8'));
      const cfg = {
        cookieSecret: typeof raw?.cookieSecret === 'string' && raw.cookieSecret.length >= 32
          ? raw.cookieSecret : defaults.cookieSecret,
        passwordSalt: typeof raw?.passwordSalt === 'string' ? raw.passwordSalt : '',
        passwordHash: typeof raw?.passwordHash === 'string' ? raw.passwordHash : '',
        sessionDays: Number.isInteger(raw?.sessionDays) && raw.sessionDays >= 1 && raw.sessionDays <= 90
          ? raw.sessionDays : 30,
        tunnelEnabled: Boolean(raw?.tunnelEnabled),
        sshHost: typeof raw?.sshHost === 'string' ? raw.sshHost.trim() : '',
        remotePort: Number.isInteger(raw?.remotePort) && raw.remotePort >= 1024 && raw.remotePort <= 65535
          ? raw.remotePort : 18800,
        publicUrl: typeof raw?.publicUrl === 'string' ? raw.publicUrl.trim() : '',
      };
      return cfg;
    } catch (error) {
      if (error.code !== 'ENOENT') console.error('[RemoteAccess] load config error:', error.message);
      return defaults;
    }
  }

  #persistConfig(next) {
    mkdirSync(dirname(this.#configPath), { recursive: true });
    const tmp = this.#configPath + '.' + randomBytes(6).toString('hex') + '.tmp';
    try {
      writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
      renameSync(tmp, this.#configPath);
    } finally {
      rmSync(tmp, { force: true });
    }
  }

  #ensurePersistedSecret() {
    // Persist generated cookieSecret on first login so sessions survive OrgDeck restarts.
    try {
      readFileSync(this.#configPath, 'utf8');
    } catch {
      this.#persistConfig(this.#config);
    }
  }

  getStatus() {
    return {
      tunnelEnabled: this.#config.tunnelEnabled,
      sshHost: this.#config.sshHost,
      remotePort: this.#config.remotePort,
      publicUrl: this.#config.publicUrl,
      sessionDays: this.#config.sessionDays,
      hasPassword: Boolean(this.#config.passwordHash),
      feishuOtpAvailable: Boolean(this.#feishu?.canSendLoginCode?.()),
      tunnelState: this.#tunnelState,
      tunnelError: this.#tunnelError,
      tunnelConnectedAt: this.#tunnelConnectedAt,
      tunnelPid: this.#tunnelChild?.pid ?? null,
    };
  }

  saveConfig(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new HubError(400, 'INVALID_INPUT', '远程访问配置格式无效');
    }
    const next = { ...this.#config };

    if (patch.tunnelEnabled !== undefined) next.tunnelEnabled = Boolean(patch.tunnelEnabled);
    if (patch.sshHost !== undefined) {
      const host = String(patch.sshHost).trim();
      if (host) validateSshHost(host);
      next.sshHost = host;
    }
    if (patch.remotePort !== undefined) {
      const port = Number(patch.remotePort);
      if (!Number.isInteger(port) || port < 1024 || port > 65535) {
        throw new HubError(400, 'INVALID_INPUT', '远端端口需为 1024–65535 的整数');
      }
      next.remotePort = port;
    }
    if (patch.sessionDays !== undefined) {
      const days = Number(patch.sessionDays);
      if (!Number.isInteger(days) || days < 1 || days > 90) {
        throw new HubError(400, 'INVALID_INPUT', '登录保持天数需为 1–90 天');
      }
      next.sessionDays = days;
    }
    if (patch.publicUrl !== undefined) {
      const url = String(patch.publicUrl).trim().replace(/\/+$/, '');
      if (url && !/^https?:\/\/[^\s/$.?#].[^\s]*$/i.test(url)) {
        throw new HubError(400, 'INVALID_INPUT', '公网访问地址需以 https:// 或 http:// 开头');
      }
      next.publicUrl = url;
    }
    if (patch.password !== undefined) {
      const pwd = String(patch.password);
      if (pwd === '') {
        // Explicit clear only if clearPassword flag is set; empty string preserves existing password.
      } else if (pwd.length < 6 || pwd.length > 128) {
        throw new HubError(400, 'INVALID_INPUT', '备用访问密码长度需为 6–128 位');
      } else {
        const { salt, hash } = hashPassword(pwd);
        next.passwordSalt = salt;
        next.passwordHash = hash;
      }
    }
    if (patch.clearPassword === true) {
      next.passwordSalt = '';
      next.passwordHash = '';
    }
    if (patch.rotateSessions === true) {
      next.cookieSecret = randomBytes(32).toString('hex');
    }

    if (next.tunnelEnabled && !next.sshHost) {
      throw new HubError(400, 'INVALID_INPUT', '启用 SSH 反向隧道前请填写 SSH 主机别名');
    }

    const tunnelChanged = next.tunnelEnabled !== this.#config.tunnelEnabled ||
      next.sshHost !== this.#config.sshHost ||
      next.remotePort !== this.#config.remotePort;

    this.#persistConfig(next);
    this.#config = next;
    if (tunnelChanged && this.#localPort) this.#restartTunnel();
    return this.getStatus();
  }

  /* ---------- Authentication & Signed Session Cookies ---------- */

  #signToken(expSec) {
    const payload = `v1.${expSec}`;
    const sig = createHmac('sha256', this.#config.cookieSecret).update(payload).digest('hex');
    return `${payload}.${sig}`;
  }

  #verifyToken(token) {
    if (typeof token !== 'string') return false;
    const parts = token.split('.');
    if (parts.length !== 3 || parts[0] !== 'v1') return false;
    const expSec = Number(parts[1]);
    if (!Number.isSafeInteger(expSec) || expSec * 1000 <= Date.now()) return false;
    const expected = createHmac('sha256', this.#config.cookieSecret)
      .update(`${parts[0]}.${parts[1]}`).digest('hex');
    if (parts[2].length !== expected.length || !/^[0-9a-f]+$/i.test(parts[2])) return false;
    return timingSafeEqual(Buffer.from(parts[2], 'hex'), Buffer.from(expected, 'hex'));
  }

  hasVerifiedSession(req) {
    const cookies = parseCookies(req.headers?.cookie);
    return this.#verifyToken(cookies[cookieName]);
  }

  isAuthenticated(req) {
    if (isDirectLocalRequest(req)) return true;
    return this.hasVerifiedSession(req);
  }

  isAllowedRemoteHost(host) {
    if (!host) return false;
    const trimmed = String(host).trim().toLowerCase();
    if (isTailscaleHost(trimmed)) return true;
    if (!this.#config.publicUrl) return false;
    try {
      return new URL(this.#config.publicUrl).host.toLowerCase() === trimmed;
    } catch {
      return false;
    }
  }

  isAllowedOrigin(req, host) {
    const origin = req.headers?.origin;
    if (!origin) return true;
    if (origin === 'http://' + host) return true;
    if (isHttpsRequest(req) && this.isAllowedRemoteHost(host) && origin === 'https://' + host) return true;
    return false;
  }

  getAuthStatus(req) {
    const isLocal = isDirectLocalRequest(req);
    return {
      authenticated: isLocal || this.isAuthenticated(req),
      isLocal,
      feishuAvailable: Boolean(this.#feishu?.canSendLoginCode?.()),
      hasPassword: Boolean(this.#config.passwordHash),
      publicUrl: this.#config.publicUrl || null,
    };
  }

  #buildSessionCookie(req, token, maxAgeSec) {
    const attrs = [
      `${cookieName}=${token}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Lax',
      `Max-Age=${maxAgeSec}`,
    ];
    if (isHttpsRequest(req)) attrs.push('Secure');
    return attrs.join('; ');
  }

  buildLogoutCookie(req) {
    return this.#buildSessionCookie(req, '', 0);
  }

  #checkRateLimit(ip) {
    const now = Date.now();
    const record = this.#loginFailures.get(ip);
    if (record && record.resetAt > now && record.count >= 8) {
      const waitMin = Math.max(1, Math.ceil((record.resetAt - now) / 60000));
      throw new HubError(429, 'RATE_LIMITED', `失败次数过多，请 ${waitMin} 分钟后再试`);
    }
    if (record && record.resetAt <= now) this.#loginFailures.delete(ip);
  }

  #recordFailure(ip) {
    const now = Date.now();
    const record = this.#loginFailures.get(ip);
    if (!record || record.resetAt <= now) {
      this.#loginFailures.set(ip, { count: 1, resetAt: now + 15 * 60 * 1000 });
    } else {
      record.count++;
    }
    if (this.#loginFailures.size > 200) {
      this.#loginFailures.delete(this.#loginFailures.keys().next().value);
    }
  }

  async requestFeishuCode(req) {
    const ip = clientIp(req);
    this.#checkRateLimit(ip);
    const now = Date.now();
    if (now - this.#lastOtpSentAt < 30_000) {
      const wait = Math.ceil((30_000 - (now - this.#lastOtpSentAt)) / 1000);
      throw new HubError(429, 'OTP_COOLDOWN', `验证码发送过于频繁，请 ${wait} 秒后重试`);
    }
    if (!this.#feishu?.canSendLoginCode?.()) {
      throw new HubError(400, 'FEISHU_UNAVAILABLE', '飞书机器人未就绪或未绑定老板账号，请使用备用密码登录');
    }
    const code = String(randomInt(100000, 1000000));
    await this.#feishu.sendLoginCode(code, {
      ip,
      device: summarizeDevice(req.headers?.['user-agent']),
    });
    this.#lastOtpSentAt = now;
    this.#pendingOtp = { code, expiresAt: now + 5 * 60 * 1000, attempts: 0 };
    return { ok: true, expiresInSeconds: 300 };
  }

  login(req, body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new HubError(400, 'INVALID_INPUT', '登录参数无效');
    }
    const ip = clientIp(req);
    this.#checkRateLimit(ip);

    const rawCode = typeof body.code === 'string' ? body.code.trim() : '';
    const rawPassword = typeof body.password === 'string' ? body.password : '';
    let ok = false;

    if (rawCode) {
      const otp = this.#pendingOtp;
      if (!otp || otp.expiresAt <= Date.now()) {
        this.#pendingOtp = null;
        this.#recordFailure(ip);
        throw new HubError(401, 'INVALID_CODE', '验证码已过期或尚未获取，请重新发送');
      }
      otp.attempts++;
      const a = Buffer.from(rawCode.padEnd(6, ' ').slice(0, 6));
      const b = Buffer.from(otp.code);
      ok = rawCode.length === 6 && timingSafeEqual(a, b);
      if (ok || otp.attempts >= 5) this.#pendingOtp = null;
      if (!ok) {
        this.#recordFailure(ip);
        throw new HubError(401, 'INVALID_CODE', '验证码不正确');
      }
    } else if (rawPassword) {
      if (!this.#config.passwordHash) {
        throw new HubError(400, 'NO_PASSWORD', '尚未设置备用访问密码，请使用飞书验证码登录');
      }
      ok = verifyPassword(rawPassword, this.#config.passwordSalt, this.#config.passwordHash);
      if (!ok) {
        this.#recordFailure(ip);
        throw new HubError(401, 'INVALID_PASSWORD', '访问密码不正确');
      }
    } else {
      throw new HubError(400, 'INVALID_INPUT', '请输入飞书验证码或备用访问密码');
    }

    this.#loginFailures.delete(ip);
    this.#ensurePersistedSecret();
    const maxAgeSec = this.#config.sessionDays * 86400;
    const expSec = Math.floor(Date.now() / 1000) + maxAgeSec;
    const token = this.#signToken(expSec);
    return {
      ok: true,
      cookie: this.#buildSessionCookie(req, token, maxAgeSec),
      expiresAt: new Date(expSec * 1000).toISOString(),
    };
  }

  /* ---------- SSH Reverse Tunnel Auto-Keeper ---------- */

  start(localPort) {
    this.#closed = false;
    this.#localPort = localPort;
    this.#restartTunnel();
  }

  close() {
    this.#closed = true;
    this.#stopTunnel();
  }

  #stopTunnel() {
    clearTimeout(this.#tunnelTimer);
    this.#tunnelTimer = null;
    const child = this.#tunnelChild;
    this.#tunnelChild = null;
    if (child && !child.killed) {
      try { child.kill(); } catch { /* ignore */ }
    }
    this.#tunnelState = this.#config.tunnelEnabled ? 'disconnected' : 'disabled';
    this.#tunnelError = null;
  }

  #restartTunnel() {
    this.#stopTunnel();
    this.#tunnelAttempt = 0;
    if (this.#closed || !this.#config.tunnelEnabled || !this.#config.sshHost || !this.#localPort) {
      this.#tunnelState = 'disabled';
      return;
    }
    this.#launchTunnel();
  }

  #launchTunnel() {
    if (this.#closed || !this.#config.tunnelEnabled || !this.#config.sshHost || !this.#localPort) return;
    clearTimeout(this.#tunnelTimer);
    this.#tunnelState = 'connecting';

    const args = [
      '-N', '-T',
      '-o', 'ExitOnForwardFailure=yes',
      '-o', 'ServerAliveInterval=30',
      '-o', 'ServerAliveCountMax=3',
      '-o', 'ConnectTimeout=15',
      '-o', 'BatchMode=yes',
      '-R', `127.0.0.1:${this.#config.remotePort}:127.0.0.1:${this.#localPort}`,
      '--',
      this.#config.sshHost,
    ];

    let stderrBuf = '';
    const child = this.#spawn('ssh', args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    this.#tunnelChild = child;

    const stableTimer = setTimeout(() => {
      if (this.#tunnelChild === child && !this.#closed) {
        this.#tunnelAttempt = 0;
        this.#tunnelState = 'connected';
        this.#tunnelError = null;
        this.#tunnelConnectedAt = new Date().toISOString();
      }
    }, 2500).unref();

    child.stderr?.on('data', chunk => {
      stderrBuf = (stderrBuf + chunk.toString('utf8')).slice(-600);
    });

    child.once('error', err => {
      clearTimeout(stableTimer);
      if (this.#tunnelChild !== child) return;
      this.#tunnelChild = null;
      this.#scheduleTunnelReconnect(err.message);
    });

    child.once('close', code => {
      clearTimeout(stableTimer);
      if (this.#tunnelChild !== child) return;
      this.#tunnelChild = null;
      if (this.#closed) return;
      const reason = stderrBuf.trim().split(/\r?\n/).pop() || `SSH 隧道退出 (${code ?? 'unknown'})`;
      this.#scheduleTunnelReconnect(reason);
    });
  }

  #scheduleTunnelReconnect(reason) {
    if (this.#closed || !this.#config.tunnelEnabled) return;
    this.#tunnelState = 'reconnecting';
    this.#tunnelError = reason;
    const delay = Math.min(30_000, 2000 * Math.pow(2, Math.min(this.#tunnelAttempt++, 4)));
    clearTimeout(this.#tunnelTimer);
    this.#tunnelTimer = setTimeout(() => this.#launchTunnel(), delay).unref();
  }
}
