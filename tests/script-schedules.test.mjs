import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CronService, formatCheckPrompt, runCheckCommand } from '../src/cron.mjs';
import { HubDatabase } from '../src/db.mjs';
import { createHubServer } from '../src/server.mjs';
import { client } from './fixtures/mcp.mjs';

test('CronService script sentinel skips silent runs, notifies on output, supports pure scripts, and captures failures', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'orgdeck-script-cron-'));
  const db = new HubDatabase(join(dir, 'hub.sqlite'));
  t.after(() => {
    try { db.close(); } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  const gm = db.createAgent({ name: '总经理', role: 'gm', engine: 'codex', cwd: dir });
  const dispatched = [];
  const sendTask = (agentId, prompt, options) => {
    const id = 'run-' + (dispatched.length + 1);
    dispatched.push({ id, agentId, prompt, options });
    return { run: { id, status: 'queued' } };
  };

  let clock = new Date('2026-12-02T10:00:00.000Z');
  const cron = new CronService(db, { sendTask }, { now: () => clock });

  // Write a tiny real Node check script controlled by an env/flag file
  const flagFile = join(dir, 'state.txt');
  const scriptFile = join(dir, 'check.mjs');
  writeFileSync(scriptFile, `
    import { readFileSync } from 'node:fs';
    const mode = readFileSync(${JSON.stringify(flagFile)}, 'utf8').trim();
    if (mode === 'new') console.log('新增任务：核对 Todoist 卡片 #99');
    else if (mode === 'fail') { console.error('API 503'); process.exit(2); }
  `);
  const cmd = `"${process.execPath}" "${scriptFile}"`;

  // 1. Silent output -> skipped, 0 tasks dispatched
  writeFileSync(flagFile, 'empty');
  const sentinel = db.createSchedule({
    agent_id: gm.id, name: 'Todoist 哨兵', cron_expr: '*/5 * * * *',
    prompt: '检测到 Todoist 新增任务，请安排跟进。',
    session_mode: 'continue', check_command: cmd, check_timeout_sec: 30, notify_on_output: 1,
    enabled: 1, next_run_at: '2026-12-02T09:59:00.000Z',
  });
  await cron.tick(clock);
  assert.equal(dispatched.length, 0);
  const afterSkip = db.getSchedule(sentinel.id);
  assert.equal(afterSkip.last_check_status, 'skipped');
  assert.equal(afterSkip.last_error, null);
  assert.equal(afterSkip.last_run_id, null);

  // 2. Non-empty output -> notifies target agent with stdout attached
  writeFileSync(flagFile, 'new');
  clock = new Date('2026-12-02T10:06:00.000Z');
  await cron.tick(clock);
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].agentId, gm.id);
  assert.equal(dispatched[0].options.sessionMode, 'continue');
  assert.match(dispatched[0].prompt, /检测到 Todoist 新增任务/);
  assert.match(dispatched[0].prompt, /核对 Todoist 卡片 #99/);
  const afterNotify = db.getSchedule(sentinel.id);
  assert.equal(afterNotify.last_check_status, 'notified');
  assert.equal(afterNotify.last_run_id, 'run-1');

  // 3. Non-zero exit -> records error without waking agent on transient 1st/2nd failure,
  //    then alerts once on 3rd consecutive failure and resets after recovery
  writeFileSync(flagFile, 'fail');
  clock = new Date('2026-12-02T10:11:00.000Z');
  await cron.tick(clock);
  assert.equal(dispatched.length, 1);
  const afterError = db.getSchedule(sentinel.id);
  assert.equal(afterError.last_check_status, 'error');
  assert.match(afterError.last_error, /退出码 2.*API 503/);

  // 2nd consecutive failure -> still silent
  clock = new Date('2026-12-02T10:16:00.000Z');
  await cron.tick(clock);
  assert.equal(dispatched.length, 1);

  // 3rd consecutive failure -> wakes target agent once with error alert
  clock = new Date('2026-12-02T10:21:00.000Z');
  await cron.tick(clock);
  assert.equal(dispatched.length, 2);
  assert.equal(dispatched[1].agentId, gm.id);
  assert.match(dispatched[1].prompt, /定时巡检脚本连续失败告警/);
  assert.match(dispatched[1].prompt, /连续失败 3 次/);

  // 4th consecutive failure -> no duplicate spam
  clock = new Date('2026-12-02T10:26:00.000Z');
  await cron.tick(clock);
  assert.equal(dispatched.length, 2);

  // Recovery resets counter; next 3 failures will alert again
  writeFileSync(flagFile, '');
  clock = new Date('2026-12-02T10:31:00.000Z');
  await cron.tick(clock);
  assert.equal(dispatched.length, 2);
  assert.equal(db.getSchedule(sentinel.id).last_check_status, 'skipped');

  // 4. Pure script mode (notify_on_output = 0) -> runs script without waking agent even with stdout
  writeFileSync(flagFile, 'new');
  const pure = db.createSchedule({
    agent_id: gm.id, name: '纯脚本同步', cron_expr: '*/10 * * * *',
    prompt: '', session_mode: 'ephemeral', check_command: cmd, check_timeout_sec: 30, notify_on_output: 0,
    enabled: 1, next_run_at: '2026-12-02T10:10:00.000Z',
  });
  const pureRes = await cron.triggerNow(pure.id);
  assert.equal(pureRes.checkStatus, 'ok');
  assert.equal(pureRes.run, null);
  assert.equal(dispatched.length, 2);
  assert.equal(db.getSchedule(pure.id).last_check_status, 'ok');

  // 5. Custom {{output}} template replacement
  assert.equal(
    formatCheckPrompt({ name: '监控', prompt: '发现以下变化：\n{{output}}\n请立刻处理。' }, 'A\nB'),
    '发现以下变化：\nA\nB\n请立刻处理。',
  );

  // 6. Timeout kills hung check script cleanly
  await assert.rejects(
    runCheckCommand(`"${process.execPath}" -e "setInterval(() => {}, 10000)"`, { cwd: dir, timeoutMs: 250 }),
    /巡检脚本执行超时/,
  );
});

