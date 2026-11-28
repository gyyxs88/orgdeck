import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CronService } from '../src/cron.mjs';
import { HubDatabase } from '../src/db.mjs';
import { createWecomNotifier } from '../src/notifier.mjs';
import { client } from './fixtures/mcp.mjs';

const createAgent = db => db.createAgent({ name: '主管', role: 'manager', engine: 'agy', cwd: process.cwd() });

test('old databases gain session fields without losing agents, runs, schedules or events', t => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-hub-phase12-'));
  const filename = join(directory, 'hub.sqlite');
  let db;
  t.after(() => {
    db?.close();
    rmSync(directory, { recursive: true, force: true });
  });

  const previous = new HubDatabase(filename);
  let agent;
  let run;
  let schedule;
  let event;
  try {
    agent = previous.updateAgent(createAgent(previous).id, { session_id: 'previous-session' });
    run = previous.createRun({ agent_id: agent.id, prompt: '原任务', status: 'completed' });
    schedule = previous.createSchedule({
      agent_id: agent.id, name: '原定时任务', cron_expr: '@daily', prompt: '检查进度', last_run_id: run.id,
    });
    event = previous.appendEvent(run, 1, 'final', { text: '原结果' });
    previous.sqlite.exec(`
      ALTER TABLE agents DROP COLUMN session_turns;
      ALTER TABLE agents DROP COLUMN session_input_tokens;
      ALTER TABLE agents DROP COLUMN handoff_summary;
      ALTER TABLE agents DROP COLUMN handoff_updated_at;
      ALTER TABLE agents DROP COLUMN handoff_pending;
      ALTER TABLE runs DROP COLUMN session_mode;
      ALTER TABLE schedules DROP COLUMN session_mode;
    `);
  } finally {
    previous.close();
  }

  db = new HubDatabase(filename);
  assert.deepEqual({ ...db.getAgent(agent.id) }, {
    ...agent, session_turns: 0, session_input_tokens: 0,
    handoff_summary: null, handoff_updated_at: null, handoff_pending: 0,
  });
  assert.deepEqual({ ...db.getRun(run.id) }, { ...run, session_mode: 'continue' });
  assert.deepEqual({ ...db.getSchedule(schedule.id) }, { ...schedule, session_mode: 'ephemeral' });
  assert.deepEqual({ ...db.listEvents(run.id)[0] }, event);
  assert.deepEqual(db.latestMainRun(agent.id), db.getRun(run.id));

  const handoff = {
    session_turns: 3, session_input_tokens: 900,
    handoff_summary: '下一轮继续验收', handoff_updated_at: '2026-01-01T00:00:00.000Z', handoff_pending: 1,
  };
  const updated = db.updateAgent(agent.id, handoff);
  for (const [field, value] of Object.entries(handoff)) assert.equal(updated[field], value, field);
  assert.equal(db.updateSchedule(schedule.id, { session_mode: 'fresh' }).session_mode, 'fresh');
});

test('latestMainRun finds the latest main run for the requested agent with rowid as tie-breaker', t => {
  const db = new HubDatabase(':memory:');
  t.after(() => db.close());
  const { id: agent_id } = createAgent(db);
  const { id: otherAgentId } = createAgent(db);
  const setCreatedAt = db.sqlite.prepare('UPDATE runs SET created_at = ? WHERE id = ?');
  const addRun = (day, fields = {}) => {
    const run = db.createRun({ agent_id, prompt: '测试任务', ...fields });
    setCreatedAt.run('2026-01-0' + day + 'T00:00:00.000Z', run.id);
    return run;
  };

  addRun(2);
  const latest = addRun(2, { session_mode: 'fresh' });
  addRun(1);
  addRun(3, { session_mode: 'ephemeral' });
  addRun(4, { source: 'approval', session_mode: 'continue' });
  addRun(5, { source: 'handoff', session_mode: 'continue' });
  const other = addRun(6, { agent_id: otherAgentId });
  assert.equal(db.latestMainRun(agent_id).id, latest.id);
  assert.equal(db.getRun(latest.id).session_mode, 'fresh');
  assert.equal(db.latestMainRun(otherAgentId).id, other.id);
  assert.equal(db.latestMainRun('missing'), undefined);

  assert.equal(db.updateRun(latest.id, { session_mode: 'handoff' }).session_mode, 'handoff');
  const activity = db.listActivity({ limit: 10, agentId: agent_id, status: null });
  assert.equal(activity.find(run => run.id === latest.id).session_mode, 'handoff');
});

