import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createCliManager, selectBinaryPath } from '../src/cli-manager.mjs';
import { CronService } from '../src/cron.mjs';
import { HubDatabase } from '../src/db.mjs';
import { createWecomNotifier, parseWecomWebhook, sendWecomTest } from '../src/notifier.mjs';

function memoryDb(t) {
  const db = new HubDatabase(':memory:');
  t.after(() => db.close());
  return db;
}

function createAgent(db, fields = {}) {
  return db.createAgent({ name: 'Audit agent', role: 'worker', engine: 'codex', cwd: tmpdir(), ...fields });
}

test('SQLite sets a busy timeout and deletes an agent together with its incoming references', t => {
  const db = memoryDb(t);
  assert.equal(db.sqlite.prepare('PRAGMA busy_timeout').get().timeout, 5000);

  const removed = createAgent(db);
  const parented = createAgent(db, { parent_agent_id: removed.id });
  const reporting = createAgent(db, { parent_agent_id: parented.id, auto_report_to: removed.id });
  const both = createAgent(db, { parent_agent_id: removed.id, auto_report_to: removed.id, archived: 1 });

  assert.equal(db.deleteAgent(removed.id), true);
  assert.equal(db.getAgent(removed.id), undefined);
  assert.equal(db.getAgent(parented.id).parent_agent_id, null);
  assert.equal(db.getAgent(reporting.id).auto_report_to, null);
  assert.equal(db.getAgent(reporting.id).parent_agent_id, parented.id);
  assert.equal(db.getAgent(both.id).parent_agent_id, null);
  assert.equal(db.getAgent(both.id).auto_report_to, null);
  assert.equal(db.deleteAgent(removed.id), false);
});

test('Cron records corrupt schedules and dispatches the later healthy schedule', async t => {
  const db = memoryDb(t);
  const agent = createAgent(db);
  const now = new Date('2026-01-05T08:00:00Z');
  const next = new Date('2026-01-05T08:01:00Z');
  const fields = { agent_id: agent.id, name: 'Audit schedule', prompt: 'Scheduled task',
    cron_expr: '* * * * *', next_run_at: now.toISOString() };
  const invalidExpression = db.createSchedule({ ...fields, cron_expr: 'invalid cron', next_run_at: next.toISOString() });
  const invalidTimestamp = db.createSchedule({ ...fields, next_run_at: 'invalid timestamp' });
  const healthy = db.createSchedule(fields);
  const sendTask = t.mock.fn(() => ({ run: { id: 'cron-run' } }));
  const cron = new CronService(db, { sendTask });

  await cron.tick(now);

  assert.match(db.getSchedule(invalidExpression.id).last_error, /无效的 Cron 表达式/);
  assert.match(db.getSchedule(invalidTimestamp.id).last_error, /下次运行时间/);
  assert.deepEqual(sendTask.mock.calls.map(call => call.arguments), [[agent.id, fields.prompt, {
    source: 'cron', queue: true, idempotencyKey: 'cron:' + healthy.id + ':' + Math.floor(now.getTime() / 60_000),
    sessionMode: 'ephemeral',
  }]]);
  const saved = db.getSchedule(healthy.id);
  assert.equal(saved.last_run_id, 'cron-run');
  assert.equal(saved.next_run_at, next.toISOString());
  assert.equal(saved.last_error, null);
});

test('Cron skips a tick that starts during dispatch and allows the next tick', async t => {
  const db = memoryDb(t);
  const agent = createAgent(db);
  const now = new Date('2026-01-05T08:00:00Z');
  db.createSchedule({ agent_id: agent.id, name: 'Overlap', prompt: 'Scheduled task',
    cron_expr: '* * * * *', next_run_at: now.toISOString() });

  let overlapping;
  let reentered = false;
  const sendTask = t.mock.fn(() => {
    if (!reentered) {
      reentered = true;
      overlapping = cron.tick(now);
    }
    return { run: { id: 'cron-run' } };
  });
  const cron = new CronService(db, { sendTask });
  const listEnabled = t.mock.method(db, 'listEnabledSchedules');

  await cron.tick(now);
  assert.ok(overlapping instanceof Promise);
  await overlapping;
  assert.equal(listEnabled.mock.callCount(), 1);
  assert.equal(sendTask.mock.callCount(), 1);

  await cron.tick(new Date('2026-01-05T08:01:00Z'));
  assert.equal(sendTask.mock.callCount(), 2);
});

