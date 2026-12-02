import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import { AgyAcpAdapter } from '../src/adapters/agy-acp.mjs';
import { AgyAdapter } from '../src/adapters/agy.mjs';
import { ClaudeAdapter } from '../src/adapters/claude.mjs';
import { CodexAppServerAdapter, discoverThreadControlMcps } from '../src/adapters/codex-app-server.mjs';
import { OpenCodeAdapter } from '../src/adapters/opencode.mjs';
import { OpenCodeSshAdapter } from '../src/adapters/opencode-ssh.mjs';
import { hubMcpArgs, resolveCommand, resolveNpmShim } from '../src/adapters/process-utils.mjs';

const agent = { id: 'worker', role: 'worker', cwd: process.cwd(), permission_mode: 'workspace' };
const hubContext = { url: 'http://localhost:1234', token: 'test-token', callerId: 'manager', runId: 'run' };

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-hub-audit-a-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function mockProcesses(t, handleMessage) {
  const launches = [];
  const spawn = t.mock.method(childProcess, 'spawn', (command, args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    const launch = {
      child, command, args, options, input: '', messages: [],
      send: message => child.stdout.write(JSON.stringify(message) + '\n'),
    };
    let pending = '';
    child.stdin = new Writable({
      write(chunk, encoding, callback) {
        launch.input += chunk.toString();
        if (handleMessage) {
          pending += chunk.toString();
          const lines = pending.split('\n');
          pending = lines.pop();
          for (const line of lines) {
            const message = JSON.parse(line);
            launch.messages.push(message);
            handleMessage(launch, message);
          }
        }
        callback();
      },
      final(callback) {
        callback();
        queueMicrotask(() => {
          child.stdout.end();
          child.stderr.end();
          child.emit('close', 0);
        });
      },
    });
    launches.push(launch);
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => {
    spawn.mock.restore();
    syncBuiltinESMExports();
  });
  return launches;
}

function codexFixture(t, handleTurn) {
  const launches = mockProcesses(t, (launch, { id, method, params }) => {
    const { send } = launch;
    if (method === 'initialize') send({ id, result: {} });
    if (method === 'thread/start' || method === 'thread/resume') {
      launch.threadId = params.threadId ?? 'thread';
      send({ id, result: { thread: { id: launch.threadId } } });
    }
    if (method === 'turn/start') {
      const turnId = 'turn-' + id;
      const notify = (method, fields) => send({ method, params: { threadId: launch.threadId, turnId, ...fields } });
      const started = { turn: { id: turnId, status: 'inProgress' } };
      const complete = (status = 'completed') => notify('turn/completed', { turn: { id: turnId, status } });
      launch.complete = complete;
      handleTurn({
        turnId, notify, started, complete, respond: () => send({ id, result: started }), prompt: params.input[0].text,
      });
    }
    if (method === 'turn/interrupt') {
      send({ id, result: {} });
      launch.complete('interrupted');
    }
  });
  const adapter = new CodexAppServerAdapter({ codexHome: tempDir(t), env: {}, rpcTimeoutMs: 500 });
  t.after(() => adapter.close());
  return { adapter, launches };
}

function acpFixture(t, handlePrompt = ({ complete }) => complete()) {
  const launches = mockProcesses(t, (launch, { id, method, params }) => {
    const { send } = launch;
    if (method === 'initialize') send({ id, result: { protocolVersion: 1 } });
    if (method === 'session/new' || method === 'session/resume') {
      launch.sessionId = params.sessionId ?? 'acp-session';
      send({ id, result: { sessionId: launch.sessionId } });
    }
    if (method === 'session/set_model' || method === 'session/set_config_option') send({ id, result: {} });
    if (method === 'session/prompt') {
      const complete = (stopReason = 'end_turn') => send({ id, result: { stopReason } });
      launch.complete = complete;
      handlePrompt({ launch, complete, prompt: params.prompt[0].text });
    }
    if (method === 'session/cancel') launch.complete('cancelled');
  });
  const adapter = new AgyAcpAdapter({ env: {}, rpcTimeoutMs: 500 });
  t.after(() => adapter.close());
  return { adapter, launches };
}

test('Codex emits steer_ready when the first turn ID arrives and only once per turn', async t => {
  let finish;
  const { adapter } = codexFixture(t, ({ notify, started, respond, complete, prompt }) => {
    const announce = () => notify('turn/started', started);
    const notificationFirst = prompt === 'notification first';
    finish = () => {
      if (notificationFirst) respond();
      announce();
      complete();
    };
    if (notificationFirst) announce();
    else respond();
  });
  let sessionId;
  for (const prompt of ['notification first', 'reply first']) {
    const events = [];
    const control = adapter.runTurn({ ...agent, session_id: sessionId }, prompt, {
      onEvent: event => {
        if (event.type !== 'steer_ready') return;
        events.push({ event, canSteer: control.canSteer() });
        if (events.length === 1) finish();
      },
    });
    const result = await control.done;
    assert.equal(result.exitCode, 0);
    sessionId = result.sessionId;
    const ready = events.filter(({ event }) => event.type === 'steer_ready');
    assert.equal(ready.length, 1);
    assert.equal(ready[0].canSteer, true);
    assert.match(ready[0].event.payload.turnId, /^turn-\d+$/);
  }
});

test('Codex final text keeps agent message order and ignores blank items', async t => {
  const { adapter } = codexFixture(t, ({ notify, respond, complete }) => {
    respond();
    for (const id of ['first', 'second', 'blank', 'delta']) {
      notify('item/started', { item: { type: 'agentMessage', id, text: '' } });
    }
    notify('item/completed', { item: { type: 'agentMessage', id: 'second', text: 'Second' } });
    notify('item/agentMessage/delta', { itemId: 'first', delta: 'Fir' });
    notify('item/completed', { item: { type: 'agentMessage', id: 'first', text: 'First' } });
    notify('item/completed', { item: { type: 'agentMessage', id: 'blank', text: ' \t ' } });
    notify('item/agentMessage/delta', { itemId: 'delta', delta: 'Third' });
    complete();
  });
  const result = await adapter.runTurn(agent, 'multi-part answer').done;
  assert.equal(result.final.text, 'First\n\nSecond\n\nThird');
});

const tokens = (inputTokens, outputTokens, totalTokens = inputTokens + outputTokens) =>
  ({ inputTokens, outputTokens, totalTokens });

test('Codex subtracts cumulative usage across tool calls and keeps the baseline for the next turn', async t => {
  const { adapter, launches } = codexFixture(t, ({ notify, respond, complete, prompt }) => {
    respond();
    const updates = prompt === 'first'
      ? [{ total: tokens(80, 23), last: tokens(10, 3) }, { total: tokens(99, 30), last: tokens(19, 7) }]
      : [{ total: tokens(104, 32), last: tokens(1, 1) }, { total: tokens(110, 36), last: tokens(6, 4) }];
    for (const tokenUsage of updates) notify('thread/tokenUsage/updated', { tokenUsage });
    complete();
  });
  const first = await adapter.runTurn({ ...agent, session_id: 'saved-thread' }, 'first').done;
  assert.deepEqual(first.final.usage, { ...tokens(29, 10), context_tokens: 19 });
  const second = await adapter.runTurn({ ...agent, session_id: first.sessionId }, 'second').done;
  assert.deepEqual(second.final.usage, { ...tokens(11, 6), context_tokens: 6 });
  assert.equal(launches.length, 1);
});

test('Codex accepts flat token counts and updates containing only last', async t => {
  const { adapter } = codexFixture(t, ({ notify, respond, complete }) => {
    respond();
    notify('thread/tokenUsage/updated', { tokenUsage: tokens(3, 2) });
    notify('thread/tokenUsage/updated', { tokenUsage: { last: tokens(5, 4) } });
    complete();
  });
  assert.deepEqual((await adapter.runTurn(agent, 'legacy counts').done).final.usage, { ...tokens(8, 6), context_tokens: 5 });
});

test('Codex MCP discovery skips an invalid quoted escape and keeps valid surrounding names', t => {
  const dir = tempDir(t);
  writeFileSync(join(dir, 'config.toml'), [
    '[mcp_servers.codex-thread-control-first]',
    '[mcp_servers."codex-thread-control-\\q"]',
    '[mcp_servers."codex-thread-control-\\U00110000"]',
    '[mcp_servers."codex-thread-control-\\u0061"]',
  ].join('\n'));
  assert.deepEqual(discoverThreadControlMcps(dir), ['codex-thread-control-first', 'codex-thread-control-a']);
});

test('Agy ACP releases the turn and cancels later permissions when one cancellation write throws', async t => {
  const { adapter, launches } = acpFixture(t, ({ launch, complete, prompt }) => {
    if (prompt === 'permissions') {
      for (const id of ['perm-first', 'perm-second']) {
        launch.send({ id, method: 'session/request_permission', params: { sessionId: launch.sessionId } });
      }
    }
    complete();
  });
  const signals = [];
  const control = adapter.runTurn(agent, 'permissions', {
    onInteraction: (_, { signal }) => {
      signals.push(signal);
      return once(signal, 'abort').then(() => null);
    },
  });
  const write = control.child.stdin.write.bind(control.child.stdin);
  const failures = [];
  t.mock.method(control.child.stdin, 'write', (line, ...args) => {
    if (JSON.parse(line).id === 'perm-first') {
      failures.push('perm-first');
      throw new Error('Simulated write failure');
    }
    return write(line, ...args);
  });
  const first = await control.done;
  assert.deepEqual(failures, ['perm-first']);
  assert.equal(first.exitCode, 0);
  assert.deepEqual(signals.map(signal => signal.aborted), [true, true]);
  assert.deepEqual(launches[0].messages.find(message => message.id === 'perm-second').result,
    { outcome: { outcome: 'cancelled' } });
  assert.equal((await adapter.runTurn({ ...agent, session_id: first.sessionId }, 'next').done).exitCode, 0);
  assert.equal(launches.length, 1);
});

for (const [setting, value, configured] of [
  ['model', 'gemini-test', message => message.method === 'session/set_model'],
  ['effort', 'high', message => message.params?.configId === 'thought_level'],
]) {
  test('Agy ACP rebuilds a warm session when ' + setting + ' is reset to null', async t => {
    const { adapter, launches } = acpFixture(t);
    const first = await adapter.runTurn({ ...agent, [setting]: value }, 'configured').done;
    assert.equal(first.exitCode, 0);
    assert.ok(launches[0].messages.some(configured));
    const reset = await adapter.runTurn({ ...agent, session_id: first.sessionId, [setting]: null }, 'default').done;
    assert.equal(reset.exitCode, 0);
    assert.equal(reset.sessionId, first.sessionId);
    assert.equal(launches.length, 2);
    assert.ok(launches[1].messages.some(message => message.method === 'session/resume'));
    assert.equal(launches[1].messages.some(configured), false);
  });
}

for (const [engine, create] of [
  ['Codex', (t, handle) => codexFixture(t, ({ respond, complete, prompt }) => {
    respond();
    handle(prompt, complete);
  })],
  ['Agy ACP', (t, handle) => acpFixture(t, ({ complete, prompt }) => handle(prompt, complete))],
]) {
  test(engine + ' reschedules an existing idle countdown without starting one for an active turn', async t => {
    const active = Promise.withResolvers();
    const { adapter } = create(t, (prompt, complete) => {
      if (prompt === 'hold') active.resolve(complete);
      else complete();
    });
    const timers = t.mock.method(globalThis, 'setTimeout');
    const cleared = t.mock.method(globalThis, 'clearTimeout');
    await adapter.runTurn(agent, 'go idle').done;
    const idleSession = adapter.sessions.get(agent.id);
    const originalTimer = idleSession.idleTimer;
    const other = adapter.runTurn({ ...agent, id: 'other' }, 'hold');
    const complete = await active.promise;
    const activeSession = adapter.sessions.get('other');
    adapter.setIdleTimeoutMs(3000);
    assert.equal(adapter.idleTimeoutMs, 3000);
    assert.notEqual(idleSession.idleTimer, originalTimer);
    assert.ok(cleared.mock.calls.some(call => call.arguments[0] === originalTimer));
    assert.equal(timers.mock.calls.find(call => call.result === idleSession.idleTimer).arguments[1], 3000);
    assert.equal(activeSession.idleTimer, undefined);
    complete();
    await other.done;
    assert.equal(timers.mock.calls.find(call => call.result === activeSession.idleTimer).arguments[1], 3000);
  });
}

test('resolveNpmShim recognizes JavaScript, CommonJS and ES module entry points', t => {
  const dir = tempDir(t);
  const packageDir = join(dir, 'node_modules', 'fixture');
  mkdirSync(packageDir, { recursive: true });
  for (const extension of ['js', 'cjs', 'mjs']) {
    const shim = join(dir, extension + '.cmd');
    const script = join(packageDir, 'entry.' + extension);
    writeFileSync(script, '');
    writeFileSync(shim, 'SET dp0=%~dp0\r\n"%_prog%" "%dp0%\\node_modules\\fixture\\entry.' + extension + '" %*\r\n');
    assert.deepEqual(resolveNpmShim(shim, {}), { command: process.execPath, script });
  }
});

test('resolveCommand skips matching directories on PATH and in an explicit relative path', t => {
  const dir = tempDir(t);
  const later = join(dir, 'later');
  mkdirSync(later);
  mkdirSync(join(dir, 'tool.exe'));
  const executable = join(later, 'tool.exe');
  writeFileSync(executable, '');
  assert.equal(resolveCommand('tool', dir, { PATH: dir + delimiter + later }), executable);
  assert.equal(resolveCommand('tool', dir, { PATH: dir }), 'tool');
  const shim = join(dir, 'tool.cmd');
  writeFileSync(shim, '');
  assert.equal(resolveCommand('./tool', dir, {}), shim);
});

test('Agy removes its temporary MCP directory on spawn error before close and only once', async t => {
  const launches = mockProcesses(t);
  const cwd = tempDir(t);
  const adapter = new AgyAdapter({ command: 'agy', env: { USERPROFILE: cwd, HOME: cwd } });
  const child = adapter.start({ ...agent, cwd, role: 'manager' }, 'prompt', { hubContext });
  const { args } = launches[0];
  const dir = args[args.indexOf('--add-dir') + 1];
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.ok(existsSync(join(dir, '.agents', 'mcp_config.json')));

  child.emit('error', new Error('Simulated spawn failure'));
  assert.equal(existsSync(dir), false);
  mkdirSync(dir);
  await once(child, 'close');
  assert.equal(existsSync(dir), true);
});

test('Claude gives each text block a distinct item ID and preserves a single block ID', () => {
  const parse = new ClaudeAdapter().createParser();
  const first = { type: 'text', text: 'First' };
  const second = { type: 'text', text: 'Second' };
  const parseBlocks = (id, content) => parse({ type: 'assistant', message: { id, content } })
    .filter(event => event.type === 'text').map(event => event.payload);
  assert.deepEqual(parseBlocks('multi', [first, { type: 'thinking', thinking: 'Thought' }, second]), [
    { text: 'First', itemId: 'multi:0' }, { text: 'Second', itemId: 'multi:2' },
  ]);
  assert.deepEqual(parseBlocks('single', [first]), [{ text: 'First', itemId: 'single' }]);
});

test('OpenCode injects its MCP config despite invalid inherited JSON', async t => {
  const launches = mockProcesses(t);
  const env = { OPENCODE_CONFIG_CONTENT: '{invalid' };
  const child = new OpenCodeAdapter({ env }).start({ ...agent, role: 'manager' }, 'prompt', { hubContext });
  await once(child, 'close');
  assert.equal(launches[0].input, 'prompt');
  assert.deepEqual(JSON.parse(launches[0].options.env.OPENCODE_CONFIG_CONTENT), {
    mcp: { agent_hub: { type: 'local', command: [process.execPath, ...hubMcpArgs], enabled: true } },
  });
  assert.equal(env.OPENCODE_CONFIG_CONTENT, '{invalid');
});

test('OpenCode adds token counts for all tool steps, emits live usage, and emits one final result', () => {
  const parse = new OpenCodeAdapter().createParser();
  assert.deepEqual(parse({ type: 'step_finish', part: {
    reason: 'tool-calls', tokens: { input: 9, output: 3, total: 20 },
  } }), [{ type: 'usage', payload: { usage: { input: 9, output: 3, total: 20 } } }]);
  assert.deepEqual(parse({ type: 'step_finish', part: {
    reason: 'tool-calls', tokens: { input: 5, output: 3, total: 13 },
  } }), [{ type: 'usage', payload: { usage: { input: 14, output: 6, total: 33 } } }]);
  parse({ type: 'text', part: { text: 'Done', id: 'message' } });
  assert.deepEqual(parse({ type: 'step_finish', part: {
    reason: 'stop', tokens: { input: 2, output: 4, total: 7, reasoning: 1 },
  } }), [{ type: 'final', payload: { text: 'Done', usage: { input: 16, output: 10, total: 40, reasoning: 1 } } }]);
});

test('Claude emits cumulative mid-turn usage once per assistant message id', () => {
  const parse = new ClaudeAdapter().createParser();
  const step1 = parse({
    type: 'assistant',
    message: { id: 'm1', content: [{ type: 'text', text: 'step 1' }], usage: { input_tokens: 100, cache_read_input_tokens: 50, output_tokens: 20 } },
  });
  assert.deepEqual(step1.find(e => e.type === 'usage'), {
    type: 'usage',
    payload: { usage: { input_tokens: 150, output_tokens: 20, total_tokens: 170, context_tokens: 150 } },
  });
  // Duplicate frame for same message id does not double count.
  const dup = parse({
    type: 'assistant',
    message: { id: 'm1', content: [], usage: { input_tokens: 100, cache_read_input_tokens: 50, output_tokens: 20 } },
  });
  assert.equal(dup.some(e => e.type === 'usage'), false);
  const step2 = parse({
    type: 'assistant',
    message: { id: 'm2', content: [], usage: { input_tokens: 200, output_tokens: 30 } },
  });
  assert.deepEqual(step2.find(e => e.type === 'usage'), {
    type: 'usage',
    payload: { usage: { input_tokens: 350, output_tokens: 50, total_tokens: 400, context_tokens: 200 } },
  });
});

test('OpenCode SSH launches the default transport with env and preserves quoted arguments', async t => {
  const launches = mockProcesses(t);
  const adapter = new OpenCodeSshAdapter({ env: {} });
  const child = adapter.start({ ...agent, cwd: "/srv/one's dir", extra_config_json: '{"sshHost":"host"}' }, 'prompt');
  await once(child, 'close');
  assert.equal(launches[0].command, 'ssh');
  assert.deepEqual(launches[0].args, [
    '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15',
    '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=3',
    '--', 'host',
    "env OPENCODE_DISABLE_AUTOUPDATE=true 'opencode' 'run' '--format' 'json' '--dir' '/srv/one'\\''s dir' '--thinking'",
  ]);
  assert.equal(launches[0].input, 'prompt');
});
