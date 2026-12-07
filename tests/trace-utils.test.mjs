import assert from 'node:assert/strict';
import test from 'node:test';
import { formatTokens } from '../src/public/canvas.js';
import {
  buildTraceItems,
  buildTurnTimeline,
  extractRunDiagnostics,
  formatTabStatus,
  formatToolInput,
  formatToolOutput,
  isCommandTool,
  isTerminalRunStatus,
  resolveRunStatus,
  summarizeToolStatus,
  summarizeToolTitle,
} from '../src/public/trace-utils.js';

test('buildTraceItems merges tool_call and tool_result into one row across all engines', () => {
  const records = [
    // Codex commandExecution (paired by id)
    {
      id: 1, type: 'tool_call', payload: {
        type: 'commandExecution', id: 'exec-1',
        command: '"C:\\Users\\Admin\\pwsh.exe" -Command "git -C D:/company status --short"',
        cwd: 'D:\\company',
      },
    },
    {
      id: 2, type: 'tool_result', payload: {
        type: 'commandExecution', id: 'exec-1',
        command: '"C:\\Users\\Admin\\pwsh.exe" -Command "git -C D:/company status --short"',
        commandActions: [{ type: 'unknown', command: 'git -C D:/company status --short' }],
        cwd: 'D:\\company', aggregatedOutput: 'M README.md\n', exitCode: 0, durationMs: 427, status: 'completed',
      },
    },
    // Claude tool_use + tool_result (paired by id -> tool_use_id)
    { id: 3, type: 'tool_call', payload: { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: 'src/app.js' } } },
    { id: 4, type: 'tool_result', payload: { type: 'tool_result', tool_use_id: 'toolu_1', content: 'file body', is_error: false } },
    // Agy ACP (paired by toolCallId)
    { id: 5, type: 'tool_call', payload: { toolCallId: 'acp-1', tool_name: 'list_dir', input: { path: 'D:/company' } } },
    { id: 6, type: 'tool_result', payload: { toolCallId: 'acp-1', status: 'failed', output: 'permission denied' } },
    // OpenCode (paired by callID even when result has its own part id)
    { id: 7, type: 'tool_call', payload: { tool: 'bash', callID: 'oc-1', input: { command: 'ls -la' } } },
    { id: 8, type: 'tool_result', payload: { id: 'prt-99', callID: 'oc-1', tool: 'bash', state: { status: 'completed', output: 'total 8' } } },
    // In-flight tool_call without result yet
    { id: 9, type: 'tool_call', payload: { type: 'commandExecution', id: 'exec-2', command: 'powershell -Command "df -h"' } },
    // Thought deltas merged by itemId
    { id: 10, type: 'thought', payload: { itemId: 'th-1', delta: true, text: '先检查' } },
    { id: 11, type: 'thought', payload: { itemId: 'th-1', delta: true, text: '磁盘空间' } },
  ];

  const { items, toolCallCount, thoughtCount, latestStep } = buildTraceItems(records);
  assert.equal(toolCallCount, 5);
  assert.equal(thoughtCount, 1);
  assert.equal(items.length, 6);
  assert.equal(latestStep, '先检查磁盘空间');
  assert.equal(buildTraceItems(records.slice(0, 9)).latestStep, 'df -h');

  // 1. Codex
  assert.equal(isCommandTool(items[0].call), true);
  assert.equal(summarizeToolTitle(items[0].call, items[0].result), 'git -C D:/company status --short');
  assert.deepEqual(summarizeToolStatus(items[0].call, items[0].result), { status: 'completed', label: '✓ 427ms' });
  assert.match(formatToolInput(items[0].call, items[0].result), /\[cwd: D:\\company\]/);
  assert.equal(formatToolOutput(items[0].result), 'M README.md');

  // 2. Claude
  assert.equal(isCommandTool(items[1].call), false);
  assert.equal(summarizeToolTitle(items[1].call, items[1].result), 'Read · src/app.js');
  assert.deepEqual(summarizeToolStatus(items[1].call, items[1].result), { status: 'completed', label: '✓ 完成' });
  assert.equal(formatToolOutput(items[1].result), 'file body');

  // 3. Agy failed
  assert.deepEqual(summarizeToolStatus(items[2].call, items[2].result), { status: 'failed', label: '✕ 失败' });

  // 4. OpenCode
  assert.equal(summarizeToolTitle(items[3].call, items[3].result), 'ls -la');
  assert.equal(formatToolOutput(items[3].result), 'total 8');

  // 5. Running
  assert.equal(summarizeToolTitle(items[4].call, items[4].result), 'df -h');
  assert.deepEqual(summarizeToolStatus(items[4].call, items[4].result), { status: 'running', label: '运行中…' });

  // 6. Thought merged
  assert.equal(items[5].kind, 'thought');
  assert.equal(items[5].text, '先检查磁盘空间');
});

