function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

const escapable = new Set(['\\', '`', '*', '_', '{', '}', '[', ']', '(', ')', '#', '+', '-', '.', '!', '|', '~']);
const imageExts = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
const deliverableExts = new Set([
  '.docx', '.doc', '.pdf', '.xlsx', '.xls', '.pptx', '.ppt', '.csv', '.tsv',
  '.zip', '.7z', '.gz', '.tar', '.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg',
  '.md', '.txt', '.html', '.json', '.xml', '.mp3', '.wav', '.mp4',
]);

export function normalizeLocalFileHref(rawHref) {
  if (typeof rawHref !== 'string') return null;
  let trimmed = rawHref.trim();
  if (!trimmed) return null;
  let pathStr = null;
  if (/^file:\/\/\//i.test(trimmed)) {
    const noHash = trimmed.replace(/#.*$/, '');
    let stripped = noHash.replace(/^file:\/\/\//i, '');
    try { stripped = decodeURIComponent(stripped); } catch { /* keep raw */ }
    pathStr = /^[a-zA-Z]:/.test(stripped) ? stripped : '/' + stripped;
  } else if (/^[a-zA-Z]:[\\/]/.test(trimmed)) {
    pathStr = trimmed.replace(/#.*$/, '');
  }
  if (!pathStr || /[\0\r\n]/.test(pathStr)) return null;
  const parts = pathStr.split(/[/\\]/).filter(Boolean);
  const name = parts.at(-1);
  if (!name || !name.includes('.')) return null;
  const dotIdx = name.lastIndexOf('.');
  const ext = dotIdx > 0 ? name.slice(dotIdx).toLowerCase() : '';
  const folder = parts.length > 1 ? parts.slice(-3, -1).join('/') : '';
  return {
    path: pathStr,
    name,
    ext,
    folder,
    isImage: imageExts.has(ext),
    downloadUrl: '/api/fs/file?path=' + encodeURIComponent(pathStr) + '&download=1',
    previewUrl: '/api/fs/file?path=' + encodeURIComponent(pathStr),
  };
}

export function extractLocalFileLinks(text) {
  if (typeof text !== 'string' || !text) return [];
  const found = [];
  const seen = new Set();
  const add = raw => {
    const info = normalizeLocalFileHref(raw);
    if (!info) return;
    const key = /^[a-zA-Z]:/.test(info.path) ? info.path.replaceAll('\\', '/').toLowerCase() : info.path;
    if (seen.has(key)) return;
    seen.add(key);
    found.push(info);
  };
  // 1. Markdown [label](file:///...) links (allow spaces inside file URLs)
  for (const m of text.matchAll(/\[[^\]]*\]\((file:\/\/\/[^)\r\n]+)\)/gi)) add(m[1]);
  // 2. Bare file:/// URLs
  for (const m of text.matchAll(/(?:^|[\s(])(file:\/\/\/[^\s<>)\r\n]+)/gi)) add(m[1]);
  // 3. Inline code Windows absolute deliverable paths like `D:\company\...\report.docx`
  for (const m of text.matchAll(/`([a-zA-Z]:[\\/][^`\r\n]+)`/g)) {
    const info = normalizeLocalFileHref(m[1]);
    if (info && deliverableExts.has(info.ext)) add(m[1]);
  }
  return found;
}

function findClosingDelimiter(text, from, delim) {
  for (let i = from; i <= text.length - delim.length; i++) {
    if (text[i] === '\\' && i + 1 < text.length) { i++; continue; }
    if (text[i] === '`') {
      let ticks = 0;
      while (i + ticks < text.length && text[i + ticks] === '`') ticks++;
      const close = text.indexOf('`'.repeat(ticks), i + ticks);
      if (close >= 0) { i = close + ticks - 1; continue; }
      i += ticks - 1;
      continue;
    }
    if (text.startsWith(delim, i)) {
      // Avoid matching a longer run of '*' as a shorter delimiter (e.g. '**' inside '***').
      if (delim[0] === '*' && text[i + delim.length] === '*') continue;
      return i;
    }
  }
  return -1;
}

