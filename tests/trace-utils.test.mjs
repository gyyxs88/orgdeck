import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildTraceItems,
  formatToolInput,
  formatToolOutput,
  isCommandTool,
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
