'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const S = require('../ui/search-core');
const { SearchEngine } = require('../backend/search-engine');
const { LinkGraph, anchorOk } = require('../backend/links');
const { parseFile } = require('../backend/book');

function makeBook(filesMap) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mdbook-s-'));
  for (const [rel, text] of Object.entries(filesMap)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
  }
  return { root: fs.realpathSync(root), dir: fs.mkdtempSync(path.join(os.tmpdir(), 'mdbook-d-')) };
}

function listOf(root) {
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(path.join(root, d), { withFileTypes: true })) {
      const rel = d ? `${d}/${e.name}` : e.name;
      if (e.isDirectory()) walk(rel);
      else if (/\.md$/.test(e.name)) { const st = fs.statSync(path.join(root, rel)); out.push({ rel, mtimeMs: st.mtimeMs, size: st.size, title: '', tags: [] }); }
    }
  };
  walk('');
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

const BOOK = {
  'guide/install.md': '# 安裝\n\n前言文字。\n\n## 系統需求\n\n需要 Node 18 以上，設定 proxy。\n\n## 安裝步驟\n\n1. 下載\n2. 執行安裝步驟中的指令\n',
  'guide/config.md': '---\ntags: [api, setup]\n---\n# 設定說明\n\n## Proxy\n\n設定 HTTP_PROXY 環境變數。安裝……步驟分開寫。\n',
  'api/草稿.md': '# API 草稿\n\n安裝 proxy 的草稿。\n',
  'README.md': '# 首頁\n\nConfiguration overview. 中文段落：步驟。\n',
};

test('斷詞：英數字整個字、中文二字詞＋單字、NFKC', () => {
  assert.deepStrictEqual(S.tokenize('Hello ＷＯＲＬＤ 安裝'), ['hello', 'world', '安', '安裝', '裝']);
  assert.deepStrictEqual(S.queryTokens('安裝步驟').map((x) => x.t), ['安裝', '裝步', '步驟']);
  assert.deepStrictEqual(S.queryTokens('步').map((x) => x.t), ['步']);
});

test('查詢語法', () => {
  const q = S.parseQuery('安裝 "安裝步驟" -草稿 path:guide/ tag:API');
  assert.deepStrictEqual(q.terms.map((t) => [t.text, t.neg, t.phrase]), [['安裝', false, false], ['安裝步驟', false, true], ['草稿', true, false]]);
  assert.deepStrictEqual(q.paths, ['guide/']);
  assert.deepStrictEqual(q.tags, ['api']);
  assert.ok(S.parseQuery('/a(b/').error);
  assert.deepStrictEqual(S.parseQuery('/^##\\s/i').regex, { source: '^##\\s', flags: 'i' });
});

test('區段切分：標題路徑與行號，程式碼區塊中的 # 不算', () => {
  const { sections } = S.splitSections('前言\n# A\nx\n## B\n```\n# no\n```\n# C\n');
  assert.deepStrictEqual(sections.map((s) => [s.slug, s.path.join('>'), s.line, s.end]), [['', '', 1, 2], ['a', 'A', 2, 4], ['b', 'A>B', 4, 8], ['c', 'C', 8, 10]]);
});

test('索引搜尋：中文片語、AND、排除、path、tag、區段與行號', async () => {
  const { root, dir } = makeBook(BOOK);
  const e = new SearchEngine({ root, dir });
  await e.sync(listOf(root));
  // 片語：「安裝……步驟」分開的不算
  let r = await e.query('安裝步驟');
  assert.deepStrictEqual(r.items.map((x) => `${x.rel}#${x.slug}`), ['guide/install.md#安裝步驟']);
  assert.strictEqual(r.items[0].line, 9);
  assert.ok(r.items[0].snippets.some((s) => s.line === 12 && s.marks.length));
  // AND（同一個區段）
  r = await e.query('安裝 proxy');
  assert.deepStrictEqual(r.items.map((x) => x.rel).sort(), ['api/草稿.md', 'guide/config.md']);
  // 排除
  r = await e.query('安裝 proxy -草稿');
  assert.deepStrictEqual(r.items.map((x) => x.rel), ['guide/config.md']);
  r = await e.query('proxy path:api/');
  assert.deepStrictEqual(r.items.map((x) => x.rel), ['api/草稿.md']);
  e.list = listOf(root).map((x) => (x.rel === 'guide/config.md' ? { ...x, tags: ['api'] } : x));
  r = await e.query('proxy tag:api');
  assert.deepStrictEqual(r.items.map((x) => x.rel), ['guide/config.md']);
  // 英文前綴
  r = await e.query('config');
  assert.ok(r.items.some((x) => x.rel === 'README.md'));
  // 一個字
  r = await e.query('驟');
  assert.ok(r.items.length >= 2);
  // 文件（檔名、標題）
  r = await e.query('草稿');
  assert.deepStrictEqual(r.docs.map((d) => d.rel), ['api/草稿.md']);
});