function parseLink(text, start) {
  let i = start + 1;
  let bracketDepth = 1;
  while (i < text.length && bracketDepth > 0) {
    if (text[i] === '\\' && i + 1 < text.length) { i += 2; continue; }
    if (text[i] === '[') bracketDepth++;
    else if (text[i] === ']') bracketDepth--;
    i++;
  }
  if (bracketDepth !== 0 || text[i] !== '(') return null;
  const label = text.slice(start + 1, i - 1);
  let j = i + 1;
  let parenDepth = 1;
  const isFileScheme = /^file:\/\/\//i.test(text.slice(j, j + 10));
  while (j < text.length && parenDepth > 0) {
    if (text[j] === '\\' && j + 1 < text.length) { j += 2; continue; }
    if (isFileScheme ? /[\r\n]/.test(text[j]) : /\s/.test(text[j])) return null;
    if (text[j] === '(') parenDepth++;
    else if (text[j] === ')') parenDepth--;
    j++;
  }
  if (parenDepth !== 0) return null;
  const href = text.slice(i + 1, j - 1);
  if (/^https?:\/\/\S+$/i.test(href)) return { label, href, end: j };
  if (isFileScheme) {
    const file = normalizeLocalFileHref(href);
    if (file) return { label, href: file.downloadUrl, file, end: j };
  }
  return null;
}

function appendInline(parent, text) {
  let buf = '';
  const flush = () => {
    if (buf) {
      parent.append(document.createTextNode(buf));
      buf = '';
    }
  };
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < text.length && escapable.has(text[i + 1])) {
      buf += text[i + 1];
      i += 2;
      continue;
    }
    if (ch === '`') {
      let ticks = 0;
      while (i + ticks < text.length && text[i + ticks] === '`') ticks++;
      const marker = '`'.repeat(ticks);
      let search = i + ticks;
      let close = -1;
      while (search < text.length) {
        const idx = text.indexOf(marker, search);
        if (idx < 0) break;
        const beforeOk = idx === i + ticks || text[idx - 1] !== '`';
        const afterOk = idx + ticks === text.length || text[idx + ticks] !== '`';
        if (beforeOk && afterOk) { close = idx; break; }
        search = idx + 1;
      }
      if (close >= 0) {
        flush();
        let codeText = text.slice(i + ticks, close);
        if (codeText.length >= 2 && codeText.startsWith(' ') && codeText.endsWith(' ') && codeText.trim()) {
          codeText = codeText.slice(1, -1);
        }
        parent.append(el('code', '', codeText));
        i = close + ticks;
        continue;
      }
      buf += marker;
      i += ticks;
      continue;
    }
    if (ch === '[') {
      const link = parseLink(text, i);
      if (link) {
        flush();
        const a = el('a', link.file ? 'md-file-link' : '');
        a.href = link.href;
        if (link.file) {
          a.download = link.file.name;
          a.title = '点击下载：' + link.file.path;
        } else {
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
        }
        appendInline(a, link.label);
        parent.append(a);
        i = link.end;
        continue;
      }
    }
    if (ch === '*') {
      const delim = text.startsWith('***', i) ? '***' : text.startsWith('**', i) ? '**' : '*';
      const close = findClosingDelimiter(text, i + delim.length, delim);
      if (close > i + delim.length) {
        flush();
        const inner = text.slice(i + delim.length, close);
        if (delim === '***') {
          const strong = el('strong');
          const em = el('em');
          appendInline(em, inner);
          strong.append(em);
          parent.append(strong);
        } else {
          const node = el(delim === '**' ? 'strong' : 'em');
          appendInline(node, inner);
          parent.append(node);
        }
        i = close + delim.length;
        continue;
      }
    }
    buf += ch;
    i++;
  }
  flush();
}

