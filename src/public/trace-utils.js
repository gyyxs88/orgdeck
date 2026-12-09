function firstLine(text) {
  if (typeof text !== 'string') return '';
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return '';
}

function stripShellWrapper(command) {
  let cmd = String(command ?? '').trim();
  if (!cmd) return '';
  // Strip outer pwsh/powershell/cmd/bash invocation prefixes so the actual command is visible first.
  const wrapped = cmd.match(/^(?:"[^"]*(?:pwsh|powershell|cmd|bash|sh)(?:\.exe)?"|(?:pwsh|powershell|cmd|bash|sh)(?:\.exe)?)\s+(?:-[A-Za-z]+\s+)*(?:-Command|-c|\/c)\s+([\s\S]+)$/i);
  if (wrapped) {
    cmd = wrapped[1].trim();
    if ((cmd.startsWith('"') && cmd.endsWith('"')) || (cmd.startsWith("'") && cmd.endsWith("'"))) {
      cmd = cmd.slice(1, -1).trim();
    }
  }
  return firstLine(cmd).replace(/\s+/g, ' ');
}

function truncate(text, maxLen) {
  const s = String(text ?? '');
  return s.length > maxLen ? s.slice(0, Math.max(1, maxLen - 1)) + '…' : s;
}

export function toolTraceKey(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const key = payload.tool_use_id ?? payload.toolCallId ?? payload.callID ?? payload.call_id ?? payload.id ?? null;
  return key != null && String(key).trim() ? String(key) : null;
}

export function isCommandTool(payload) {
  if (!payload || typeof payload !== 'object') return false;
  if (payload.type === 'commandExecution' || typeof payload.command === 'string') return true;
  const name = String(payload.tool_name ?? payload.name ?? payload.tool ?? '').toLowerCase();
  return ['bash', 'shell', 'exec', 'run_command', 'commandexecution', 'terminal'].includes(name);
}

export function summarizeToolTitle(callPayload, resultPayload = null, maxLen = 88) {
  const primary = resultPayload ?? callPayload ?? {};
  const fallback = callPayload ?? {};
  const actionCmd = primary.commandActions?.[0]?.command ?? fallback.commandActions?.[0]?.command;
  if (typeof actionCmd === 'string' && actionCmd.trim()) {
    return truncate(firstLine(actionCmd).replace(/\s+/g, ' '), maxLen);
  }
  const rawCmd = primary.command ?? fallback.command ?? fallback.input?.command ?? primary.state?.input?.command;
  if (typeof rawCmd === 'string' && rawCmd.trim()) {
    return truncate(stripShellWrapper(rawCmd), maxLen);
  }
  const toolName = fallback.tool_name ?? primary.tool_name ?? fallback.name ?? fallback.tool ??
    primary.tool ?? fallback.tool_name_or_id ?? fallback.title ?? primary.title ?? fallback.type ?? primary.type ?? '工具';
  const input = fallback.input ?? primary.state?.input ?? fallback.arguments ?? null;
  const argHint = input && typeof input === 'object'
    ? (input.file_path ?? input.path ?? input.target_file ?? input.pattern ?? input.query ?? input.url ?? input.name ?? '')
    : '';
  const combined = argHint ? `${toolName} · ${firstLine(String(argHint))}` : String(toolName);
  return truncate(combined, maxLen);
}

export function formatShortDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec < 10 ? sec.toFixed(1) : Math.round(sec)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return `${m}m${s}s`;
}

export function summarizeToolStatus(callPayload, resultPayload) {
  if (!resultPayload) return { status: 'running', label: '运行中…' };
  const exitCode = Number.isFinite(resultPayload.exitCode) ? resultPayload.exitCode : null;
  const failed = resultPayload.is_error === true ||
    resultPayload.status === 'failed' ||
    resultPayload.status === 'error' ||
    resultPayload.state?.status === 'error' ||
    (exitCode !== null && exitCode !== 0);
  const durationMs = Number.isFinite(resultPayload.durationMs)
    ? resultPayload.durationMs
    : (Number.isFinite(resultPayload.completedAtMs) && Number.isFinite(resultPayload.startedAtMs)
        ? resultPayload.completedAtMs - resultPayload.startedAtMs
        : null);
  const dur = formatShortDuration(durationMs);
  if (failed) {
    const codeText = exitCode !== null && exitCode !== 0 ? `退出 ${exitCode}` : '失败';
    return { status: 'failed', label: dur ? `✕ ${codeText} · ${dur}` : `✕ ${codeText}` };
  }
  return { status: 'completed', label: dur ? `✓ ${dur}` : '✓ 完成' };
}

