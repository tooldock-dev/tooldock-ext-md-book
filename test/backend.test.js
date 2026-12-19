'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { resolveIn, cleanRel } = require('../backend/safe-path');
const files = require('../backend/files');
const { Book } = require('../backend/book');

const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mdbook-')));

test('safe-path：擋 ..、絕對路徑、符號連結跳出去', () => {
  const root = tmp();
  const outside = tmp();
  fs.mkdirSync(path.join(root, 'a'));
  fs.writeFileSync(path.join(root, 'a', 'x.md'), 'x');
  fs.writeFileSync(path.join(outside, 'secret.md'), 's');
  fs.symlinkSync(outside, path.join(root, 'link'));
  assert.equal(resolveIn(root, 'a/x.md'), path.join(root, 'a', 'x.md'));
  assert.throws(() => resolveIn(root, '../x'), /不在書的資料夾內/);
  assert.throws(() => resolveIn(root, '/etc/passwd'), /相對路徑/);
  assert.throws(() => resolveIn(root, 'link/secret.md'), /不在書的資料夾內/);
  assert.throws(() => resolveIn(root, 'link/new.md', { mustExist: false }), /不在書的資料夾內/);
  assert.equal(resolveIn(root, 'a/new/y.md', { mustExist: false }), path.join(root, 'a', 'new', 'y.md'));
  assert.equal(cleanRel('./a//b/'), 'a/b');
});

test('files：保留 CRLF 與 BOM、修改時間衝突時不覆蓋', async () => {
  const root = tmp();
  const f = path.join(root, 'a.md');
  fs.writeFileSync(f, '\uFEFFa\r\nb\r\n');
  const r = await files.readText(f);
  assert.equal(r.text, 'a\nb\n');
  assert.equal(r.eol, '\r\n');
  assert.equal(r.bom, true);
  const w = await files.writeText(f, 'a\nc\n', { eol: r.eol, bom: r.bom, expectMtime: r.mtimeMs });
  assert.ok(!w.conflict);
  assert.equal(fs.readFileSync(f, 'utf8'), '\uFEFFa\r\nc\r\n');
  const c = await files.writeText(f, 'zzz', { expectMtime: r.mtimeMs - 10000 });
  assert.equal(c.conflict, true);
  assert.equal(fs.readFileSync(f, 'utf8'), '\uFEFFa\r\nc\r\n');
});

function makeBook(root, dataDir, events = []) {
  const settings = { 'mdBook.exclude': 'node_modules, .git', 'mdBook.useGitignore': true, 'mdBook.summary.fileName': 'SUMMARY.md' };
  return new Book({ id: 'test', root, name: '測試' }, {
    dataDir, settings: () => settings, emit: (e, d) => events.push([e, d]), log: { info() {}, warn() {} },
  });
}

test('Book：走訪、排除、暫存、只重新解析變動的檔案、手寫摘要不覆蓋', async () => {
  const root = tmp();
  const data = tmp();
  fs.mkdirSync(path.join(root, 'guide'));
  fs.mkdirSync(path.join(root, 'node_modules'));
  fs.mkdirSync(path.join(root, 'build'));
  fs.writeFileSync(path.join(root, 'README.md'), '# 前言\n\n說明\n');
  fs.writeFileSync(path.join(root, 'guide', 'a.md'), '# A\n');
  fs.writeFileSync(path.join(root, 'node_modules', 'x.md'), '# X\n');
  fs.writeFileSync(path.join(root, 'build', 'y.md'), '# Y\n');
  fs.writeFileSync(path.join(root, 'img.png'), 'x');
  fs.mkdirSync(path.join(root, '.git'));
  fs.writeFileSync(path.join(root, '.gitignore'), 'build/\n');

  const b = makeBook(root, data);
  const snap = await b.open();
  b.unwatch();
  assert.deepEqual(snap.files.sort(), ['README.md', 'guide/a.md', 'img.png']);
  assert.deepEqual(snap.summary.order, ['README.md', 'guide/a.md']);
  assert.match(snap.summary.markdown, /\[前言\]\(README\.md\) — 說明/);
  await b.saveCache();

  // 重新開啟：直接讀暫存
  const b2 = makeBook(root, data);
  const loaded = await b2.loadCache();
  assert.equal(loaded, true);
  assert.equal(b2.meta.get('README.md').title, '前言');
  fs.writeFileSync(path.join(root, 'guide', 'a.md'), '# A2\n\n內容\n');
  let parsed = 0;
  const orig = b2.parseMany.bind(b2);
  b2.parseMany = async (rels) => { parsed += rels.length; return orig(rels); };
  await b2.refresh();
  assert.equal(parsed, 1);
  assert.equal(b2.meta.get('guide/a.md').title, 'A2');

  // 寫回書中，之後手寫的 SUMMARY.md 不覆蓋
  const w = await b2.writeSummaryToBook();
  assert.equal(w.status, 'written');
  fs.writeFileSync(path.join(root, 'SUMMARY.md'), '# 我的目錄\n\n- [A](guide/a.md)\n');
  await b2.refresh();
  assert.equal(b2.summary.source, 'handwritten');
  assert.deepEqual(b2.summary.order, ['guide/a.md', 'README.md']);
  assert.equal((await b2.writeSummaryToBook()).status, 'handwritten');
  b2.unwatch();
  await b2.dispose();
});

test('Book.searchList：包含 md 與 log/txt，排除圖片與 PDF', async () => {
  const root = tmp();
  const data = tmp();
  fs.writeFileSync(path.join(root, 'a.md'), '# A\n');
  fs.writeFileSync(path.join(root, 'app.log'), 'hello log\n');
  fs.writeFileSync(path.join(root, 'notes.txt'), 'hello txt\n');
  fs.writeFileSync(path.join(root, 'pic.png'), 'png');
  fs.writeFileSync(path.join(root, 'doc.pdf'), 'pdf');
  const b = makeBook(root, data);
  await b.open();
  b.unwatch();
  assert.deepEqual(b.searchList().map((x) => [x.rel, x.kind]), [
    ['a.md', 'md'],
    ['app.log', 'text'],
    ['notes.txt', 'text'],
  ]);
  await b.dispose();
});
