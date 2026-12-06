import assert from 'node:assert/strict';
import test from 'node:test';
import { extractLocalFileLinks, renderMarkdown } from '../src/public/markdown.js';

function fakeDom() {
  const mkNode = (tag, text = '') => {
    const node = {
      tag,
      className: '',
      textContent: text,
      children: [],
      append(...items) { this.children.push(...items); },
    };
    return node;
  };
  return {
    createElement: tag => mkNode(tag),
    createTextNode: text => mkNode('#text', text),
  };
}

test('renderMarkdown never infinite-loops on partial streaming lines or fenced info strings', t => {
  const prevDocument = globalThis.document;
  globalThis.document = fakeDom();
  t.after(() => { globalThis.document = prevDocument; });

  const traps = [
    '正文结束。\n  - ',
    '- ',
    '* ',
    '1. ',
    '## ',
    '###### ',
    '```ts title="app.ts"\nconst x = 1;\n```',
    '```json // comment\n{"a": 1}',
    'a | b\n' + ' '.repeat(5000) + '---x',
    '原则：**未闭合加粗\n  - \n### \n> ',
  ];

  for (const sample of traps) {
    const start = Date.now();
    const out = renderMarkdown(sample);
    assert.ok(Date.now() - start < 500, 'took too long on: ' + JSON.stringify(sample.slice(0, 40)));
    assert.equal(out.tag, 'div');
    assert.ok(out.children.length > 0 && out.children.length < 20);
  }
});

test('renderMarkdown preserves ordered list numbering across nested sub-lists and split blocks', t => {
  const prevDocument = globalThis.document;
  globalThis.document = fakeDom();
  t.after(() => { globalThis.document = prevDocument; });

  const nestedMd = [
    '1. 止损排障',
    '   - 查空间',
    '   - 查账单',
    '2. 切管策略',
    '   - 日报',
    '3. 商业事项',
    '   - 续订',
  ].join('\n');
  const nested = renderMarkdown(nestedMd);
  assert.equal(nested.children.length, 1);
  assert.equal(nested.children[0].tag, 'ol');
  assert.equal(nested.children[0].children.length, 3);
  assert.equal(nested.children[0].children[0].children.at(-1).tag, 'ul');
  assert.equal(nested.children[0].children[0].children.at(-1).children.length, 2);

  const splitMd = [
    '1. 第一步',
    '- 未缩进子项',
    '2. 第二步',
    '- 未缩进子项2',
    '3. 第三步',
  ].join('\n');
  const split = renderMarkdown(splitMd);
  const ols = split.children.filter(c => c.tag === 'ol');
  assert.equal(ols.length, 3);
  assert.equal(ols[0].start, undefined);
  assert.equal(ols[1].start, 2);
  assert.equal(ols[2].start, 3);

  const contMd = ['7. 第一步', '   补充说明', '8. 第二步'].join('\n');
  const cont = renderMarkdown(contMd);
  assert.equal(cont.children.length, 1);
  assert.equal(cont.children[0].tag, 'ol');
  assert.equal(cont.children[0].start, 7);
  assert.equal(cont.children[0].children.length, 2);
});

test('renderMarkdown handles inline escapes, nested ticks, parens URLs, multi-fences and escaped-pipe tables', t => {
  const prevDocument = globalThis.document;
  globalThis.document = fakeDom();
  t.after(() => { globalThis.document = prevDocument; });

  const textOf = node => (node.textContent || '') + (node.children || []).map(textOf).join('');

  // Inline escapes, triple emphasis, double backticks, parenthesized URL, blocked javascript: URL.
  const inline = renderMarkdown('***重点*** \\*原样\\* ``a ` b`` [ref](https://example.com/a_(b)_c) [bad](javascript:alert(1))');
  const p = inline.children[0];
  assert.equal(p.children[0].tag, 'strong');
  assert.equal(p.children[0].children[0].tag, 'em');
  assert.equal(textOf(p.children[0]), '重点');
  assert.ok(p.children.some(c => c.tag === '#text' && c.textContent.includes('*原样*')));
  assert.ok(p.children.some(c => c.tag === 'code' && c.textContent === 'a ` b'));
  const link = p.children.find(c => c.tag === 'a');
  assert.equal(link.href, 'https://example.com/a_(b)_c');
  assert.equal(p.children.filter(c => c.tag === 'a').length, 1);

  // 4-backtick fence containing 3-backtick fence, plus tilde fence.
  const fences = renderMarkdown('````md\n```js\n1\n```\n````\n\n~~~py\nprint(1)\n~~~');
  assert.equal(fences.children.length, 2);
  assert.equal(fences.children[0].className, 'code-block');
  assert.ok(textOf(fences.children[0]).includes('```js'));
  assert.equal(fences.children[1].className, 'code-block');
  assert.ok(textOf(fences.children[1]).includes('print(1)'));

  // Escaped pipe in table header + mismatched row width + following heading not swallowed.
  const tableMd = [
    '| 路径 \\| 别名 | 状态 |',
    '| --- | --- |',
    '| A | B | C |',
    '| only-one |',
    '# 下一步 | 检查',
  ].join('\n');
  const doc = renderMarkdown(tableMd);
  assert.equal(doc.children.length, 2);
  assert.equal(doc.children[0].tag, 'table');
  const ths = doc.children[0].children[0].children[0].children;
  assert.equal(ths.length, 2);
  assert.equal(textOf(ths[0]), '路径 | 别名');
  const rows = doc.children[0].children[1].children;
  assert.equal(rows[0].children.length, 2);
  assert.equal(rows[1].children.length, 2);
  assert.equal(doc.children[1].tag, 'h1');
  assert.equal(textOf(doc.children[1]), '下一步 | 检查');
});

test('renderMarkdown converts file:/// links to download URLs and extractLocalFileLinks deduplicates deliverables', t => {
  const prevDocument = globalThis.document;
  globalThis.document = fakeDom();
  t.after(() => { globalThis.document = prevDocument; });

  const sample = [
    '👉 [成稿测试.docx](file:///D:/company/word-review/成稿测试.docx)',
    '补充参考：[代码](file:///D:/company/app.mjs#L10-L20) 与 `D:\\company\\word-review\\成稿测试.docx` 以及 `D:\\company\\out\\汇总.pdf`',
    '[拦截](javascript:alert(1))',
  ].join('\n');
  const rendered = renderMarkdown(sample);
  const links = [];
  const walk = node => {
    if (node.tag === 'a') links.push(node);
    for (const c of node.children ?? []) walk(c);
  };
  walk(rendered);
  assert.equal(links.length, 2);
  assert.equal(links[0].className, 'md-file-link');
  assert.equal(links[0].download, '成稿测试.docx');
  assert.equal(links[0].href, '/api/fs/file?path=' + encodeURIComponent('D:/company/word-review/成稿测试.docx') + '&download=1');
  assert.equal(links[1].href, '/api/fs/file?path=' + encodeURIComponent('D:/company/app.mjs') + '&download=1');

  const files = extractLocalFileLinks(sample);
  assert.deepEqual(files.map(f => f.name), ['成稿测试.docx', 'app.mjs', '汇总.pdf']);
  assert.equal(files[0].ext, '.docx');
  assert.equal(files[2].ext, '.pdf');
});