test('索引：增量更新、存檔與載入', async () => {
  const { root, dir } = makeBook(BOOK);
  const e = new SearchEngine({ root, dir });
  await e.sync(listOf(root));
  fs.writeFileSync(path.join(root, 'guide/config.md'), '# 設定說明\n\n新的內容：獨角獸。\n');
  fs.utimesSync(path.join(root, 'guide/config.md'), new Date(), new Date(Date.now() + 5000));
  fs.unlinkSync(path.join(root, 'api/草稿.md'));
  const s = await e.sync(listOf(root));
  assert.strictEqual(s.indexed, 1);
  assert.deepStrictEqual((await e.query('獨角獸')).items.map((x) => x.rel), ['guide/config.md']);
  assert.deepStrictEqual((await e.query('草稿')).items, []);
  await e.save();
  const e2 = new SearchEngine({ root, dir });
  assert.ok(await e2.load());
  e2.list = listOf(root);
  e2.ready = true;
  assert.deepStrictEqual((await e2.query('獨角獸')).items.map((x) => x.rel), ['guide/config.md']);
  assert.deepStrictEqual((await e2.query('安裝步驟')).items.map((x) => x.rel), ['guide/install.md']);
  assert.strictEqual((await e2.sync(listOf(root))).indexed, 0);
});

test('有符合的區段一定在候選中：和逐檔比對結果相同（隨機）', async () => {
  const chars = '安裝設定步驟系統需求文件搜尋abc xyz';
  let seed = 7;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  const word = (n) => Array.from({ length: n }, () => chars[rnd(chars.length)]).join('');
  const book = {};
  for (let i = 0; i < 30; i++) {
    const parts = [];
    for (let k = 0; k < 4; k++) parts.push(`## ${word(4)}\n\n${word(60)}\n${word(40)}`);
    book[`d${i}.md`] = `# ${word(5)}\n\n${parts.join('\n\n')}\n`;
  }
  const { root, dir } = makeBook(book);
  const indexed = new SearchEngine({ root, dir });
  await indexed.sync(listOf(root));
  const scan = new SearchEngine({ root, dir: `${dir}-scan` });
  scan.list = listOf(root);
  for (let t = 0; t < 40; t++) {
    const q = word(1 + rnd(3)).trim();
    if (!q) continue;
    const key = (x) => `${x.rel}#${x.line}`;
    const all = async (eng) => { const out = []; let cur = 0; for (;;) { const r = await eng.query(q, { cursor: cur }); out.push(...r.items.map(key)); if (r.next == null) break; cur = r.next; } return out.sort(); };
    assert.deepStrictEqual(await all(indexed), await all(scan), `查詢「${q}」`);
  }
});

test('規則運算式搜尋不使用索引', async () => {
  const { root, dir } = makeBook(BOOK);
  const e = new SearchEngine({ root, dir });
  await e.sync(listOf(root));
  const r = await e.query('/HTTP_\\w+/');
  assert.deepStrictEqual(r.items.map((x) => x.rel), ['guide/config.md']);
  assert.ok(r.regex);
});

