import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { agyHooksDir, loadAddDirMcpServers } from '../src/adapters/agy-acp.mjs';
import { CronService } from '../src/cron.mjs';
import { HubDatabase } from '../src/db.mjs';
import { createHubServer } from '../src/server.mjs';
import { client } from './fixtures/mcp.mjs';

test('Agy static PreToolUse hook blocks native schedule and redirects to create_schedule', () => {
  const hooksJsonPath = join(agyHooksDir, '.agents', 'hooks.json');
  const scriptPath = join(agyHooksDir, '.agents', 'block-schedule.mjs');
  const config = JSON.parse(readFileSync(hooksJsonPath, 'utf8'));
  const preTool = config['orgdeck-block-native-schedule']?.PreToolUse?.[0];
  assert.equal(preTool?.matcher, 'schedule');
  assert.equal(preTool?.hooks?.[0]?.command, 'node block-schedule.mjs');

  const stdout = execFileSync(process.execPath, [scriptPath], { encoding: 'utf8' });
  const decision = JSON.parse(stdout);
  assert.equal(decision.decision, 'deny');
  assert.match(decision.reason, /create_schedule/);
});

test('loadAddDirMcpServers loads per-agent stdio MCP configs without overriding agent_hub', t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-adddir-mcp-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, '.agents'), { recursive: true });
  writeFileSync(join(dir, '.agents', 'mcp_config.json'), JSON.stringify({
    mcpServers: {
      agent_hub: { command: 'fake', args: [] },
      disabled_one: { command: 'node', args: ['x.js'], disabled: true },
      todoist: { command: 'node', args: ['main.js'], env: { TODOIST_API_KEY: 'secret' } },
    },
  }));
  const servers = loadAddDirMcpServers({
    extra_config_json: JSON.stringify({ addDirs: [dir, join(dir, 'missing')] }),
  });
  assert.deepEqual(servers, [{
    name: 'todoist',
    command: 'node',
    args: ['main.js'],
    env: [{ name: 'TODOIST_API_KEY', value: 'secret' }],
  }]);
});

test('CronService triggers one-shot schedules once and disables them automatically', async t => {
  const db = new HubDatabase(':memory:');
  t.after(() => db.close());
  const agent = db.createAgent({ name: '总经理', role: 'gm', engine: 'agy', cwd: process.cwd() });
  const due = new Date('2026-12-01T00:02:00.000Z');
  const before = new Date('2026-12-01T00:01:00.000Z');
  const after = new Date('2026-12-01T00:02:05.000Z');

  const sendTask = t.mock.fn(() => ({ run: { id: 'once-run-1' } }));
  const cron = new CronService(db, { sendTask }, { now: () => before });
  const created = db.createSchedule({
    agent_id: agent.id, name: 'VIP 验收', cron_expr: '@once', one_shot: 1,
    prompt: '验收活动', next_run_at: due.toISOString(), enabled: 1, session_mode: 'ephemeral',
  });

  await cron.tick(before);
  assert.equal(sendTask.mock.calls.length, 0);
  assert.equal(db.getSchedule(created.id).enabled, 1);

  await cron.tick(after);
  assert.equal(sendTask.mock.calls.length, 1);
  assert.deepEqual(sendTask.mock.calls[0].arguments, [agent.id, '验收活动', {
    source: 'cron', queue: true,
    idempotencyKey: 'once:' + created.id + ':' + Math.floor(due.getTime() / 1000),
    sessionMode: 'ephemeral',
  }]);
  const done = db.getSchedule(created.id);
  assert.equal(done.enabled, 0);
  assert.equal(done.next_run_at, null);
  assert.equal(done.last_run_id, 'once-run-1');

  await cron.tick(new Date(after.getTime() + 60_000));
  assert.equal(sendTask.mock.calls.length, 1);
});