function buildCodeBlock(lang, code) {
  const wrap = el('div', 'code-block');
  const head = el('div', 'code-head');
  head.append(el('span', '', lang || 'code'));
  const copy = el('button', 'code-copy', '复制');
  copy.type = 'button';
  copy.onclick = async () => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable');
      await navigator.clipboard.writeText(code);
      copy.textContent = '已复制';
    } catch {
      copy.textContent = '复制失败';
    }
    setTimeout(() => { copy.textContent = '复制'; }, 1400);
  };
  head.append(copy);
  const pre = el('pre');
  pre.append(el('code', '', code));
  wrap.append(head, pre);
  return wrap;
}

const fenceStartRe = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const headingRe = /^ {0,3}(#{1,6})\s+(.*)$/;
const hrRe = /^ {0,3}(-{3,}|\*{3,}|_{3,})\s*$/;
const blockquoteRe = /^ {0,3}>\s?/;
const listItemRe = /^(\s*)([-*+]|\d+\.)\s+(.*)$/;

function isBlockStart(lines, i) {
  const line = lines[i];
  return fenceStartRe.test(line) || headingRe.test(line) || hrRe.test(line) ||
    blockquoteRe.test(line) || listItemRe.test(line) ||
    (line.includes('|') && i + 1 < lines.length && isTableSeparatorRow(line, lines[i + 1]));
}

function splitTableRow(row) {
  const trimmed = row.trim();
  const inner = trimmed.replace(/^\|/, '').replace(/(?<!\\)\|$/, '');
  const cells = [];
  let cur = '';
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === '\\' && inner[i + 1] === '|') {
      cur += '|';
      i++;
    } else if (inner[i] === '|') {
      cells.push(cur.trim());
      cur = '';
    } else {
      cur += inner[i];
    }
  }
  cells.push(cur.trim());
  return cells;
}

function isTableSeparatorRow(headerLine, sepLine) {
  const trimmed = sepLine.trim();
  if (!trimmed.includes('-') || !/^[\s|:-]+$/.test(trimmed)) return false;
  const headerCols = splitTableRow(headerLine);
  const sepCols = splitTableRow(sepLine);
  if (!headerCols.length || headerCols.length !== sepCols.length) return false;
  return sepCols.every(col => /^:?-{1,}:?$/.test(col));
}

function parseList(lines, startIndex) {
  const first = lines[startIndex].match(listItemRe);
  const baseIndent = first[1].length;
  const contentCol = first[1].length + first[2].length + 1;
  const ordered = /\d+\./.test(first[2]);
  const list = el(ordered ? 'ol' : 'ul');
  if (ordered) {
    const startNum = Number.parseInt(first[2], 10);
    if (Number.isFinite(startNum) && startNum !== 1) list.start = startNum;
  }
  let i = startIndex;
  while (i < lines.length) {
    if (!lines[i].trim()) {
      let next = i + 1;
      while (next < lines.length && !lines[next].trim()) next++;
      const peek = next < lines.length ? lines[next].match(listItemRe) : null;
      if (peek && (peek[1].length > baseIndent || (peek[1].length === baseIndent && /\d+\./.test(peek[2]) === ordered))) {
        i = next;
        continue;
      }
      break;
    }
    const m = lines[i].match(listItemRe);
    if (m) {
      const indent = m[1].length;
      const itemOrdered = /\d+\./.test(m[2]);
      if (indent < baseIndent) break;
      if (indent === baseIndent && itemOrdered !== ordered) break;
      if (indent > baseIndent) {
        const parentLi = list.lastElementChild ?? list.children?.[list.children.length - 1];
        if (!parentLi) break;
        const nested = parseList(lines, i);
        parentLi.append(nested.node);
        i = nested.nextIndex;
        continue;
      }
      const li = el('li');
      appendInline(li, m[3]);
      list.append(li);
      i++;
      continue;
    }
    // Indented continuation line inside the current list item.
    const leadingSpaces = lines[i].match(/^(\s*)/)[1].length;
    const parentLi = list.lastElementChild ?? list.children?.[list.children.length - 1];
    if (parentLi && leadingSpaces >= Math.min(contentCol, baseIndent + 2) && !isBlockStart(lines, i)) {
      parentLi.append(el('br'));
      appendInline(parentLi, lines[i].trim());
      i++;
      continue;
    }
    break;
  }
  return { node: list, nextIndex: i };
}