export function formatToolInput(callPayload, resultPayload) {
  const src = callPayload ?? resultPayload ?? {};
  const cmd = src.commandActions?.[0]?.command ?? src.command ?? src.input?.command ?? src.state?.input?.command;
  if (typeof cmd === 'string' && cmd.trim()) {
    const cwd = src.cwd ?? resultPayload?.cwd;
    return cwd ? `[cwd: ${cwd}]\n${cmd}` : cmd;
  }
  if (src.input !== undefined) {
    return typeof src.input === 'string' ? src.input : JSON.stringify(src.input, null, 2);
  }
  if (src.arguments !== undefined) {
    return typeof src.arguments === 'string' ? src.arguments : JSON.stringify(src.arguments, null, 2);
  }
  if (src.state?.input !== undefined) {
    return typeof src.state.input === 'string' ? src.state.input : JSON.stringify(src.state.input, null, 2);
  }
  return JSON.stringify(src, null, 2);
}

function formatBlobOrString(value) {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object' && typeof value.$orgdeck_blob === 'string') {
    const kb = Math.max(1, Math.round((value.raw_bytes ?? 0) / 1024));
    return `${value.preview ?? ''}\n…（大内容已压缩外置存储，原始约 ${kb} KB，hash: ${value.$orgdeck_blob.slice(0, 12)}）`;
  }
  return null;
}

export function findBlobRefs(value, out = []) {
  if (!value || typeof value !== 'object') return out;
  if (Array.isArray(value)) {
    for (const item of value) findBlobRefs(item, out);
    return out;
  }
  if (typeof value.$orgdeck_blob === 'string' && /^[0-9a-f]{64}$/.test(value.$orgdeck_blob)) {
    out.push({ hash: value.$orgdeck_blob, rawBytes: Number(value.raw_bytes ?? 0) });
    return out;
  }
  for (const v of Object.values(value)) findBlobRefs(v, out);
  return out;
}

export function formatToolOutput(resultPayload) {
  if (!resultPayload) return '';
  for (const candidate of [
    resultPayload.aggregatedOutput,
    resultPayload.state?.output,
    resultPayload.output,
    resultPayload.content,
    resultPayload.text,
  ]) {
    const formatted = formatBlobOrString(candidate);
    if (formatted !== null) return formatted.trim() || '(无输出)';
  }
  if (Array.isArray(resultPayload.content)) {
    const texts = resultPayload.content.map(block => {
      const direct = formatBlobOrString(block) ?? formatBlobOrString(block?.text);
      return direct !== null ? direct : JSON.stringify(block);
    });
    const joined = texts.join('\n').trim();
    return joined || '(无输出)';
  }
  return JSON.stringify(resultPayload, null, 2);
}

export function buildTraceItems(records) {
  const items = [];
  const thoughtByItem = new Map();
  const toolByKey = new Map();
  let toolCallCount = 0;
  let thoughtCount = 0;

  for (const event of records) {
    const payload = event.payload ?? {};
    if (event.type === 'thought') {
      if (payload.itemId && payload.delta) {
        let block = thoughtByItem.get(payload.itemId);
        if (!block) {
          thoughtCount++;
          block = { kind: 'thought', key: 'thought:' + payload.itemId, title: '实时推理过程', text: '' };
          thoughtByItem.set(payload.itemId, block);
          items.push(block);
        }
        block.text += formatBlobOrString(payload.text) ?? '';
        const preview = firstLine(block.text);
        if (preview) block.title = truncate(preview, 88);
      } else {
        thoughtCount++;
        const text = formatBlobOrString(payload.text) ?? (payload.tokens ? payload.tokens + ' tokens' : JSON.stringify(payload, null, 2));
        items.push({
          kind: 'thought',
          key: 'thought-ev:' + event.id,
          title: payload.tokens ? payload.tokens + ' tokens' : truncate(firstLine(text) || '推理思考', 88),
          text,
        });
      }
    } else if (event.type === 'tool_call') {
      toolCallCount++;
      const traceKey = toolTraceKey(payload);
      const item = {
        kind: 'tool',
        key: traceKey ? 'tool:' + traceKey : 'tool-ev:' + event.id,
        call: payload,
        result: null,
      };
      if (traceKey) toolByKey.set(traceKey, item);
      items.push(item);
    } else if (event.type === 'tool_result') {
      const traceKey = toolTraceKey(payload);
      const existing = traceKey ? toolByKey.get(traceKey) : null;
      if (existing) {
        existing.result = payload;
      } else {
        toolCallCount++;
        const item = {
          kind: 'tool',
          key: traceKey ? 'tool:' + traceKey : 'tool-ev:' + event.id,
          call: null,
          result: payload,
        };
        if (traceKey) toolByKey.set(traceKey, item);
        items.push(item);
      }
    }
  }

  let latestStep = '';
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item.kind === 'tool') {
      latestStep = summarizeToolTitle(item.call, item.result, 56);
      break;
    }
    if (item.kind === 'thought') {
      latestStep = item.title || '推理思考';
      break;
    }
  }

  return { items, toolCallCount, thoughtCount, latestStep };
}

