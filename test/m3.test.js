'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const MarkdownIt = require('markdown-it');
const R = require('../ui/md-render');
const S = require('../ui/search-core');
const { rewriteHref, planRename } = require('../backend/links');
const { parseFile } = require('../backend/book');
const E = require('../backend/export');

const mdr = R.create(MarkdownIt);

function makeBook(filesMap) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mdbook-m3-')));
  for (const [rel, text] of Object.entries(filesMap)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
  }
  return root;
}

async function bookOf(root) {
  const meta = new Map();
  const files = new Map();
  const walk = async (d) => {
    for (const e of fs.readdirSync(path.join(root, d), { withFileTypes: true })) {
      const rel = d ? `${d}/${e.name}` : e.name;
      if (e.isDirectory()) { await walk(rel); continue; }
      files.set(rel, { kind: rel.endsWith('.md') ? 'md' : 'image' });
      if (rel.endsWith('.md')) meta.set(rel, await parseFile(path.join(root, rel), fs.statSync(path.join(root, rel))));
    }
  };
  await walk('');
  return { root, meta, files };
}

const read = (root) => async (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('數學式：行內、區塊、math 程式碼區塊；金額與變數不算', () => {
  const r = (t) => mdr.render(t).trim();
  assert.match(r('質能 $E=mc^2$ 公式'), /<span class="math" data-tex="E=mc\^2">/);
  assert.match(r('$$\na+b\n$$'), /<div class="math-block" data-tex="a\+b">/);
  assert.match(r('$$ x $$'), /data-tex="x"/);
  assert.match(r('```math\n\\int x\n```'), /class="math-block"/);
  for (const t of ['價格 $5 或 $10，$HOME 與 $PATH', 'echo $A$B', 'a $ b $ c']) {
    assert.doesNotMatch(r(t), /class="math"/, t);
  }
  assert.match(r('$\\text{面積}=r^2$'), /class="math"/);
  assert.doesNotMatch(r('`$x$`'), /class="math"/);
  // Mermaid 保留成程式碼區塊（畫面延遲繪製）
  assert.match(r('```mermaid\ngraph TD; A-->B\n```'), /data-lang="mermaid"/);
});

test('連結位置：一般、圖片、參照式、<網址>；略過程式碼', () => {
  const t = 'a [x](b.md) ![i]( <img/c.png> "t")\n`[no](n.md)`\n[r]: ./d.md#h\n```\n[x](e.md)\n```\n';
  const hs = S.findLinkHrefs(t);
  assert.deepStrictEqual(hs.map((h) => h.href), ['b.md', 'img/c.png', './d.md#h']);
  for (const h of hs) assert.strictEqual(t.slice(h.offset, h.offset + h.href.length), h.href);
});

test('改寫連結：保留寫法（./、/、%20、錨點、file:///、資料夾）', () => {
  assert.strictEqual(rewriteHref('guide/install.md#步驟', 'README.md', 'docs/安裝 指南.md'), 'docs/安裝%20指南.md#步驟');
  assert.strictEqual(rewriteHref('./install.md', 'guide/config.md', 'guide/setup.md'), './setup.md');
  assert.strictEqual(rewriteHref('install.md', 'guide/x.md', 'guide/sub/install.md'), 'sub/install.md');
  assert.strictEqual(rewriteHref('../a.md', 'x/y.md', 'z/w/y2.md'.replace('y2.md', 'a.md')), '../z/w/a.md');
  assert.strictEqual(rewriteHref('/guide/install.md', 'x.md', 'g2/install.md'), '/g2/install.md');
  assert.strictEqual(rewriteHref('guide%20a/x.md', 'README.md', 'guide b/x.md'), 'guide%20b/x.md');
  assert.strictEqual(rewriteHref('file:///Users/me/book/a.md#h', 'R.md', 'b/a.md', { root: '/Users/me/book' }), 'file:///Users/me/book/b/a.md#h');
  assert.strictEqual(rewriteHref('guide/', 'README.md', 'docs', { dir: true }), 'docs/');
});

test('重新命名計畫：指向它的連結、移動後它自己的相對連結、資料夾', async () => {
  const root = makeBook({
    'README.md': '# 首頁\n\n[安裝](guide/install.md#系統需求) ![圖](guide/img/a.png) [其他](other.md)\n見 guide/install.md\n',
    'guide/install.md': '# 安裝\n\n## 系統需求\n\n[回首頁](../README.md) [設定](config.md) ![圖](img/a.png)\n',
    'guide/config.md': '# 設定\n\n[安裝](./install.md)\n',
    'guide/img/a.png': 'x',
    'other.md': '# 其他\n',
  });
  const book = await bookOf(root);
  // 檔案搬到另一層資料夾
  let p = await planRename(book, 'guide/install.md', 'docs/setup/install.md', read(root));
  const byRel = Object.fromEntries(p.files.map((f) => [f.rel, f.matches.map((m) => `${m.text}→${m.rep}`)]));
  assert.deepStrictEqual(byRel['README.md'], ['guide/install.md#系統需求→docs/setup/install.md#系統需求']);
  assert.deepStrictEqual(byRel['guide/config.md'], ['./install.md→../docs/setup/install.md']);
  assert.deepStrictEqual(byRel['guide/install.md'], ['../README.md→../../README.md', 'config.md→../../guide/config.md', 'img/a.png→../../guide/img/a.png']);
  assert.strictEqual(p.textRefs, 1); // 文字中的 guide/install.md
  // 資料夾改名：資料夾內彼此的相對連結不變
  p = await planRename(book, 'guide', 'manual', read(root));
  const m2 = Object.fromEntries(p.files.map((f) => [f.rel, f.matches.map((m) => m.rep)]));
  assert.deepStrictEqual(m2['README.md'], ['manual/install.md#系統需求', 'manual/img/a.png']);
  assert.strictEqual(m2['guide/install.md'], undefined);
  assert.strictEqual(m2['guide/config.md'], undefined);
  assert.strictEqual(p.files.find((f) => f.rel === 'README.md').newRel, 'README.md');
});

test('匯出 HTML：書中連結變成 PDF 內跳轉、標題 id 不重複、圖片相對書根目錄、程式碼上色、數學式、Mermaid 位置', async () => {
  const root = makeBook({
    'a.md': '# 第一篇\n\n## 小節\n\n[到第二篇](sub/b.md#細節) [本篇](#小節) [外部](https://example.com) [沒匯出](c.md)\n\n$x^2$\n\n```js\nconst a = 1;\n```\n',
    'sub/b.md': '前言沒有標題\n\n## 細節\n\n![圖](img/p.png)\n\n```mermaid\ngraph TD; A-->B\n```\n\n## 小節\n',
    'c.md': '# C\n',
  });
  const book = await bookOf(root);
  const r = await E.buildHtml(book, ['a.md', 'sub/b.md'], read(root), { title: '書', cover: true });
  assert.strictEqual(r.docs, 2);
  assert.match(r.html, /<a href="#d1-細節">/);
  assert.match(r.html, /<a href="#d0-小節">/);
  assert.match(r.html, /<a href="https:\/\/example.com">/);
  assert.match(r.html, /<a>沒匯出<\/a>/);
  assert.match(r.html, /id="d0-小節"/);
  assert.match(r.html, /id="d1-小節"/);
  assert.match(r.html, /<h1 id="d1-title">/); // 沒有 h1 的文件補上標題
  assert.match(r.html, /<img [^>]*src="sub\/img\/p.png"/);
  assert.match(r.html, /class="hljs language-javascript"/);
  assert.match(r.html, /class="katex"/);
  assert.match(r.css, /data:font\/woff2;base64/);
  assert.deepStrictEqual(r.mermaid, ['graph TD; A-->B\n']);
  assert.match(r.html, /class="toc"/);
  const filled = E.fillMermaid(r.html, r.mermaid, ['<svg viewBox="0 0 1 1"></svg>']);
  assert.match(filled, /<div class="mermaid-view"><svg/);
  assert.match(E.fillMermaid(r.html, r.mermaid, [null]), /<pre><code>graph TD; A--&gt;B/);
});

test('表格擷取與 tooldock.table 型別', () => {
  const t = E.tables('# 水果\n\n| 名稱 | 數量 | 價格 |\n|---|---|---|\n| 蘋果 | 3 | 1.5 |\n| 香蕉 | 10 | |\n\n| a | a |\n|---|---|\n| 1 | 2 |\n');
  assert.deepStrictEqual(t.map((x) => x.name), ['水果（表 1）', '水果（表 2）']);
  assert.deepStrictEqual(t[1].columns, ['a', 'a(2)']);
  const p = E.toTablePayload(t[0]);
  assert.deepStrictEqual(p.columns.map((c) => c.type), ['string', 'int', 'float']);
  assert.deepStrictEqual(p.rows, [['蘋果', 3, 1.5], ['香蕉', 10, null]]);
});
