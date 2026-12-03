import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildClaudeInteractiveArgs, buildClaudePermissionResponse, ClaudeInteractiveAdapter,
} from '../src/adapters/claude-interactive.mjs';

function makeMockClaudeScript(dir) {
  const script = join(dir, 'mock-claude.mjs');
  writeFileSync(script, `
    import { createInterface } from 'node:readline';
    const emit = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
    const pendingPerms = new Map();
    let steerReceived = [];
    let turnNum = 0;

    const rl = createInterface({ input: process.stdin });
    rl.on('line', async line => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.type === 'control_request') {
        const sub = msg.request?.subtype;
        if (sub === 'initialize') {
          emit({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { ok: true } } });
        } else if (sub === 'interrupt') {
          emit({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
          emit({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'interrupted', session_id: 'ses-mock' });
        }
      } else if (msg.type === 'control_response') {
        const res = msg.response ?? {};
        const resolver = pendingPerms.get(res.request_id);
        if (resolver) {
          pendingPerms.delete(res.request_id);
          resolver(res.response);
        }
      } else if (msg.type === 'user') {
        const text = typeof msg.message?.content === 'string'
          ? msg.message.content
          : msg.message?.content?.find(b => b.type === 'text')?.text ?? '';
        if (text.startsWith('STEER:')) {
          steerReceived.push(text);
          emit({ type: 'assistant', session_id: 'ses-mock', message: { id: 'm-steer', content: [{ type: 'text', text: 'got:' + text }] } });
          emit({ type: 'result', subtype: 'success', is_error: false, result: 'steered:' + text, session_id: 'ses-mock' });
          return;
        }
        turnNum++;
        emit({ type: 'system', subtype: 'init', session_id: 'ses-mock' });
        emit({
          type: 'rate_limit_event',
          session_id: 'ses-mock',
          rate_limit_info: {
            status: 'allowed',
            rateLimitType: 'five_hour',
            unifiedWindows: {
              five_hour: { utilization: 0.25, resetsAt: Math.floor(Date.now() / 1000) + 3600, status: 'allowed' },
              seven_day: { utilization: 0.1, resetsAt: Math.floor(Date.now() / 1000) + 86400, status: 'allowed' },
            },
          },
        });
        if (text === 'need-approval') {
          // First request an internal agent_hub tool (should auto-allow without prompting host)
          const hubPerm = await new Promise(resolve => {
            pendingPerms.set('perm-hub', resolve);
            emit({
              type: 'control_request',
              request_id: 'perm-hub',
              request: { subtype: 'can_use_tool', tool_name: 'mcp__agent_hub__list_agents', input: {} },
            });
          });
          // Then request Write tool (should go through host onInteraction)
          const writePerm = await new Promise(resolve => {
            pendingPerms.set('perm-write', resolve);
            emit({
              type: 'control_request',
              request_id: 'perm-write',
              request: {
                subtype: 'can_use_tool',
                tool_name: 'Write',
                display_name: 'Write',
                description: 'out.txt',
                input: { file_path: 'out.txt', content: 'ok' },
                permission_suggestions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }],
                decision_reason: 'Need confirmation',
              },
            });
          });
          const summary = JSON.stringify({ hub: hubPerm.behavior, write: writePerm.behavior, persisted: Boolean(writePerm.updatedPermissions?.length) });
          emit({ type: 'result', subtype: 'success', is_error: false, result: summary, session_id: 'ses-mock' });
        } else if (text === 'wait-steer') {
          emit({ type: 'assistant', session_id: 'ses-mock', message: { id: 'm-wait', content: [{ type: 'text', text: 'working...' }] } });
        } else {
          emit({ type: 'result', subtype: 'success', is_error: false, result: 'turn-' + turnNum + ':' + process.pid + ':' + text, session_id: 'ses-mock' });
        }
      }
    });
  `);
  return script;
}

