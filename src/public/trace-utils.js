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

export function formatToolOutput(resultPayload) {
  if (!resultPayload) return '';
  if (typeof resultPayload.aggregatedOutput === 'string') {
    return resultPayload.aggregatedOutput.trim() || '(无输出)';
  }
  if (typeof resultPayload.state?.output === 'string') {
    return resultPayload.state.output.trim() || '(无输出)';
  }
  if (typeof resultPayload.output === 'string') {
    return resultPayload.output.trim() || '(无输出)';
  }
  if (typeof resultPayload.content === 'string') {
    return resultPayload.content.trim() || '(无输出)';
  }
  if (Array.isArray(resultPayload.content)) {
    const texts = resultPayload.content.map(block => (typeof block === 'string' ? block : block?.text ?? JSON.stringify(block)));
    const joined = texts.join('\n').trim();
    return joined || '(无输出)';
  }
  if (typeof resultPayload.text === 'string') {
    return resultPayload.text.trim() || '(无输出)';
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
        block.text += payload.text ?? '';
        const preview = firstLine(block.text);
        if (preview) block.title = truncate(preview, 88);
      } else {
        thoughtCount++;
        const text = payload.text ?? (payload.tokens ? payload.tokens + ' tokens' : JSON.stringify(payload, null, 2));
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