function itemDurationMs(resultPayload) {
  if (!resultPayload) return 0;
  if (Number.isFinite(resultPayload.durationMs) && resultPayload.durationMs >= 0) return resultPayload.durationMs;
  if (Number.isFinite(resultPayload.completedAtMs) && Number.isFinite(resultPayload.startedAtMs)) {
    return Math.max(0, resultPayload.completedAtMs - resultPayload.startedAtMs);
  }
  return 0;
}

function normalizeCompactText(text) {
  return String(text ?? '').replace(/\s+/g, '');
}

export function buildTurnTimeline(records, { finalText = null, status = 'completed' } = {}) {
  const blocks = [];
  const textByItemId = new Map();
  const toolByKey = new Map();
  let traceBatchIndex = 0;
  let totalToolCalls = 0;
  let totalThoughts = 0;

  const ensureTraceBatch = () => {
    const last = blocks.at(-1);
    if (last?.kind === 'trace') return last;
    const batch = {
      kind: 'trace',
      index: traceBatchIndex++,
      items: [],
      toolCallCount: 0,
      thoughtCount: 0,
      thoughtByItem: new Map(),
    };
    blocks.push(batch);
    return batch;
  };

  for (const event of records) {
    const payload = event.payload ?? {};
    if (event.type === 'text') {
      const itemId = payload.itemId ?? null;
      const chunk = formatBlobOrString(payload.text) ?? '';
      if (itemId && !payload.delta && textByItemId.has(itemId)) {
        textByItemId.get(itemId).text = chunk;
        continue;
      }
      const last = blocks.at(-1);
      if (last?.kind === 'text' && last.itemId === itemId) {
        last.text = payload.delta || !itemId ? last.text + chunk : chunk;
      } else {
        const block = { kind: 'text', itemId, text: chunk, isFinal: false };
        blocks.push(block);
        if (itemId && !textByItemId.has(itemId)) textByItemId.set(itemId, block);
      }
    } else if (event.type === 'steer') {
      blocks.push({ kind: 'steer', payload });
    } else if (event.type === 'thought') {
      const batch = ensureTraceBatch();
      if (payload.itemId && payload.delta) {
        let item = batch.thoughtByItem.get(payload.itemId);
        if (!item) {
          batch.thoughtCount++;
          totalThoughts++;
          item = { kind: 'thought', key: `thought:${batch.index}:${payload.itemId}`, title: '实时推理过程', text: '' };
          batch.thoughtByItem.set(payload.itemId, item);
          batch.items.push(item);
        }
        item.text += formatBlobOrString(payload.text) ?? '';
        const preview = firstLine(item.text);
        if (preview) item.title = truncate(preview, 88);
      } else {
        batch.thoughtCount++;
        totalThoughts++;
        const text = formatBlobOrString(payload.text) ?? (payload.tokens ? payload.tokens + ' tokens' : JSON.stringify(payload, null, 2));
        batch.items.push({
          kind: 'thought',
          key: 'thought-ev:' + event.id,
          title: payload.tokens ? payload.tokens + ' tokens' : truncate(firstLine(text) || '推理思考', 88),
          text,
        });
      }
    } else if (event.type === 'tool_call') {
      const batch = ensureTraceBatch();
      batch.toolCallCount++;
      totalToolCalls++;
      const traceKey = toolTraceKey(payload);
      const item = {
        kind: 'tool',
        key: traceKey ? 'tool:' + traceKey : 'tool-ev:' + event.id,
        call: payload,
        result: null,
      };
      if (traceKey) toolByKey.set(traceKey, item);
      batch.items.push(item);
    } else if (event.type === 'tool_result') {
      const traceKey = toolTraceKey(payload);
      const existing = traceKey ? toolByKey.get(traceKey) : null;
      if (existing) {
        existing.result = payload;
      } else {
        const batch = ensureTraceBatch();
        batch.toolCallCount++;
        totalToolCalls++;
        const item = {
          kind: 'tool',
          key: traceKey ? 'tool:' + traceKey : 'tool-ev:' + event.id,
          call: null,
          result: payload,
        };
        if (traceKey) toolByKey.set(traceKey, item);
        batch.items.push(item);
      }
    }
  }

  const timeline = blocks.filter(b => b.kind !== 'text' || b.text.trim().length > 0);
  const textBlocks = timeline.filter(b => b.kind === 'text');
  const isTurnRunning = status === 'running' || status === 'queued';
  if (typeof finalText === 'string' && finalText.trim()) {
    if (!textBlocks.length) {
      timeline.push({ kind: 'text', itemId: null, text: finalText, isFinal: true });
    } else {
      const normFinal = normalizeCompactText(finalText);
      const normJoined = normalizeCompactText(textBlocks.map(b => b.text).join(' '));
      const covered = normJoined === normFinal || normJoined.includes(normFinal) || normFinal.includes(normJoined);
      if (!covered) {
        timeline.push({ kind: 'text', itemId: null, text: finalText, isFinal: true });
      } else if (!isTurnRunning) {
        textBlocks.at(-1).isFinal = true;
      }
    }
  } else if (!isTurnRunning && textBlocks.length) {
    textBlocks.at(-1).isFinal = true;
  }

  let latestStep = '';
  for (let i = 0; i < timeline.length; i++) {
    const block = timeline[i];
    if (block.kind !== 'trace') continue;
    let batchLatest = '';
    let durationMs = 0;
    let failedCount = 0;
    for (const item of block.items) {
      if (item.kind === 'tool') {
        batchLatest = summarizeToolTitle(item.call, item.result, 56);
        durationMs += itemDurationMs(item.result);
        if (summarizeToolStatus(item.call, item.result).status === 'failed') failedCount++;
      } else if (item.kind === 'thought') {
        batchLatest = item.title || '推理思考';
      }
    }
    block.latestStep = batchLatest;
    block.durationMs = durationMs;
    block.failedCount = failedCount;
    block.isActive = isTurnRunning && i === timeline.length - 1;
    delete block.thoughtByItem;
    if (batchLatest) latestStep = batchLatest;
  }

  return { blocks: timeline, totalToolCalls, totalThoughts, latestStep };
}