test('HTTP and MCP schedule APIs support run_at and delay_seconds one-shot schedules', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'hub-oneshot-'));
  const hub = createHubServer({ dataDir: cwd, defaultCwd: cwd, enableCron: false });
  t.after(async () => {
    try { await hub.close(); } finally { rmSync(cwd, { recursive: true, force: true }); }
  });
  hub.server.listen(0, '127.0.0.1');
  await once(hub.server, 'listening');
  const url = 'http://127.0.0.1:' + hub.server.address().port;
  const api = async (expectedStatus, path, method, body) => {
    const res = await fetch(url + path, {
      method, headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await res.json();
    assert.equal(res.status, expectedStatus, JSON.stringify(data));
    return data;
  };

  const gm = await api(201, '/api/agents', 'POST', { name: 'GM', role: 'gm', engine: 'agy', cwd });
  const futureIso = new Date(Date.now() + 30 * 60 * 1000).toISOString();
  const s1 = await api(201, '/api/schedules', 'POST', {
    agent_id: gm.id, name: '定时验收', run_at: futureIso, prompt: '执行一次验收',
  });
  assert.equal(s1.one_shot, 1);
  assert.equal(s1.cron_expr, '@once');
  assert.equal(s1.next_run_at, futureIso);

  const s2 = await api(201, '/api/schedules', 'POST', {
    agent_id: gm.id, name: '10分钟提醒', delay_seconds: 600, prompt: '提醒我',
  });
  assert.equal(s2.one_shot, 1);
  assert.equal(s2.cron_expr, '@once');
  assert.ok(Date.parse(s2.next_run_at) > Date.now() + 550 * 1000);

  // Reject past run_at, conflicting fields, and non-boolean allowNativeSchedule
  await api(400, '/api/schedules', 'POST', {
    agent_id: gm.id, name: '过去时间', run_at: '2020-01-01T00:00:00.000Z', prompt: 'x',
  });
  await api(400, '/api/schedules', 'POST', {
    agent_id: gm.id, name: '冲突参数', run_at: futureIso, delay_seconds: 60, prompt: 'x',
  });
  await api(400, '/api/schedules', 'POST', {
    agent_id: gm.id, name: 'cron与run_at冲突', cron_expr: '0 9 * * *', run_at: futureIso, prompt: 'x',
  });
  await api(400, '/api/schedules', 'POST', {
    agent_id: gm.id, name: 'cron与delay冲突', cron_expr: '0 9 * * *', delay_seconds: 60, prompt: 'x',
  });
  await api(400, '/api/agents/' + gm.id, 'PATCH', {
    extra_config_json: { allowNativeSchedule: 'true' },
  });
  await api(400, '/api/agents/' + gm.id, 'PATCH', {
    extra_config_json: { allowNativeSchedule: 1 },
  });
  const gmAllowed = await api(200, '/api/agents/' + gm.id, 'PATCH', {
    extra_config_json: { allowNativeSchedule: true },
  });
  assert.deepEqual(JSON.parse(gmAllowed.extra_config_json), { allowNativeSchedule: true });

  // Disabling then re-enabling a one-shot without a new future time is rejected
  await api(200, '/api/schedules/' + s1.id, 'PATCH', { enabled: false });
  await api(400, '/api/schedules/' + s1.id, 'PATCH', { enabled: true });
  const renewed = await api(200, '/api/schedules/' + s1.id, 'PATCH', { enabled: true, delay_seconds: 120 });
  assert.equal(renewed.enabled, 1);
  assert.ok(Date.parse(renewed.next_run_at) > Date.now() + 100 * 1000);

  // MCP tool schema exposes run_at and delay_seconds and can create a one-shot schedule
  const gmRun = hub.db.createRun({ agent_id: gm.id, prompt: 'test', status: 'running' });
  hub.scheduler.activeRuns.set(gm.id, { run: gmRun, stopping: false });
  const ctx = hub.scheduler.getHubContext(gm, gmRun);
  const mcp = client(t, { url: ctx.url, token: ctx.token, callerId: gm.id, runId: gmRun.id });
  const init = await mcp.request('initialize', { protocolVersion: '2025-11-25' });
  assert.match(init.instructions, /create_schedule/);
  const listed = await mcp.request('tools/list');
  const createTool = listed.tools.find(item => item.name === 'create_schedule');
  assert.ok(createTool.inputSchema.properties.run_at);
  assert.ok(createTool.inputSchema.properties.delay_seconds);
  const createdViaMcp = await mcp.tool('create_schedule', {
    agentId: gm.id, name: 'MCP 一次性', delay_seconds: 300, prompt: '检查结果',
  });
  assert.equal(createdViaMcp.isError, false, JSON.stringify(createdViaMcp.value));
  assert.equal(createdViaMcp.value.one_shot, 1);
  assert.equal(createdViaMcp.value.cron_expr, '@once');
});