test('CLI status uses a placeholder during an upgrade with a cold cache', async t => {
  const gate = Promise.withResolvers();
  const resolveBinary = t.mock.fn(command => command === 'codex' ? join(tmpdir(), 'npm', 'codex.cmd') : null);
  const runCommand = t.mock.fn(async () => ({ status: 0, output: '1.2.3' }));
  const manager = createCliManager({ resolveBinary, runCommand, onBeforeUpgrade: () => gate.promise });
  assert.equal(manager.isUpgrading('codex'), false);

  const upgrading = manager.upgrade('codex');
  try {
    assert.equal(manager.isUpgrading('codex'), true);
    assert.equal(manager.isUpgrading('agy'), false);
    const versions = await manager.checkAll({ refresh: true });
    assert.deepEqual(versions.find(result => result.engine === 'codex'), {
      engine: 'codex', label: 'OpenAI Codex CLI', command: 'codex', npmPackage: '@openai/codex',
      binaryPath: null, installed: true, currentVersion: null, latestVersion: null, installMethod: null,
      hasUpdate: false, canCheckLatest: true, canUpgrade: true, checkError: null, upgrading: true,
    });
    assert.ok(!resolveBinary.mock.calls.some(call => call.arguments[0] === 'codex'));
    assert.ok(!runCommand.mock.calls.some(({ arguments: [command, args] }) =>
      command === 'codex' || args.includes('@openai/codex')));
  } finally {
    gate.resolve();
    await upgrading;
  }

  assert.equal(manager.isUpgrading('codex'), false);
  const current = (await manager.checkAll()).find(result => result.engine === 'codex');
  assert.equal(current.currentVersion, '1.2.3');
  assert.equal(current.upgrading, false);
});

test('Windows binary lookup ranks files by executable extension and ignores directories', t => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-hub-binary-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const directory = join(dir, 'other.exe');
  mkdirSync(directory);
  const rejected = [directory, join(dir, 'missing.exe'), 'relative.exe'];
  const files = ['tool', 'tool.com', 'tool.bat', 'tool.cmd', 'tool.EXE'].map(name => join(dir, name));
  for (const file of files) writeFileSync(file, '');

  assert.equal(selectBinaryPath(rejected.join('\r\n'), 'win32'), null);
  for (let i = 0; i < files.length; i++) {
    const output = [...rejected, ...files.slice(0, i + 1)].join('\r\n');
    assert.equal(selectBinaryPath(output, 'win32'), files[i]);
  }
});

test('WeCom webhook parsing requires HTTPS and an exact authorized hostname', t => {
  const previous = process.env.AGENT_HUB_WECOM_ALLOW_HOSTS;
  t.after(() => {
    if (previous === undefined) delete process.env.AGENT_HUB_WECOM_ALLOW_HOSTS;
    else process.env.AGENT_HUB_WECOM_ALLOW_HOSTS = previous;
  });
  delete process.env.AGENT_HUB_WECOM_ALLOW_HOSTS;

  const official = 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=fixture';
  const proxy = 'https://proxy.example.test/wecom';
  assert.equal(parseWecomWebhook(official)?.href, official);
  assert.equal(parseWecomWebhook(proxy), null);
  assert.equal(parseWecomWebhook('https://qyapi.weixin.qq.com.example.test/'), null);
  assert.equal(parseWecomWebhook('https://user:pass@qyapi.weixin.qq.com/'), null);
  assert.equal(parseWecomWebhook('http://qyapi.weixin.qq.com/'), null);
  assert.equal(parseWecomWebhook(proxy, { allowAnyHost: true })?.href, proxy);
  assert.equal(parseWecomWebhook('http://proxy.example.test/', { allowAnyHost: true }), null);

  process.env.AGENT_HUB_WECOM_ALLOW_HOSTS = ' PROXY.EXAMPLE.TEST, backup.example.test ';
  assert.equal(parseWecomWebhook(proxy)?.href, proxy);
  assert.equal(parseWecomWebhook('https://backup.example.test/')?.hostname, 'backup.example.test');
  assert.equal(parseWecomWebhook('https://sub.proxy.example.test/'), null);
  assert.equal(parseWecomWebhook('http://proxy.example.test/'), null);
});

test('WeCom sends the Agy permission label and rejects HTTP before fetching', async t => {
  const agent = { name: 'Audit agent', engine: 'agy' };
  const run = { status: 'running', started_at: '2026-01-05T08:00:00Z' };
  const interaction = { kind: 'acp_permission' };
  const fetchImpl = t.mock.fn(async () => new Response('{"errcode":0}'));
  let webhook = 'http://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=fixture';
  const notify = createWecomNotifier({ getWebhook: () => webhook, fetchImpl });

  assert.equal(createWecomNotifier({ webhook, fetchImpl }), undefined);
  await assert.rejects(sendWecomTest(webhook, { fetchImpl }), /无效的企微 Webhook 地址/);
  await notify(agent, run, null, interaction);
  assert.equal(fetchImpl.mock.callCount(), 0);

  webhook = webhook.replace('http:', 'https:');
  await notify(agent, run, null, interaction);
  assert.equal(fetchImpl.mock.callCount(), 1);
  const [url, request] = fetchImpl.mock.calls[0].arguments;
  assert.equal(url.href, webhook);
  assert.match(JSON.parse(request.body).markdown.content, /Agy 工具权限审批/);
});