const transientReconnectPattern = /^Reconnecting\.\.\.\s*\d+\/\d+/i;

export function extractRunDiagnostics(records, status = 'completed') {
  const failures = new Set();
  let activeRetryNotice = null;
  for (const event of records) {
    if (event.type === 'error' && event.payload?.message) {
      const msg = String(event.payload.message).trim();
      if (!msg) continue;
      const isTransient = event.payload.fatal === false || transientReconnectPattern.test(msg);
      if (isTransient) {
        activeRetryNotice = msg;
      } else {
        failures.add(msg);
        activeRetryNotice = null;
      }
    } else if (['text', 'thought', 'tool_call', 'tool_result', 'final'].includes(event.type)) {
      activeRetryNotice = null;
    }
  }
  if (status !== 'running') activeRetryNotice = null;
  return { failures, activeRetryNotice };
}

const terminalRunStatuses = new Set(['completed', 'failed', 'stopped', 'rejected']);
const activeStatusRank = { pending_approval: 0, queued: 1, running: 2 };

export function isTerminalRunStatus(status) {
  return terminalRunStatuses.has(status);
}

export function resolveRunStatus(run, records = []) {
  const runStatus = run?.status ?? null;
  if (isTerminalRunStatus(runStatus)) return runStatus;
  const eventStatus = records.filter(e => e.type === 'status').at(-1)?.payload?.status ?? null;
  if (!eventStatus) return runStatus;
  if (isTerminalRunStatus(eventStatus)) return eventStatus;
  return (activeStatusRank[eventStatus] ?? -1) >= (activeStatusRank[runStatus] ?? -1) ? eventStatus : runStatus;
}

export function formatTabStatus({ pending = 0, errors = 0, running = 0, unseenCompleted = 0 } = {}) {
  const tags = [];
  if (pending > 0) tags.push(`待审批 ${pending}`);
  if (errors > 0) tags.push(`异常 ${errors}`);
  if (running > 0) tags.push(`运行中 ${running}`);
  if (!tags.length && unseenCompleted > 0) {
    tags.push(unseenCompleted > 1 ? `已完成 ${unseenCompleted}` : '已完成');
  }
  const title = tags.length ? `[${tags.join(' · ')}] OrgDeck` : 'OrgDeck · 待命';
  const badgeColor = pending > 0
    ? '#f59e0b'
    : (errors > 0 ? '#f43f5e' : (running > 0 ? '#10b981' : (unseenCompleted > 0 ? '#38bdf8' : null)));
  return { title, badgeColor };
}