test('buildTraceItems handles standalone tool_result and non-zero exit codes gracefully', () => {
  const { items, toolCallCount } = buildTraceItems([
    { id: 1, type: 'tool_result', payload: { id: 'orphan-1', command: 'rg foo', exitCode: 2, durationMs: 1500, aggregatedOutput: 'err' } },
  ]);
  assert.equal(toolCallCount, 1);
  assert.equal(items.length, 1);
  assert.equal(summarizeToolTitle(items[0].call, items[0].result), 'rg foo');
  assert.deepEqual(summarizeToolStatus(items[0].call, items[0].result), { status: 'failed', label: '✕ 退出 2 · 1.5s' });
});

test('buildTurnTimeline preserves true chronological interleaving across commentary, tool batches, and steers', () => {
  const records = [
    { id: 1, type: 'text', payload: { itemId: 'msg-1', delta: true, text: '先检查 ' } },
    { id: 2, type: 'text', payload: { itemId: 'msg-1', delta: true, text: '212 修订版。' } },
    { id: 3, type: 'tool_call', payload: { id: 'exec-1', type: 'commandExecution', command: 'ls /work' } },
    { id: 4, type: 'tool_result', payload: { id: 'exec-1', type: 'commandExecution', exitCode: 0, durationMs: 250, aggregatedOutput: 'ok' } },
    { id: 5, type: 'text', payload: { itemId: 'msg-2', delta: true, text: '发现三处兼容问题，继续修正。' } },
    { id: 6, type: 'steer', payload: { text: '顺便看下 Redis 文件名' } },
    { id: 7, type: 'tool_call', payload: { id: 'exec-2', type: 'commandExecution', command: 'find /backup' } },
  ];

  // While running: earlier batch is auto-collapsed (isActive=false), trailing batch is active (isActive=true).
  const live = buildTurnTimeline(records, { status: 'running' });
  assert.deepEqual(live.blocks.map(b => b.kind), ['text', 'trace', 'text', 'steer', 'trace']);
  assert.equal(live.blocks[0].text, '先检查 212 修订版。');
  assert.equal(live.blocks[1].isActive, false);
  assert.equal(live.blocks[1].toolCallCount, 1);
  assert.equal(live.blocks[1].durationMs, 250);
  assert.equal(live.blocks[2].text, '发现三处兼容问题，继续修正。');
  assert.equal(live.blocks[4].isActive, true);
  assert.equal(live.totalToolCalls, 2);
  assert.equal(live.latestStep, 'find /backup');

  // Once completed with final text covering streamed messages, no duplication and last text is marked isFinal.
  const doneRecords = [
    ...records,
    { id: 8, type: 'tool_result', payload: { id: 'exec-2', type: 'commandExecution', exitCode: 0, durationMs: 400, aggregatedOutput: 'done' } },
    { id: 9, type: 'text', payload: { itemId: 'msg-3', delta: true, text: '全部验收通过。' } },
  ];
  const done = buildTurnTimeline(doneRecords, {
    status: 'completed',
    finalText: '先检查 212 修订版。\n\n发现三处兼容问题，继续修正。\n\n全部验收通过。',
  });
  assert.deepEqual(done.blocks.map(b => b.kind), ['text', 'trace', 'text', 'steer', 'trace', 'text']);
  assert.equal(done.blocks[1].isActive, false);
  assert.equal(done.blocks[4].isActive, false);
  assert.equal(done.blocks[0].isFinal, false);
  assert.equal(done.blocks[5].isFinal, true);
  assert.equal(done.blocks[5].text, '全部验收通过。');
});

test('buildTurnTimeline splits Agy ACP text chunks sharing one itemId when tool calls intervene', () => {
  const records = [
    { id: 1, type: 'text', payload: { itemId: 'acp-msg-1', delta: true, text: '我先查一下日志。' } },
    { id: 2, type: 'tool_call', payload: { toolCallId: 't1', tool_name: 'read_file' } },
    { id: 3, type: 'tool_result', payload: { toolCallId: 't1', status: 'completed', output: 'ok' } },
    { id: 4, type: 'text', payload: { itemId: 'acp-msg-1', delta: true, text: '查完了，没有异常。' } },
  ];
  const tl = buildTurnTimeline(records, { status: 'completed', finalText: '我先查一下日志。查完了，没有异常。' });
  assert.deepEqual(tl.blocks.map(b => b.kind), ['text', 'trace', 'text']);
  assert.equal(tl.blocks[0].text, '我先查一下日志。');
  assert.equal(tl.blocks[2].text, '查完了，没有异常。');
  assert.equal(tl.blocks[2].isFinal, true);
});