test('buildClaudeInteractiveArgs and buildClaudePermissionResponse handle all permission decisions', () => {
  const args = buildClaudeInteractiveArgs(
    { permission_mode: 'auto', model: 'sonnet', effort: 'high', session_id: 's1' },
    { mcpConfig: 'mcp.json' },
  );
  assert.deepEqual(args, [
    '--print', '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--verbose', '--permission-prompt-tool', 'stdio', '--permission-mode', 'auto',
    '--resume', 's1', '--model', 'sonnet', '--effort', 'high',
    '--mcp-config', 'mcp.json', '--allowedTools', 'mcp__agent_hub__*',
  ]);

  const req = {
    tool_name: 'Write',
    input: { file_path: 'a.txt' },
    permission_suggestions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }],
  };
  assert.deepEqual(buildClaudePermissionResponse(req, { decision: 'accept' }), {
    behavior: 'allow', updatedInput: { file_path: 'a.txt' },
  });
  assert.deepEqual(buildClaudePermissionResponse(req, { decision: 'acceptForSession' }), {
    behavior: 'allow', updatedInput: { file_path: 'a.txt' }, updatedPermissions: req.permission_suggestions,
  });
  assert.deepEqual(buildClaudePermissionResponse({ ...req, suppress_always_allow_rule: true }, { decision: 'acceptForSession' }), {
    behavior: 'allow', updatedInput: { file_path: 'a.txt' },
  });
  assert.deepEqual(buildClaudePermissionResponse({ input: { questions: [] } }, { decision: 'accept', answers: { Q1: 'A1' } }), {
    behavior: 'allow', updatedInput: { questions: [], answers: { Q1: 'A1' } },
  });
  assert.deepEqual(buildClaudePermissionResponse(req, { decision: 'decline', message: '不允许写入' }), {
    behavior: 'deny', message: '不允许写入',
  });
  assert.deepEqual(buildClaudePermissionResponse(req, null), {
    behavior: 'deny', message: '用户取消操作', interrupt: true,
  });
  assert.throws(() => buildClaudePermissionResponse(req, { decision: 'invalid' }), TypeError);
});

test('ClaudeInteractiveAdapter reuses persistent process, auto-allows hub MCP, routes approvals, supports steer, and emits rate limits', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-claude-int-'));
  const script = makeMockClaudeScript(dir);
  const shim = join(dir, 'claude-mock.cmd');
  const command = process.platform === 'win32' ? shim : script;
  if (process.platform === 'win32') {
    writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
  }
  const adapter = new ClaudeInteractiveAdapter({ command, idleTimeoutMs: 60_000 });
  t.after(async () => {
    try { await adapter.close(); } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  const agent = { id: 'a1', name: 'Claude工', role: 'worker', cwd: dir, permission_mode: 'auto' };
  const hubContext = { url: 'http://127.0.0.1:18800', token: 'tok', callerId: 'a1', runId: 'r1' };
  const rateLimits = [];
  const interactions = [];

  // Turn 1: triggers internal hub MCP auto-allow + user approval for Write + rate_limit event
  const turn1 = adapter.runTurn(agent, 'need-approval', {
    hubContext,
    onEvent: e => { if (e.type === 'rate_limit') rateLimits.push(e.payload); },
    onInteraction: async info => {
      interactions.push(info);
      return { decision: 'acceptForSession' };
    },
  });
  const res1 = await turn1.done;
  assert.equal(res1.exitCode, 0, res1.failure);
  assert.equal(res1.sessionId, 'ses-mock');
  assert.equal(interactions.length, 1);
  assert.equal(interactions[0].kind, 'claude_permission');
  assert.equal(interactions[0].params.tool_name, 'Write');
  assert.deepEqual(JSON.parse(res1.final.text), { hub: 'allow', write: 'allow', persisted: true });
  assert.equal(rateLimits.length, 1);
  assert.equal(rateLimits[0].unifiedWindows.five_hour.utilization, 0.25);

  // Turn 2: reuses the SAME persistent process (PID matches)
  const turn2 = adapter.runTurn({ ...agent, session_id: 'ses-mock' }, 'ping2', {
    hubContext,
    onEvent: () => {},
  });
  const res2 = await turn2.done;
  assert.equal(res2.exitCode, 0, res2.failure);
  const pid2 = res2.final.text.split(':')[1];

  const turn3 = adapter.runTurn({ ...agent, session_id: 'ses-mock' }, 'ping3', {
    hubContext,
    onEvent: () => {},
  });
  const res3 = await turn3.done;
  assert.equal(res3.exitCode, 0, res3.failure);
  assert.equal(res3.final.text.split(':')[1], pid2);

  // Turn 4: mid-turn steer works while turn is running
  let steerReady;
  const readyP = new Promise(resolve => { steerReady = resolve; });
  const turn4 = adapter.runTurn({ ...agent, session_id: 'ses-mock' }, 'wait-steer', {
    hubContext,
    onEvent: e => { if (e.type === 'steer_ready') steerReady(); },
  });
  await readyP;
  assert.equal(turn4.canSteer(), true);
  await turn4.steer('STEER:change-course');
  const res4 = await turn4.done;
  assert.equal(res4.exitCode, 0, res4.failure);
  assert.equal(res4.final.text, 'steered:STEER:change-course');
});