test('整本書取代：預覽、原文已變更略過、保留 CRLF 與 BOM、復原', async () => {
  const { root, dir } = makeBook({
    'a.md': '\uFEFF# 標題\r\nfoo bar foo\r\nfood\r\n',
    'b.md': 'foo-1 foo-2\n',
    'sub/c.md': 'foo\n',
  });
  const e = new SearchEngine({ root, dir });
  await e.sync(listOf(root));
  const p = await e.replacePreview({ find: 'foo', replace: 'baz', word: true, exclude: 'sub/' });
  assert.deepStrictEqual(p.files.map((f) => [f.rel, f.matches.length]), [['a.md', 2], ['b.md', 2]]);
  assert.strictEqual(p.files[0].matches[0].line, 2);
  // b.md 在預覽後被修改：第二處原文不同 → 略過
  fs.writeFileSync(path.join(root, 'b.md'), 'foo-1 fox-2\n');
  const items = p.files.map((f) => ({ rel: f.rel, matches: f.matches.map(({ offset, text, rep }) => ({ offset, text, rep })) }));
  items[0].matches = items[0].matches.slice(0, 1); // 取消勾選 a.md 的第二處
  const r = await e.replaceApply(items);
  assert.strictEqual(r.replaced, 2);
  assert.strictEqual(r.skipped.length, 1);
  assert.strictEqual(fs.readFileSync(path.join(root, 'a.md'), 'utf8'), '\uFEFF# 標題\r\nbaz bar foo\r\nfood\r\n');
  assert.strictEqual(fs.readFileSync(path.join(root, 'b.md'), 'utf8'), 'baz-1 fox-2\n');
  assert.deepStrictEqual(await e.lastUndo().then((x) => x && x.files), 2);
  const u = await e.undo();
  assert.strictEqual(u.restored, 2);
  assert.strictEqual(fs.readFileSync(path.join(root, 'a.md'), 'utf8'), '\uFEFF# 標題\r\nfoo bar foo\r\nfood\r\n');
  assert.strictEqual(fs.readFileSync(path.join(root, 'b.md'), 'utf8'), 'foo-1 fox-2\n');
  assert.strictEqual(await e.lastUndo(), null);
});

test('取代：規則運算式群組參照；復原時之後又改過的檔案略過', async () => {
  const { root, dir } = makeBook({ 'a.md': 'v1.2 and v3.4\n' });
  const e = new SearchEngine({ root, dir });
  e.list = listOf(root);
  const p = await e.replacePreview({ find: 'v(\\d+)\\.(\\d+)', replace: '$2.$1', regex: true });
  assert.deepStrictEqual(p.files[0].matches.map((m) => m.rep), ['2.1', '4.3']);
  await e.replaceApply(p.files.map((f) => ({ rel: f.rel, matches: f.matches })));
  assert.strictEqual(fs.readFileSync(path.join(root, 'a.md'), 'utf8'), '2.1 and 4.3\n');
  fs.writeFileSync(path.join(root, 'a.md'), 'edited\n');
  const u = await e.undo();
  assert.strictEqual(u.restored, 0);
  assert.strictEqual(u.skipped[0].reason, '取代後又被修改過');
});

test('連結圖：反向連結（含自動連結）、斷掉的檔案與錨點', async () => {
  const { root } = makeBook({
    'index.md': '# 首頁\n\n[安裝](guide/install.md#系統需求) [壞錨點](guide/install.md#沒有這節)\n[不存在](nope.md) ![圖](img/a.png)\n見 guide/config.md 說明\n[本頁](#首頁) [壞](#xx)\n',
    'guide/install.md': '# 安裝\n\n## 系統需求\n\n[回首頁](../index.md)\n',
    'guide/config.md': '# 設定\n',
  });
  const meta = new Map();
  const filesMap = new Map();
  for (const rel of ['index.md', 'guide/install.md', 'guide/config.md']) {
    const st = fs.statSync(path.join(root, rel));
    meta.set(rel, await parseFile(path.join(root, rel), st));
    filesMap.set(rel, { kind: 'md' });
  }
  const g = new LinkGraph({ root, files: filesMap, meta });
  assert.deepStrictEqual(g.backlinks('guide/install.md').map((x) => [x.from, x.lines, x.auto]), [['index.md', [3], false]]);
  assert.deepStrictEqual(g.backlinks('guide/config.md').map((x) => [x.from, x.auto]), [['index.md', true]]);
  const c = g.check(meta, new Set(filesMap.keys()));
  assert.deepStrictEqual(c.broken.map((x) => [x.href, x.reason]), [
    ['guide/install.md#沒有這節', 'anchor'], ['nope.md', 'file'], ['img/a.png', 'file'], ['#xx', 'anchor'],
  ]);
  assert.ok(anchorOk(['系統需求'], '系統需求'));
  assert.ok(anchorOk(['setup-guide'], 'Setup Guide'));
  assert.ok(anchorOk([], 'L12'));
});
