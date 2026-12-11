import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { HubDatabase } from '../src/db.mjs';

const cwd = process.cwd();
function database(t) {
  mkdirSync('data', { recursive: true });
  const directory = mkdtempSync(join(cwd, 'data/test-db-'));
  let db;
  t.after(() => {
    db?.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return () => {
    db?.close();
    return db = new HubDatabase(join(directory, 'hub.sqlite'));
  };
}

test('WAL, agent/run/event CRUD, archive and cascading delete', t => {
  const db = database(t)();
  assert.equal(db.sqlite.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  const manager = db.createAgent({ name: '项目经理', role: 'manager', engine: 'codex', cwd });
  const gm = db.createAgent({ name: '总经理', role: 'gm', engine: 'agy', cwd, pinned: 1 });
  assert.deepEqual(db.listAgents().map(a => a.id), [gm.id, manager.id]);
  assert.equal(manager.permission_mode, 'auto');
  db.updateAgent(manager.id, { archived: 1, model: 'model', session_id: 'session', engine: 'agy' });
  assert.equal(db.getAgent(manager.id).session_id, 'session');
  assert.equal(db.getAgent(manager.id).model, 'model');
  assert.equal(db.listAgents().length, 1);
  assert.equal(db.listAgents(true).length, 2);

  const run = db.createRun({ agent_id: gm.id, prompt: '你好', idempotency_key: 'once' });
  assert.equal(db.findRunByKey('once').id, run.id);
  assert.throws(() => db.createRun({ agent_id: gm.id, prompt: '重复', idempotency_key: 'once' }), /UNIQUE/);
  const event = db.appendEvent(run, 1, 'text', { text: '你好' });
  assert.equal(db.listEvents(run.id)[0].payload_json, '{"text":"你好"}');
  assert.equal(db.listEvents(run.id)[0].id, event.id);
  assert.equal(db.updateRun(run.id, { status: 'completed', final_text: '你好' }).final_text, '你好');
  assert.equal(db.listRuns(gm.id).length, 1);
  assert.equal(db.deleteAgent(gm.id), true);
  assert.equal(db.getRun(run.id), undefined);
  assert.deepEqual(db.listEvents(run.id), []);
});

test('recover interrupted work after reopening the database', t => {
  const reopen = database(t);
  let db = reopen();
  const agent = db.createAgent({ name: '经理', role: 'manager', cwd, engine: 'agy', status: 'stopping', session_id: 'previous' });
  const run = db.createRun({ agent_id: agent.id, prompt: 'active', status: 'running' });
  const queued = db.createRun({ agent_id: agent.id, prompt: 'queued' });
  const completed = db.createRun({ agent_id: agent.id, prompt: 'done', status: 'completed' });
  db.appendEvent(run, 1, 'text', { text: 'partial' });
  db = reopen();
  assert.equal(db.recoverInterrupted(), 2);
  assert.equal(db.recoverInterrupted(), 0);
  assert.equal(db.getAgent(agent.id).status, 'idle');
  assert.equal(db.getAgent(agent.id).session_id, 'previous');
  for (const { id } of [run, queued]) {
    const recovered = db.getRun(id);
    assert.equal(recovered.status, 'failed');
    assert.equal(recovered.error_message, 'interrupted_by_restart');
    assert.ok(recovered.finished_at);
    assert.equal(db.listEvents(id).at(-1).type, 'status');
  }
  assert.deepEqual(db.listEvents(run.id).map(event => event.seq), [1, 2, 3]);
  assert.equal(db.getRun(completed.id).status, 'completed');
});

test('old ledgers gain chain and attachment columns while preserving runs and events', t => {
  const reopen = database(t);
  let db = reopen();
  db.sqlite.exec(
    'ALTER TABLE runs DROP COLUMN parent_run_id; ALTER TABLE runs DROP COLUMN chain_depth; ALTER TABLE runs DROP COLUMN attachments_json',
  );
  const agent = db.createAgent({ name: '已有角色', role: 'gm', cwd, engine: 'agy' });
  db.sqlite.prepare(`
    INSERT INTO runs (id, agent_id, source, prompt, status, final_text, created_at)
    VALUES (?, ?, 'user', '旧消息', 'completed', '旧回复', ?)
  `).run('old-run', agent.id, new Date().toISOString());
  db.appendEvent(db.getRun('old-run'), 1, 'final', { text: '旧回复' });

  db = reopen();
  const old = db.getRun('old-run');
  assert.deepEqual([old.parent_run_id, old.chain_depth, old.attachments_json, old.final_text], [null, 0, null, '旧回复']);
  assert.equal(db.listEvents(old.id)[0].payload_json, '{"text":"旧回复"}');
  const attachments_json = JSON.stringify(['12345678-1234-1234-1234-123456789abc.png']);
  const next = db.createRun({
    agent_id: agent.id, source: 'user', prompt: '附图', parent_run_id: old.id, chain_depth: 1, attachments_json,
  });
  assert.deepEqual([next.parent_run_id, next.chain_depth], [old.id, 1]);
  db = reopen();
  assert.equal(db.getRun(next.id).parent_run_id, old.id);
  assert.equal(db.getRun(next.id).attachments_json, attachments_json);
});

test('listRuns and recentRuns sort by execution order so prepended handoff runs stay before the task they serve', t => {
  const db = database(t)();
  const agent = db.createAgent({ name: '运维主管', role: 'manager', cwd, engine: 'codex' });
  const taskRun = db.createRun({ agent_id: agent.id, source: 'gm', session_mode: 'handoff', prompt: '盘点备份', status: 'queued' });
  const handoffRun = db.createRun({ agent_id: agent.id, source: 'handoff', session_mode: 'continue', prompt: '生成交接单', status: 'running', priority: 15 });
  db.updateRun(handoffRun.id, { started_at: '2026-11-29T08:17:59.373Z' });

  // While handoff is running and task is still queued, handoff must appear first.
  assert.deepEqual(db.listRuns(agent.id).map(r => r.id), [handoffRun.id, taskRun.id]);
  assert.deepEqual(db.listRuns(agent.id, 10).map(r => r.id), [handoffRun.id, taskRun.id]);

  // After handoff completes and task starts later, order remains handoff -> task.
  db.updateRun(handoffRun.id, { status: 'completed', finished_at: '2026-11-29T08:18:23.215Z' });
  db.updateRun(taskRun.id, { status: 'completed', started_at: '2026-11-29T08:18:23.217Z', finished_at: '2026-11-29T08:34:20.342Z' });
  assert.deepEqual(db.listRuns(agent.id).map(r => r.id), [handoffRun.id, taskRun.id]);
  assert.deepEqual(db.listRuns(agent.id, 10).map(r => r.id), [handoffRun.id, taskRun.id]);
  assert.deepEqual(db.recentRuns(agent.id, 10).map(r => r.id), [taskRun.id, handoffRun.id]);
});

test('listRuns supports before cursor pagination without duplicates and reports has_trace accurately', t => {
  const db = database(t)();
  const agent = db.createAgent({ name: '总经理', role: 'gm', cwd, engine: 'agy' });
  const created = [];
  for (let i = 1; i <= 5; i++) {
    const run = db.createRun({ agent_id: agent.id, source: 'user', prompt: '轮次 ' + i, status: 'completed' });
    db.updateRun(run.id, { started_at: `2026-12-01T00:0${i}:00.000Z`, finished_at: `2026-12-01T00:0${i}:10.000Z` });
    if (i === 2) db.appendEvent(run, 1, 'tool_call', { name: 'read_file' });
    if (i === 4) db.appendEvent(run, 1, 'thought', { text: 'thinking' });
    if (i === 5) db.appendEvent(run, 1, 'final', { text: 'done' });
    created.push(run);
  }

  const page1 = db.listRuns(agent.id, 2);
  assert.deepEqual(page1.map(r => r.id), [created[3].id, created[4].id]);
  assert.deepEqual(page1.map(r => r.has_trace), [1, 0]);

  const page2 = db.listRuns(agent.id, 2, { before: page1[0].id });
  assert.deepEqual(page2.map(r => r.id), [created[1].id, created[2].id]);
  assert.deepEqual(page2.map(r => r.has_trace), [1, 0]);

  const page3 = db.listRuns(agent.id, 2, { before: page2[0].id });
  assert.deepEqual(page3.map(r => r.id), [created[0].id]);

  const page4 = db.listRuns(agent.id, 2, { before: page3[0].id });
  assert.deepEqual(page4, []);
  assert.deepEqual(db.listRuns(agent.id, 2, { before: 'nonexistent' }), []);
});

test('mergeQueuedCallback takes minimum chain_depth so deep branches do not infect shallow branches', t => {
  const db = database(t)();
  const mgr = db.createAgent({ name: '主管', role: 'manager', cwd, engine: 'codex' });
  const deepReport = JSON.stringify({ run_id: 'deep-1', summary: 'deep' }, null, 2);
  const queued = db.createRun({
    agent_id: mgr.id, source: 'callback', status: 'queued', chain_depth: 25,
    idempotency_key: 'callback:deep-1',
    prompt: '收到下属轮次的自动汇报，请验收或决定后续安排。\n' + deepReport,
  });
  const shallowReport = JSON.stringify({ run_id: 'shallow-1', summary: 'shallow' }, null, 2);
  const res1 = db.mergeQueuedCallback(mgr.id, { report: shallowReport, runId: 'shallow-1', chainDepth: 7 });
  assert.equal(res1.duplicate, false);
  assert.equal(res1.merged.id, queued.id);
  assert.equal(res1.merged.chain_depth, 7);

  const deepReport2 = JSON.stringify({ run_id: 'deep-2', summary: 'deep2' }, null, 2);
  const res2 = db.mergeQueuedCallback(mgr.id, { report: deepReport2, runId: 'deep-2', chainDepth: 28 });
  assert.equal(res2.merged.chain_depth, 7);
});