test('REST API and MCP support creating, validating, and manually running script schedules', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'orgdeck-script-cron-'));
  const fakeAdapter = {
    start: () => { throw new Error('should not launch CLI'); },
    createParser: () => () => [],
  };
  const hub = createHubServer({
    dataDir: join(dir, 'data'),
    defaultCwd: dir,
    enableCron: false,
    getAdapter: () => fakeAdapter,
  });
  t.after(async () => {
    try { await hub.close(); } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  hub.server.listen(0, '127.0.0.1');
  await once(hub.server, 'listening');
  const url = 'http://127.0.0.1:' + hub.server.address().port;

  const api = async (expected, path, method = 'GET', body) => {
    const res = await fetch(url + path, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    assert.equal(res.status, expected, `${method} ${path} -> ${res.status}: ${text}`);
    return text ? JSON.parse(text) : null;
  };

  const gm = await api(201, '/api/agents', 'POST', { name: '总经理', role: 'gm', engine: 'codex', cwd: dir });
  const remote = await api(201, '/api/agents', 'POST', {
    name: '远端工', role: 'worker', engine: 'opencode-ssh', cwd: '/srv/remote',
    extra_config_json: { sshHost: 'lan-dev-212' },
  });

  // Reject missing check_cwd for remote agent or non-existent local check_cwd
  await api(400, '/api/schedules', 'POST', {
    agent_id: remote.id, name: '远端无目录', cron_expr: '*/15 * * * *',
    prompt: 'check', check_command: 'echo hi',
  });
  await api(400, '/api/schedules', 'POST', {
    agent_id: gm.id, name: '目录不存在', cron_expr: '*/15 * * * *',
    prompt: 'check', check_command: 'echo hi', check_cwd: join(dir, 'nope'),
  });

  // Pure script allows empty prompt and triggerNow returns ok without spawning agent
  const pure = await api(201, '/api/schedules', 'POST', {
    agent_id: gm.id, name: '本机清理', cron_expr: '0 3 * * *',
    check_command: `"${process.execPath}" -e "console.log('cleaned')"`,
    notify_on_output: false,
  });
  assert.equal(pure.prompt, '');
  assert.equal(pure.notify_on_output, 0);
  const pureRun = await api(202, '/api/schedules/' + pure.id + '/run', 'POST');
  assert.equal(pureRun.checkStatus, 'ok');
  assert.equal(pureRun.run, null);

  // Sentinel silent run via REST returns skipped
  const sentinel = await api(201, '/api/schedules', 'POST', {
    agent_id: gm.id, name: '静默哨兵', cron_expr: '*/5 * * * *',
    prompt: '有新增请处理', check_command: `"${process.execPath}" -e ""`,
    notify_on_output: true,
  });
  const skipRun = await api(202, '/api/schedules/' + sentinel.id + '/run', 'POST');
  assert.equal(skipRun.checkStatus, 'skipped');
  assert.equal(skipRun.run, null);

  // MCP create_schedule & run_schedule support script sentinel fields
  const gmRun = hub.db.createRun({ agent_id: gm.id, prompt: 'test', status: 'running' });
  hub.scheduler.activeRuns.set(gm.id, { run: gmRun, stopping: false });
  const ctx = hub.scheduler.getHubContext(gm, gmRun);
  const mcp = client(t, { url: ctx.url, token: ctx.token, callerId: gm.id, runId: gmRun.id });
  const listed = await mcp.request('tools/list');
  const createTool = listed.tools.find(item => item.name === 'create_schedule');
  assert.ok(createTool.inputSchema.properties.check_command);
  assert.ok(createTool.inputSchema.properties.notify_on_output);

  const created = await mcp.tool('create_schedule', {
    agentId: gm.id,
    name: 'MCP Todoist 哨兵',
    cron_expr: '*/10 * * * *',
    check_command: `"${process.execPath}" -e ""`,
    check_timeout_sec: 20,
    notify_on_output: true,
    session_mode: 'continue',
    prompt: 'Todoist 有新任务，请及时处理。',
  });
  assert.equal(created.isError, false, JSON.stringify(created.value));
  assert.equal(created.value.check_timeout_sec, 20);
  const ran = await mcp.tool('run_schedule', { scheduleId: created.value.id });
  assert.equal(ran.isError, false, JSON.stringify(ran.value));
  assert.equal(ran.value.checkStatus, 'skipped');
  hub.scheduler.activeRuns.delete(gm.id);
});