test('extractRunDiagnostics hides recovered non-fatal reconnects and surfaces only live retries or fatal errors', () => {
  const reconnecting = [
    { id: 1, type: 'text', payload: { text: '正在核对' } },
    { id: 2, type: 'error', payload: { message: 'Reconnecting... 1/5', fatal: false } },
  ];
  const live = extractRunDiagnostics(reconnecting, 'running');
  assert.equal(live.failures.size, 0);
  assert.equal(live.activeRetryNotice, 'Reconnecting... 1/5');

  const recovered = [
    ...reconnecting,
    { id: 3, type: 'text', payload: { text: '已恢复并完成' } },
  ];
  const liveRecovered = extractRunDiagnostics(recovered, 'running');
  assert.equal(liveRecovered.failures.size, 0);
  assert.equal(liveRecovered.activeRetryNotice, null);

  const completed = extractRunDiagnostics(reconnecting, 'completed');
  assert.equal(completed.failures.size, 0);
  assert.equal(completed.activeRetryNotice, null);

  const fatal = extractRunDiagnostics([
    ...reconnecting,
    { id: 3, type: 'error', payload: { message: 'stream disconnected before completion', fatal: true } },
  ], 'failed');
  assert.deepEqual([...fatal.failures], ['stream disconnected before completion']);
  assert.equal(fatal.activeRetryNotice, null);
});

test('resolveRunStatus never regresses a completed or running run back to stale queued events', () => {
  const staleQueued = [{ id: 1, seq: 1, type: 'status', payload: { status: 'queued' } }];
  assert.equal(isTerminalRunStatus('completed'), true);
  assert.equal(isTerminalRunStatus('queued'), false);
  assert.equal(resolveRunStatus({ status: 'completed' }, staleQueued), 'completed');
  assert.equal(resolveRunStatus({ status: 'failed' }, staleQueued), 'failed');
  assert.equal(resolveRunStatus({ status: 'running' }, staleQueued), 'running');
  assert.equal(resolveRunStatus({ status: 'queued' }, [
    ...staleQueued,
    { id: 2, seq: 2, type: 'status', payload: { status: 'running' } },
  ]), 'running');
  assert.equal(resolveRunStatus({ status: 'running' }, [
    ...staleQueued,
    { id: 3, seq: 3, type: 'status', payload: { status: 'completed' } },
  ]), 'completed');
});

test('formatTabStatus prioritizes pending approvals, errors, running, and unseen completions', () => {
  assert.deepEqual(formatTabStatus({}), { title: 'OrgDeck · 待命', badgeColor: null });
  assert.deepEqual(formatTabStatus({ unseenCompleted: 1 }), { title: '[已完成] OrgDeck', badgeColor: '#38bdf8' });
  assert.deepEqual(formatTabStatus({ unseenCompleted: 3 }), { title: '[已完成 3] OrgDeck', badgeColor: '#38bdf8' });
  assert.deepEqual(formatTabStatus({ running: 2, unseenCompleted: 1 }), { title: '[运行中 2] OrgDeck', badgeColor: '#10b981' });
  assert.deepEqual(formatTabStatus({ errors: 1, running: 1 }), { title: '[异常 1 · 运行中 1] OrgDeck', badgeColor: '#f43f5e' });
  assert.deepEqual(formatTabStatus({ pending: 2, errors: 1, running: 1 }), {
    title: '[待审批 2 · 异常 1 · 运行中 1] OrgDeck',
    badgeColor: '#f59e0b',
  });
});

test('formatTokens scales cleanly across raw, k, M, B, and T without 1000-unit overflow', () => {
  assert.equal(formatTokens(0), '');
  assert.equal(formatTokens(-10), '');
  assert.equal(formatTokens(999), '999');
  assert.equal(formatTokens(1_000), '1k');
  assert.equal(formatTokens(1_250), '1.3k');
  assert.equal(formatTokens(100_000), '100k');
  assert.equal(formatTokens(999_499), '999k');
  assert.equal(formatTokens(999_500), '1M');
  assert.equal(formatTokens(1_048_576), '1.05M');
  assert.equal(formatTokens(712_050_000), '712.05M');
  assert.equal(formatTokens(999_995_000), '1B');
  assert.equal(formatTokens(4_585_240_000), '4.59B');
  assert.equal(formatTokens(10_000_000_000), '10B');
  assert.equal(formatTokens(999_995_000_000), '1T');
  assert.equal(formatTokens(1_250_000_000_000), '1.25T');
});
