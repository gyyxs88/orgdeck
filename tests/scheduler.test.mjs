import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createAdapterFactory } from '../src/adapters/index.mjs';
import { OpenCodeAdapter } from '../src/adapters/opencode.mjs';
import { spawnWithPrompt } from '../src/adapters/process-utils.mjs';
import { createHubServer } from '../src/server.mjs';

const cwd = process.cwd();
const mockScript = String.raw`
  const { readFileSync } = require('node:fs');
  const { spawn } = require('node:child_process');
  const [session, prompt] = [process.argv[1], readFileSync(0, 'utf8')];
  const emit = (type, payload) => console.log(JSON.stringify({ type, payload }));
  console.log('mock diagnostic');
  emit('session', { sessionId: session });
  emit('text', { text: '你好 ' });
  if (prompt === 'hang') {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'ignore' });
    emit('tool_call', { pid: child.pid });
    setInterval(() => {}, 10000);
  } else {
    setTimeout(() => {
      if (prompt === 'error') {
        emit('error', { message: 'provider limit', fatal: true });
        process.exitCode = 1;
      } else {
        emit('text', { text: prompt });
        emit('final', { text: '你好 ' + prompt });
      }
    }, prompt === 'first' ? 300 : 30);
  }
`;

function fixture(t, options = {}) {
  mkdirSync('data', { recursive: true });
  const dir = mkdtempSync(join(cwd, 'data/test-hub-'));
  const adapter = {
    start: (agent, input) => spawnWithPrompt(process.execPath, ['-e', mockScript, agent.session_id ?? 'mock-session'], { cwd, input }),
    createParser: () => value => value ? [value] : [],
  };
  const hub = createHubServer({
    dataDir: dir, defaultCwd: cwd, heartbeatMs: 30, gmSystemPrompt: null,
    getAdapter: createAdapterFactory({ agy: adapter, codex: adapter, ...options }),
  });
  t.after(async () => {
    await hub.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return hub;
}

async function until(check) {
  for (let i = 0; i < 200; i++) {
    const value = check();
    if (value) return value;
    await delay(20);
  }
  assert.fail('Timed out waiting for the expected event');
}

test('completes a real mock subprocess with ordered events, raw log and session', async t => {
  const { db, scheduler } = fixture(t);
  const agent = db.listAgents()[0];
  const events = [];
  const detach = scheduler.subscribe(event => events.push(event));
  const finished = new Promise(resolve => scheduler.onRunFinished(resolve));
  const sent = scheduler.sendTask(agent.id, '世界', { idempotencyKey: 'once' }).run;
  assert.equal(sent.status, 'running');
  assert.equal(scheduler.getActiveState()[0].runId, sent.id);
  assert.equal(scheduler.sendTask(agent.id, '世界', { idempotencyKey: 'once' }).duplicate, true);
  const run = await finished;
  detach();
  assert.equal(run.status, 'completed');
  assert.equal(run.final_text, '你好 世界');
  assert.equal(run.exit_code, 0);
  assert.equal(db.getAgent(agent.id).session_id, 'mock-session');
  assert.equal(db.getAgent(agent.id).status, 'idle');
  assert.deepEqual(scheduler.getActiveState(), []);
  assert.deepEqual(events.map(event => event.type), ['status', 'session', 'text', 'text', 'final', 'status']);
  assert.deepEqual(events.map(event => event.id), db.listEvents(run.id).map(event => event.id));
  assert.match(readFileSync(run.log_path, 'utf8'), /^mock diagnostic\n/m);
  assert.equal(readFileSync(run.log_path, 'utf8').split('\n').slice(1, -1).length, 4);
});

test('refuses busy work, consumes the queue in order, handles CLI failure and accepts the next turn', async t => {
  const { db, scheduler } = fixture(t);
  const agent = db.listAgents()[0];
  const completed = [];
  scheduler.onRunFinished(run => completed.push(run));
  scheduler.sendTask(agent.id, 'first');
  assert.throws(() => scheduler.sendTask(agent.id, 'reject'), { status: 409, code: 'BUSY' });
  const waiting = scheduler.sendTask(agent.id, 'error', { queue: true }).run;
  assert.equal(waiting.status, 'queued');
  scheduler.sendTask(agent.id, 'third', { queue: true });
  await until(() => completed.length === 3);
  assert.deepEqual(completed.map(r => [r.prompt, r.status]), [['first', 'completed'], ['error', 'failed'], ['third', 'completed']]);
  assert.equal(completed[1].error_message, 'provider limit');
  assert.equal(db.getAgent(agent.id).status, 'idle');
  assert.deepEqual(db.listEvents(waiting.id).slice(0, 2).map(e => JSON.parse(e.payload_json).status), ['queued', 'running']);
});

test('launch errors release the agent lock', async t => {
  const { db, scheduler } = fixture(t, {
    agy: { createParser: () => () => [], start: () => spawnWithPrompt(join(cwd, 'missing-cli.exe'), [], { cwd, input: '' }) },
  });
  const agent = db.listAgents()[0];
  const finished = new Promise(resolve => scheduler.onRunFinished(resolve));
  scheduler.sendTask(agent.id, 'test');
  const run = await finished;
  assert.equal(run.status, 'failed');
  assert.match(run.error_message, /ENOENT/);
  assert.equal(db.getAgent(agent.id).status, 'error');
  assert.deepEqual(scheduler.getActiveState(), []);
});

function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

test('force-stops the subprocess tree and proceeds to queued work', async t => {
  const { db, scheduler } = fixture(t);
  const agent = db.listAgents()[0];
  const finished = [];
  scheduler.onRunFinished(run => finished.push(run));
  const run = scheduler.sendTask(agent.id, 'hang').run;
  const root = await until(() => scheduler.getActiveState()[0]?.pid);
  const descendant = await until(() => {
    const event = db.listEvents(run.id).find(event => event.type === 'tool_call');
    return event && JSON.parse(event.payload_json).pid;
  });
  assert.ok(isAlive(root));
  assert.ok(isAlive(descendant));
  scheduler.sendTask(agent.id, 'after stop', { queue: true });
  await scheduler.stopAgent(agent.id);
  await until(() => finished.length === 2);
  assert.deepEqual(finished.map(turn => turn.status), ['stopped', 'completed']);
  assert.equal(db.getAgent(agent.id).status, 'idle');
  assert.equal(isAlive(root), false);
  if (process.platform === 'win32') await until(() => !isAlive(descendant));
});

test('HTTP and filtered SSE cover creation, sending, replay, stop and settings', { timeout: 12000 }, async t => {
  const { server } = fixture(t);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const api = async (path, method = 'GET', body) => {
    const res = await fetch(base + '/api' + path, {
      method, ...(body === undefined ? {} : {
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      }),
    });
    return [res.status, res.status === 204 ? null : await res.json()];
  };
  assert.equal((await api('/health'))[1].ok, true);
  const crossSite = await fetch(base + '/api/agents', { method: 'POST', headers: { Origin: 'http://other.example' } });
  assert.equal(crossSite.status, 403);
  for (const path of ['/', '/style.css', '/app.js']) assert.equal((await fetch(base + path)).status, 200);
  const [gm] = (await api('/agents'))[1];
  assert.deepEqual([gm.name, gm.role, gm.engine, gm.cwd, gm.pinned], ['总经理', 'gm', 'agy', cwd, 1]);
  const config = { cwd, engine: 'codex', role: 'manager', name: '研发' };
  assert.equal((await api('/agents', 'POST', { ...config, cwd: join(cwd, 'does-not-exist') }))[0], 400);
  const [created, agent] = await api('/agents', 'POST', config);
  assert.equal(created, 201);
  assert.equal(agent.auto_report_to, gm.id);

  const feed = await fetch(base + '/api/events?agentId=' + agent.id);
  assert.match(feed.headers.get('content-type'), /text\/event-stream/);
  const receiver = feed.body.getReader();
  t.after(() => receiver.cancel());
  let raw = '';
  const decoder = new TextDecoder();
  async function readUntil(predicate) {
    while (!predicate(raw)) {
      const { value, done } = await receiver.read();
      assert.equal(done, false);
      raw += decoder.decode(value, { stream: true });
    }
  }
  await readUntil(raw => raw.includes(': heartbeat'));

  const path = '/agents/' + agent.id;
  const [accepted, run] = await api(path + '/send', 'POST', { prompt: 'hang', idempotencyKey: 'http-once' });
  assert.equal(accepted, 202);
  const [duplicate, previous] = await api(path + '/send', 'POST', { prompt: 'hang', idempotencyKey: 'http-once' });
  assert.equal(duplicate, 200);
  assert.equal(previous.id, run.id);
  assert.equal((await api(path + '/send', 'POST', { prompt: 'new', idempotencyKey: 'http-once' }))[1].error, 'IDEMPOTENCY_CONFLICT');
  assert.equal((await api(path + '/send', 'POST', { prompt: 'new' }))[1].error, 'BUSY');
  assert.equal((await api(path, 'DELETE'))[0], 409);
  assert.equal((await api(path, 'PATCH', { resetSession: true }))[0], 409);
  assert.equal((await api('/agents/' + gm.id + '/send', 'POST', { prompt: 'other agent' }))[0], 202);
  const [queued, second] = await api(path + '/send', 'POST', { prompt: 'continue', queue: true });
  assert.equal(queued, 202);
  assert.equal(second.status, 'queued');
  await readUntil(raw => raw.includes('"type":"tool_call"'));
  assert.equal((await api(path + '/stop', 'POST'))[0], 202);
  await readUntil(raw => raw.includes('"status":"completed"'));
  const replay = (await api('/runs/' + second.id + '/events'))[1];
  const streamed = raw.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
  assert.ok(streamed.every(event => event.agent_id === agent.id));
  assert.deepEqual(streamed.filter(event => event.run_id === second.id).map(e => e.id), replay.map(e => e.id));
  assert.deepEqual((await api(path + '/runs'))[1].map(r => r.status), ['stopped', 'completed']);
  assert.ok(replay.some(event => event.type === 'final' && event.payload.text === '你好 continue'));
  const [updated, saved] = await api(path, 'PATCH', { name: '更新', service_tier: 'fast', pinned: true, archived: true, resetSession: true });
  assert.equal(updated, 200);
  assert.deepEqual([saved.name, saved.service_tier, saved.pinned, saved.archived, saved.session_id], ['更新', 'fast', 1, 1, null]);
  assert.equal((await api('/agents'))[1].length, 1);
  assert.equal((await api('/agents?includeArchived=1'))[1].length, 2);
  assert.equal((await api(path, 'DELETE'))[0], 204);
  assert.equal((await api('/runs/' + second.id + '/events'))[0], 404);
});

test('mid-turn usage events update run and agent token totals live without persisting to events table', async t => {
  let emitLive;
  let resolveTurn;
  const liveAdapter = {
    interactive: true,
    runTurn(_agent, _prompt, { onEvent }) {
      emitLive = onEvent;
      return {
        done: new Promise(resolve => { resolveTurn = resolve; }),
        interrupt: () => resolveTurn({ exitCode: 0, interrupted: true }),
      };
    },
    close: async () => {},
  };
  const { db, scheduler } = fixture(t, { agy: liveAdapter });
  const agent = db.listAgents()[0];
  const published = [];
  const off = scheduler.subscribe(event => published.push(event));
  t.after(off);

  const { run } = scheduler.sendTask(agent.id, '长任务');
  await new Promise(r => setImmediate(r));
  emitLive({ type: 'session', payload: { sessionId: 'live-sess' } });
  emitLive({
    type: 'usage',
    payload: { usage: { input_tokens: 1200, output_tokens: 300, total_tokens: 1500, context_tokens: 900, context_window: 200000 } },
  });

  const liveRun = db.getRun(run.id);
  assert.deepEqual([liveRun.status, liveRun.input_tokens, liveRun.output_tokens, liveRun.total_tokens], ['running', 1200, 300, 1500]);
  const liveAgent = db.listAgents().find(a => a.id === agent.id);
  assert.deepEqual([liveAgent.total_tokens, liveAgent.session_input_tokens, liveAgent.session_context_window], [1500, 900, 200000]);
  const usageEvent = published.find(e => e.type === 'usage');
  assert.deepEqual(usageEvent.payload, {
    input_tokens: 1200, output_tokens: 300, total_tokens: 1500,
    session_input_tokens: 900, session_context_window: 200000,
    agent_input_tokens: 1200, agent_output_tokens: 300, agent_total_tokens: 1500,
  });
  assert.equal(db.listEvents(run.id).some(e => e.type === 'usage'), false);

  const finished = new Promise(resolve => scheduler.onRunFinished(resolve));
  resolveTurn({ exitCode: 0, final: { text: '完成', usage: { input_tokens: 1800, output_tokens: 500, total_tokens: 2300, context_tokens: 1100, context_window: 200000 } } });
  await finished;
  assert.equal(db.getRun(run.id).total_tokens, 2300);
  assert.equal(db.listAgents().find(a => a.id === agent.id).total_tokens, 2300);
});

test('OpenCode background_wait settles as completed after timeout when idle, but cancels timer when new progress arrives', async t => {
  const openCode = new OpenCodeAdapter();
  const script = String.raw`
    const mode = require('node:fs').readFileSync(0, 'utf8').trim();
    const emit = obj => console.log(JSON.stringify(obj));
    emit({ type: 'text', sessionID: 'ses_bg', part: { id: 'p1', text: '第一段交付报告' } });
    emit({ type: 'step_finish', sessionID: 'ses_bg', part: { reason: 'stop', tokens: { input: 100, output: 50, total: 150 } } });
    emit({ type: 'background_wait', sessionID: 'ses_bg', jobs: [{ id: 'sh_1', kind: 'shell', title: 'python run_candidate.py' }] });
    if (mode === 'daemon') {
      setInterval(() => {}, 10000);
    } else {
      setTimeout(() => {
        emit({ type: 'text', sessionID: 'ses_bg', part: { id: 'p2', text: '后台测试已完成并汇总' } });
        emit({ type: 'step_finish', sessionID: 'ses_bg', part: { reason: 'stop', tokens: { input: 20, output: 30, total: 50 } } });
        process.exit(0);
      }, 120);
    }
  `;
  const mockOpenCodeAdapter = {
    start: (_agent, prompt) => spawnWithPrompt(process.execPath, ['-e', script], { input: prompt }),
    createParser: () => openCode.createParser(),
  };

  const { db, scheduler } = fixture(t, { opencode: mockOpenCodeAdapter });
  scheduler.backgroundWaitTimeoutMs = 300;
  const worker = db.createAgent({ name: '远端员工', role: 'worker', engine: 'opencode', cwd });

  // Case 1: daemon stays alive forever -> settles cleanly as completed after backgroundWaitTimeoutMs
  const done1 = new Promise(resolve => {
    const off = scheduler.onRunFinished(run => { off(); resolve(run); });
  });
  const { run: run1 } = scheduler.sendTask(worker.id, 'daemon');
  const finished1 = await done1;
  assert.equal(finished1.id, run1.id);
  assert.equal(finished1.status, 'completed');
  assert.equal(finished1.final_text, '第一段交付报告');
  assert.equal(db.getAgent(worker.id).status, 'idle');
  assert.ok(db.listEvents(run1.id).some(e => e.type === 'thought' && e.payload_json.includes('python run_candidate.py')));

  // Case 2: real background job finishes before timeout -> cancels timer and captures later text
  const done2 = new Promise(resolve => {
    const off = scheduler.onRunFinished(run => { off(); resolve(run); });
  });
  const { run: run2 } = scheduler.sendTask(worker.id, 'normal-job');
  const finished2 = await done2;
  assert.equal(finished2.id, run2.id);
  assert.equal(finished2.status, 'completed');
  assert.match(finished2.final_text, /后台测试已完成并汇总/);
});

test('non-interactive run fails with diagnostic after noOutputTimeoutMs and resets timer on output', async t => {
  const openCode = new OpenCodeAdapter();
  const script = `
    const fs = require('node:fs');
    const mode = fs.readFileSync(0, 'utf8').trim();
    const emit = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
    emit({ type: 'step_start', sessionID: 'ses_hang' });
    if (mode === 'hang') {
      setInterval(() => {}, 60000);
    } else {
      let step = 0;
      const timer = setInterval(() => {
        step++;
        emit({ type: 'reasoning', sessionID: 'ses_hang', part: { id: 'r' + step, text: 'tick ' + step } });
        if (step >= 3) {
          clearInterval(timer);
          emit({ type: 'text', sessionID: 'ses_hang', part: { id: 'p1', text: '心跳保活正常完成' } });
          emit({ type: 'step_finish', sessionID: 'ses_hang', part: { reason: 'stop', tokens: { input: 10, output: 10, total: 20 } } });
          process.exit(0);
        }
      }, 120);
    }
  `;
  const mockOpenCodeAdapter = {
    start: (_agent, prompt) => spawnWithPrompt(process.execPath, ['-e', script], { input: prompt }),
    createParser: () => openCode.createParser(),
  };

  const { db, scheduler } = fixture(t, { opencode: mockOpenCodeAdapter });
  scheduler.noOutputTimeoutMs = 250;
  const worker = db.createAgent({ name: '远端静默测试', role: 'worker', engine: 'opencode', cwd });

  // Case 1: silent hang after step_start -> terminated with actionable diagnostic
  const done1 = new Promise(resolve => {
    const off = scheduler.onRunFinished(run => { off(); resolve(run); });
  });
  const { run: run1 } = scheduler.sendTask(worker.id, 'hang');
  const finished1 = await done1;
  assert.equal(finished1.id, run1.id);
  assert.equal(finished1.status, 'failed');
  assert.match(finished1.error_message, /长时间无输出超时/);
  assert.equal(db.getAgent(worker.id).status, 'error');

  // Case 2: periodic output keeps resetting timer even though total duration > noOutputTimeoutMs
  const done2 = new Promise(resolve => {
    const off = scheduler.onRunFinished(run => { off(); resolve(run); });
  });
  const { run: run2 } = scheduler.sendTask(worker.id, 'heartbeat');
  const finished2 = await done2;
  assert.equal(finished2.id, run2.id);
  assert.equal(finished2.status, 'completed');
  assert.equal(finished2.final_text, '心跳保活正常完成');
});

test('interactive run fails after noOutputTimeoutMs, resets on activity, and pauses while awaiting approval', async t => {
  const keepAlive = setInterval(() => {}, 50);
  t.after(() => clearInterval(keepAlive));
  let interruptedCalls = 0;
  const liveAdapter = {
    interactive: true,
    runTurn(_agent, prompt, { onEvent, onInteraction }) {
      let resolveTurn;
      const done = new Promise(resolve => { resolveTurn = resolve; });
      const interrupt = async () => {
        interruptedCalls++;
        resolveTurn({ exitCode: 0, interrupted: true });
      };
      if (prompt === 'hang') {
        onEvent({ type: 'tool_call', payload: { id: 'c1', name: 'run_command', input: 'opencode run' } });
      } else if (prompt === 'active') {
        let count = 0;
        const timer = setInterval(() => {
          count++;
          onEvent({ type: 'thought', payload: { text: 'step ' + count } });
          if (count >= 4) {
            clearInterval(timer);
            resolveTurn({ exitCode: 0, final: { text: '交互活跃完成' } });
          }
        }, 60);
      } else if (prompt === 'approval-then-complete' || prompt === 'approval-then-hang') {
        void onInteraction({ kind: 'acp_permission', method: 'request_permission', params: { tool: 'bash' } })
          .then(decision => {
            if (decision && prompt === 'approval-then-complete') {
              resolveTurn({ exitCode: 0, final: { text: '审批通过后完成' } });
            }
          });
      }
      return { done, interrupt };
    },
    close: async () => {},
  };

  const { db, scheduler } = fixture(t, { agy: liveAdapter });
  scheduler.noOutputTimeoutMs = 140;
  const gm = db.listAgents()[0];
  db.updateAgent(gm.id, { session_id: 'gm-existing-session' });

  // Case 1: silent hang on interactive run -> interrupts and marks failed (preserving existing session_id)
  const done1 = new Promise(resolve => {
    const off = scheduler.onRunFinished(run => { off(); resolve(run); });
  });
  const { run: run1 } = scheduler.sendTask(gm.id, 'hang');
  const finished1 = await done1;
  assert.equal(finished1.id, run1.id);
  assert.equal(finished1.status, 'failed');
  assert.match(finished1.error_message, /长时间无输出超时/);
  assert.equal(interruptedCalls, 1);
  assert.equal(db.getAgent(gm.id).status, 'error');
  assert.equal(db.getAgent(gm.id).session_id, 'gm-existing-session');

  // Case 2: periodic model events keep resetting timer even when total duration > noOutputTimeoutMs
  const done2 = new Promise(resolve => {
    const off = scheduler.onRunFinished(run => { off(); resolve(run); });
  });
  scheduler.sendTask(gm.id, 'active');
  const finished2 = await done2;
  assert.equal(finished2.status, 'completed');
  assert.equal(finished2.final_text, '交互活跃完成');

  // Case 3: waiting for human approval longer than noOutputTimeoutMs must NOT time out
  const done3 = new Promise(resolve => {
    const off = scheduler.onRunFinished(run => { off(); resolve(run); });
  });
  scheduler.sendTask(gm.id, 'approval-then-complete');
  await new Promise(resolve => setTimeout(resolve, 260));
  const pending3 = scheduler.listPendingInteractions();
  assert.equal(pending3.length, 1);
  assert.equal(interruptedCalls, 1);
  scheduler.respondInteraction(pending3[0].id, { decision: 'allow' });
  const finished3 = await done3;
  assert.equal(finished3.status, 'completed');
  assert.equal(finished3.final_text, '审批通过后完成');

  // Case 4: after approval resolves, if the turn then stalls silently, watchdog resumes and fails it
  const done4 = new Promise(resolve => {
    const off = scheduler.onRunFinished(run => { off(); resolve(run); });
  });
  scheduler.sendTask(gm.id, 'approval-then-hang');
  await new Promise(resolve => setTimeout(resolve, 220));
  const pending4 = scheduler.listPendingInteractions();
  assert.equal(pending4.length, 1);
  assert.equal(interruptedCalls, 1);
  scheduler.respondInteraction(pending4[0].id, { decision: 'allow' });
  const finished4 = await done4;
  assert.equal(finished4.status, 'failed');
  assert.match(finished4.error_message, /长时间无输出超时/);
  assert.equal(interruptedCalls, 2);
});

test('POST /api/agents/:id/send with interrupt: true stops active run and jumps ahead in the same session', async t => {
  const started = [];
  const turns = new Map();
  const liveAdapter = {
    interactive: true,
    runTurn(agent, prompt, { onEvent }) {
      let resolveTurn;
      const done = new Promise(resolve => { resolveTurn = resolve; });
      started.push({ prompt, sessionId: agent.session_id });
      const turn = {
        resolve: res => {
          turns.delete(prompt);
          resolveTurn(res);
        },
      };
      turns.set(prompt, turn);
      onEvent({ type: 'session', payload: { sessionId: agent.session_id ?? 'sess-shared' } });
      onEvent({ type: 'thought', payload: { text: 'working on ' + prompt } });
      return {
        done,
        interrupt: async () => turn.resolve({ exitCode: 0, interrupted: true, sessionId: agent.session_id ?? 'sess-shared' }),
      };
    },
    close: async () => {},
  };
  const hub = fixture(t, { agy: liveAdapter });
  hub.server.listen(0, '127.0.0.1');
  await once(hub.server, 'listening');
  const url = 'http://127.0.0.1:' + hub.server.address().port + '/api';
  const [gm] = await (await fetch(url + '/agents')).json();

  // Reject invalid interrupt type
  const bad = await fetch(`${url}/agents/${gm.id}/send`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: 'hi', interrupt: 'yes' }),
  });
  assert.equal(bad.status, 400);

  // Start a stuck run and queue a normal callback behind it
  const r1Res = await fetch(`${url}/agents/${gm.id}/send`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: '卡住的任务' }),
  });
  assert.equal(r1Res.status, 202);
  const r1 = await r1Res.json();
  hub.scheduler.sendTask(gm.id, '普通低优先汇报', { source: 'callback', queue: true, priority: 0 });

  // Send interrupt-and-send correction
  const r2Res = await fetch(`${url}/agents/${gm.id}/send`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: '别等了，换方案继续', interrupt: true }),
  });
  assert.equal(r2Res.status, 202);
  const r2 = await r2Res.json();
  assert.equal(hub.db.getRun(r1.id).status, 'stopped');
  assert.equal(r2.status, 'running');
  assert.deepEqual(started, [
    { prompt: '卡住的任务', sessionId: null },
    { prompt: '别等了，换方案继续', sessionId: 'sess-shared' },
  ]);

  // Complete correction run and verify queued callback runs afterward
  turns.get('别等了，换方案继续').resolve({ exitCode: 0, final: { text: '已换方案完成' }, sessionId: 'sess-shared' });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(started.at(-1).prompt, '普通低优先汇报');
  turns.get('普通低优先汇报').resolve({ exitCode: 0, final: { text: '收到' }, sessionId: 'sess-shared' });
});
