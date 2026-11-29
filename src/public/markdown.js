function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function appendInline(parent, text) {
  const pattern = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\))/g;
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index > last) parent.append(document.createTextNode(text.slice(last, match.index)));
    const token = match[0];
    if (token.startsWith('`')) {
      parent.append(el('code', '', token.slice(1, -1)));
    } else if (token.startsWith('**')) {
      const strong = el('strong');
      appendInline(strong, token.slice(2, -2));
      parent.append(strong);
    } else if (token.startsWith('*')) {
      const em = el('em');
      appendInline(em, token.slice(1, -1));
      parent.append(em);
    } else if (match[2] && match[3]) {
      const link = el('a', '', match[2]);
      link.href = match[3];
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      parent.append(link);
    }
    last = match.index + token.length;
  }
  if (last < text.length) parent.append(document.createTextNode(text.slice(last)));
}

function buildCodeBlock(lang, code) {
  const wrap = el('div', 'code-block');
  const head = el('div', 'code-head');
  head.append(el('span', '', lang || 'code'));
  const copy = el('button', 'code-copy', '复制');
  copy.type = 'button';
  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(code);
      copy.textContent = '已复制';
      setTimeout(() => { copy.textContent = '复制'; }, 1400);
    } catch { /* ignore */ }
  };
  head.append(copy);
  const pre = el('pre');
  pre.append(el('code', '', code));
  wrap.append(head, pre);
  return wrap;
}

const listItemRe = /^(\s*)([-*+]|\d+\.)\s+(.*)$/;

function parseList(lines, startIndex) {
  const first = lines[startIndex].match(listItemRe);
  const baseIndent = first[1].length;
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
      if (peek && peek[1].length === baseIndent && /\d+\./.test(peek[2]) === ordered) {
        i = next;
        continue;
      }
      break;
    }
    const m = lines[i].match(listItemRe);
    if (!m) break;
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
  }
  return { node: list, nextIndex: i };
}

function isTableSeparator(line) {
  const trimmed = line.trim();
  return trimmed.includes('-') && /^[\s|:-]+$/.test(trimmed);
}

export function renderMarkdown(text) {
  const container = el('div', 'answer-card');
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n');
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }

    const fence = line.match(/^```(.*)$/);
    if (fence) {
      const lang = fence[1].trim();
      const buf = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) buf.push(lines[i++]);
      if (i < lines.length) i++;
      container.append(buildCodeBlock(lang, buf.join('\n')));
      continue;
    }

    if (/^(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      container.append(el('hr'));
      i++;
      continue;
    }

    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      const h = el('h' + heading[1].length);
      appendInline(h, heading[2]);
      container.append(h);
      i++;
      continue;
    }

    if (/^>\s?/.test(line)) {
      const bq = el('blockquote');
      const parts = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) parts.push(lines[i++].replace(/^>\s?/, ''));
      const p = el('p');
      appendInline(p, parts.join('\n'));
      bq.append(p);
      container.append(bq);
      continue;
    }

    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const parseRow = row => row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
      const table = el('table');
      const thead = el('thead');
      const hr = el('tr');
      for (const cell of parseRow(line)) {
        const th = el('th');
        appendInline(th, cell);
        hr.append(th);
      }
      thead.append(hr);
      table.append(thead);
      i += 2;
      const tbody = el('tbody');
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        const tr = el('tr');
        for (const cell of parseRow(lines[i++])) {
          const td = el('td');
          appendInline(td, cell);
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

    const para = [];
    do {
      para.push(lines[i++]);
    } while (
      i < lines.length &&
      lines[i].trim() &&
      !/^```/.test(lines[i]) &&
      !/^#{1,6}\s+/.test(lines[i]) &&
      !/^>\s?/.test(lines[i]) &&
      !/^\s*([-*+]|\d+\.)\s+/.test(lines[i]) &&
      !/^(-{3,}|\*{3,}|_{3,})\s*$/.test(lines[i]) &&
      !(lines[i].includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
    );
    const p = el('p');
    para.forEach((seg, idx) => {
      if (idx > 0) p.append(el('br'));
      appendInline(p, seg);
    });
    container.append(p);
  }
  return container;
}