test('Cron tick and triggerNow pass default and explicit session modes to sendTask', async t => {
  const db = new HubDatabase(':memory:');
  t.after(() => db.close());
  const { id: agentId } = createAgent(db);
  const reference = new Date('2026-01-01T00:01:00.000Z');
  const sendTask = t.mock.fn(() => ({ run: { id: 'cron-run' } }));
  const cron = new CronService(db, { sendTask }, { now: () => reference });
  const schedules = [undefined, 'fresh', 'continue'].map(session_mode => db.createSchedule({
    agent_id: agentId, name: session_mode ?? 'default', cron_expr: '* * * * *',
    prompt: session_mode ?? 'default', next_run_at: reference.toISOString(), session_mode,
  }));
  const modes = ['ephemeral', 'fresh', 'continue'];
  assert.deepEqual(schedules.map(schedule => schedule.session_mode), modes);

  await cron.tick();
  assert.deepEqual(
    sendTask.mock.calls.map(call => call.arguments),
    schedules.map((schedule, index) => [agentId, schedule.prompt, {
      source: 'cron', queue: true,
      idempotencyKey: 'cron:' + schedule.id + ':' + Math.floor(reference.getTime() / 60_000),
      sessionMode: modes[index],
    }]),
  );

  sendTask.mock.resetCalls();
  for (const schedule of schedules) cron.triggerNow(schedule.id);
  assert.deepEqual(
    sendTask.mock.calls.map(call => call.arguments),
    schedules.map((schedule, index) => [agentId, schedule.prompt, {
      source: 'cron', queue: true, sessionMode: modes[index],
    }]),
  );
});

test('WeCom suppresses handoff terminal messages and preserves task, warning and human interaction notifications', async () => {
  const messages = [];
  const notify = createWecomNotifier({
    webhook: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=test',
    fetchImpl: async (_url, { body }) => {
      messages.push(JSON.parse(body).markdown.content);
      return Response.json({ errcode: 0 });
    },
  });
  const agent = { name: '主管', engine: 'agy' };
  const handoff = { source: 'handoff', status: 'completed', final_text: '交接结果' };
  await notify(agent, handoff);
  await notify(agent, { ...handoff, status: 'failed' });
  assert.deepEqual(messages, []);

  await notify(agent, { source: 'user', status: 'completed', final_text: '正常任务结果' });
  await notify(agent, handoff, '超过链深');
  await notify(agent, handoff, undefined, { assignee_type: 'human', kind: 'user_input' });
  assert.equal(messages.length, 3);
  assert.match(messages[0], /已完成[\s\S]+正常任务结果/);
  assert.match(messages[1], /链深熔断[\s\S]+超过链深/);
  assert.match(messages[2], /待用户答复[\s\S]+角色提问/);
});

test('MCP exposes session modes, handoff fields and instructions', async t => {
  const mcp = client(t, {});
  const { instructions } = await mcp.request('initialize', { protocolVersion: '2025-11-25' });
  assert.match(instructions, /session_input_tokens.*session_turns.*"fresh".*"handoff".*"ephemeral"/);
  assert.match(instructions, /独立临时会话.*runId\/agentId.*read_run.*read_agent/);

  const { tools } = await mcp.request('tools/list');
  const definitions = new Map(tools.map(tool => [tool.name, tool]));
  assert.deepEqual(definitions.get('handoff_agent').inputSchema, {
    type: 'object', properties: { agentId: { type: 'string' } }, required: ['agentId'], additionalProperties: false,
  });
  assert.deepEqual(definitions.get('send_task').inputSchema.properties.sessionMode.enum,
    ['continue', 'fresh', 'handoff', 'ephemeral']);
  for (const name of ['create_schedule', 'update_schedule']) {
    assert.deepEqual(definitions.get(name).inputSchema.properties.session_mode.enum, ['ephemeral', 'fresh', 'continue']);
  }
  assert.deepEqual(definitions.get('update_agent').inputSchema.properties.handoff_summary, {
    type: ['string', 'null'], maxLength: 16000, description: '上一班次工作交接单摘要。',
  });
});
