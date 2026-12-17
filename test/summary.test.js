'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const S = require('../backend/summary');

const meta = (title, desc = '', extra = {}) => ({ title, desc, words: 10, mtimeMs: Date.UTC(2026, 11, 1), h2: [], ...extra });

test('自動摘要：資料夾分層、README 排第一、自然排序、每篇都是連結', () => {
  const entries = new Map([
    ['README.md', meta('前言', '說明')],
    ['guide/10-config.md', meta('設定')],
    ['guide/2-install.md', meta('安裝', '支援 [macOS]', { h2: [{ t: '步驟', s: '步驟' }] })],
    ['guide/README.md', meta('指南', '章首')],
    ['api/my file (1).md', meta(null)],
    ['SUMMARY.md', meta('Summary')],
  ]);
  const { markdown, order } = S.buildSummary({ bookName: '我的文件', entries, includeHeadings: true, exclude: ['SUMMARY.md'] });
  assert.ok(S.isGenerated(markdown));
  assert.deepEqual(order, ['README.md', 'api/my file (1).md', 'guide/README.md', 'guide/2-install.md', 'guide/10-config.md']);
  const body = S.stripMarker(markdown);
  assert.match(body, /^# 我的文件\n\n> 5 篇/);
  assert.match(body, /- \[前言\]\(README\.md\) — 說明/);
  assert.match(body, /- \*\*\[guide\/\]\(guide\/README\.md\)\*\* — 章首/);
  assert.match(body, /  - \[安裝\]\(guide\/2-install\.md\) — 支援 \\\[macOS\\\]/);
  assert.match(body, /    - \[步驟\]\(guide\/2-install\.md#步驟\)/);
  assert.match(body, /\[my file \(1\)\]\(api\/my%20file%20%281%29\.md\)/);
  assert.ok(!body.includes('SUMMARY.md'));
});

test('手寫摘要：照原本的順序，附上未列入的文件', () => {
  const entries = new Map([['a.md', meta('A')], ['b.md', meta('B')], ['c/d.md', meta('D')], ['SUMMARY.md', meta('S')]]);
  const text = '# Summary\n\n[前言](b.md)\n\n- [A](./a.md#x)\n- [草稿]()\n- [外部](https://x.com)\n';
  assert.deepEqual(S.parseHandwritten(text), ['b.md', 'a.md']);
  const r = S.composeHandwritten({ text, entries });
  assert.deepEqual(r.order, ['b.md', 'a.md', 'c/d.md']);
  assert.match(r.markdown, /## 未列入摘要的文件/);
  assert.match(r.markdown, /\[D\]\(c\/d\.md\)/);
  assert.ok(!S.isGenerated(text));
});

test('空的書', () => {
  const { markdown, order } = S.buildSummary({ bookName: 'x', entries: new Map() });
  assert.deepEqual(order, []);
  assert.match(markdown, /還沒有 Markdown/);
});
