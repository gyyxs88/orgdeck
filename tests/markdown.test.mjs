import assert from 'node:assert/strict';
import test from 'node:test';
import { renderMarkdown } from '../src/public/markdown.js';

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
});