export function renderMarkdown(text) {
  const container = el('div', 'answer-card');
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n');
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }

    const fence = line.match(fenceStartRe);
    if (fence) {
      const fenceChar = fence[1][0];
      const fenceLen = fence[1].length;
      const lang = fence[2].trim();
      const closeRe = new RegExp('^ {0,3}' + fenceChar + '{' + fenceLen + ',}\\s*$');
      const buf = [];
      i++;
      while (i < lines.length && !closeRe.test(lines[i])) buf.push(lines[i++]);
      if (i < lines.length) i++;
      container.append(buildCodeBlock(lang, buf.join('\n')));
      continue;
    }

    if (hrRe.test(line)) {
      container.append(el('hr'));
      i++;
      continue;
    }

    const heading = line.match(headingRe);
    if (heading) {
      const h = el('h' + heading[1].length);
      appendInline(h, heading[2]);
      container.append(h);
      i++;
      continue;
    }

    if (blockquoteRe.test(line)) {
      const bq = el('blockquote');
      const parts = [];
      while (i < lines.length && blockquoteRe.test(lines[i])) parts.push(lines[i++].replace(blockquoteRe, ''));
      const p = el('p');
      parts.forEach((seg, idx) => {
        if (idx > 0) p.append(el('br'));
        appendInline(p, seg);
      });
      bq.append(p);
      container.append(bq);
      continue;
    }

    if (line.includes('|') && i + 1 < lines.length && isTableSeparatorRow(line, lines[i + 1])) {
      const headerCols = splitTableRow(line);
      const colCount = headerCols.length;
      const table = el('table');
      const thead = el('thead');
      const hr = el('tr');
      for (const cell of headerCols) {
        const th = el('th');
        appendInline(th, cell);
        hr.append(th);
      }
      thead.append(hr);
      table.append(thead);
      i += 2;
      const tbody = el('tbody');
      while (i < lines.length && lines[i].trim() && lines[i].includes('|') && !isBlockStart(lines, i)) {
        const cells = splitTableRow(lines[i++]);
        const tr = el('tr');
        for (let c = 0; c < colCount; c++) {
          const td = el('td');
          appendInline(td, cells[c] ?? '');
          tr.append(td);
        }
        tbody.append(tr);
      }
      table.append(tbody);
      container.append(table);
      continue;
    }

    if (listItemRe.test(line)) {
      const parsed = parseList(lines, i);
      container.append(parsed.node);
      i = parsed.nextIndex;
      continue;
    }

    if (/^(?: {4}|\t)/.test(line)) {
      const buf = [];
      while (i < lines.length && (/^(?: {4}|\t)/.test(lines[i]) || (!lines[i].trim() && i + 1 < lines.length && /^(?: {4}|\t)/.test(lines[i + 1])))) {
        buf.push(lines[i++].replace(/^(?: {4}|\t)/, ''));
      }
      container.append(buildCodeBlock('code', buf.join('\n')));
      continue;
    }

    const para = [];
    do {
      para.push(lines[i++]);
    } while (i < lines.length && lines[i].trim() && !isBlockStart(lines, i));
    const p = el('p');
    para.forEach((seg, idx) => {
      if (idx > 0) p.append(el('br'));
      appendInline(p, seg);
    });
    container.append(p);
  }
  return container;
}
