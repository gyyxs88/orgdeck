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
