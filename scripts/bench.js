'use strict';
/**
 * 效能量測（設計文件〈效能設計〉）：npm run bench [-- <資料夾>] [--docs 3000] [--runs 3]
 * 沒有指定資料夾時產生合成文件集（中英混合、標題、表格、程式碼、連結），量測：
 *   第一次開書（走訪＋解析＋摘要）、從暫存重新開啟、沒有變動的比對、改一個檔案後的增量更新、
 *   摘要組成、1 MB 文件的轉換（分段）、轉換後只改一行的增量轉換
 * 結果以 Markdown 表格輸出；超過目標 20% 時結束碼為 1。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Book } = require('../backend/book');
const { SearchEngine } = require('../backend/search-engine');
const S = require('../backend/summary');
const MarkdownIt = require('markdown-it');
const R = require('../ui/md-render');

const args = process.argv.slice(2);
const opt = (name, d) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : d; };
const runs = Number(opt('runs', 3));
const docs = Number(opt('docs', 3000));
const given = args.find((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--')));

const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
async function time(fn) { const t0 = process.hrtime.bigint(); await fn(); return Number(process.hrtime.bigint() - t0) / 1e6; }

function para(i) {
  return `第 ${i} 段：MD Book 以資料夾閱讀 Markdown 文件集，支援 **摘要**、\`程式碼\`、[連結](../ch${i % 50}/doc-${i}.md)。The quick brown fox jumps over the lazy dog ${i}.`;
}

function makeDoc(n, size) {
  const out = [`# 文件 ${n}：${n % 7 === 0 ? 'API 參考' : '使用說明'}`, '', para(n), ''];
  let i = 0;
  while (out.join('\n').length < size) {
    out.push(`## 小節 ${i}`, '', para(n + i), '', '| 欄位 | 說明 |', '|---|---|', `| a${i} | 說明 ${i} |`, '', '```js', `const x${i} = require('fs');`, '```', '');
    i++;
  }
  return out.join('\n');
}

function generate(dir, count) {
  const avg = 20000; // 平均 20 KB，3000 篇約 60 MB
  for (let i = 0; i < count; i++) {
    const ch = path.join(dir, `ch${String(i % 50).padStart(2, '0')}`);
    fs.mkdirSync(ch, { recursive: true });
    fs.writeFileSync(path.join(ch, `doc-${i}.md`), makeDoc(i, avg * (0.5 + ((i * 7919) % 100) / 100)));
  }
}

function makeBook(root, dataDir) {
  const settings = { 'mdBook.exclude': 'node_modules, .git', 'mdBook.useGitignore': true, 'mdBook.summary.fileName': 'SUMMARY.md', 'mdBook.maxFiles': 50000 };
  const b = new Book({ id: 'bench', root, name: 'bench' }, { dataDir, settings: () => settings, emit: () => {}, log: { info() {}, warn() {} } });
  b.search.build = async () => {}; // 全文索引另外量（下面直接用 SearchEngine，和 worker 中執行的相同）
  return b;
}

const TARGETS = {
  firstOpen: 2000 + 3000, // 第一次建立摘要（目標 2 s；含走訪與解析，另給全文索引預留的 3 s 不在 M1）
  cachedOpen: 300,
  noChange: 500,
  oneFile: 200,
  render1mb: 50, // 第一屏只轉換開頭約 48 KB；加上繪製要在 150 ms 內
  incremental: 50,
  indexBuild: 5000,
  indexLoad: 500,
  query: 100,
  indexOne: 200,
};

(async () => {
  let root = given ? path.resolve(given) : null;
  let tmp = null;
  if (!root) {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mdbook-bench-'));
    root = path.join(tmp, 'book');
    process.stdout.write(`產生 ${docs} 篇合成文件…`);
    generate(root, docs);
    console.log(' 完成');
  }
  const res = {};
  const firsts = [];
  const cached = [];
  const nochange = [];
  const one = [];
  let count = 0;
  let bytes = 0;
  for (let r = 0; r < runs; r++) {
    const data = fs.mkdtempSync(path.join(os.tmpdir(), 'mdbook-data-'));
    let b = makeBook(root, data);
    firsts.push(await time(async () => { await b.open(); }));
    b.unwatch();
    count = b.meta.size;
    bytes = [...b.files.values()].reduce((n, f) => n + f.size, 0);
    await b.saveCache();
    b = makeBook(root, data);
    cached.push(await time(async () => { await b.loadCache(); b.snapshot(); }));
    nochange.push(await time(() => b.refresh()));
    const target = [...b.meta.keys()][0];
    fs.appendFileSync(path.join(root, target), `\n\n新增 ${r}\n`);
    one.push(await time(() => b.touched(target)));
    b.unwatch();
    fs.rmSync(data, { recursive: true, force: true });
  }
  res.firstOpen = median(firsts);
  res.cachedOpen = median(cached);
  res.noChange = median(nochange);
  res.oneFile = median(one);

  const mdr = R.create(MarkdownIt);
  const big = makeDoc(1, 1024 * 1024);
  const seq = async (fn) => { const xs = []; for (let i = 0; i < runs; i++) xs.push(await time(fn)); return median(xs); };
  res.render1mb = await seq(() => mdr.renderChunks(R.firstScreen(big)));
  res.full1mb = await seq(() => mdr.renderChunks(big));
  const before = mdr.renderChunks(big);
  const keys = new Set(before.map((c) => c.key));
  const edited = big.replace('小節 100', '小節 一百');
  let changed = 0;
  res.incremental = await seq(() => {
    const after = mdr.renderChunks(edited, keys);
    changed = after.filter((c) => c.html !== null).length;
  });

  // 全文索引（worker 中執行的同一份程式）
  const idxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mdbook-idx-'));
  const ib = makeBook(root, idxDir);
  await ib.open();
  ib.unwatch();
  const list = ib.mdList();
  let eng = new SearchEngine({ root, dir: idxDir });
  res.indexBuild = await time(() => eng.sync(list));
  await eng.save();
  const idxSize = fs.statSync(eng.file).size;
  const heapIdx = process.memoryUsage().heapUsed;
  eng = new SearchEngine({ root, dir: idxDir });
  res.indexLoad = await time(async () => { await eng.load(); await eng.sync(list); });
  const queries = ['使用說明', 'quick fox', 'API 參考', '"lazy dog 42"', 'require -fox'];
  const qms = {};
  for (const q of queries) { await eng.query(q); eng.lastQuery = null; qms[q] = await seq(async () => { eng.lastQuery = null; await eng.query(q); }); }
  res.query = Math.max(...Object.values(qms));
  res.regex = await seq(() => eng.query('/doc-\\d+7\\.md/'));
  const t1 = list[1];
  fs.appendFileSync(path.join(root, t1.rel), '\n\n獨一無二的詞彙\n');
  const st1 = fs.statSync(path.join(root, t1.rel));
  const list2 = list.map((x) => (x.rel === t1.rel ? { ...x, mtimeMs: st1.mtimeMs, size: st1.size } : x));
  res.indexOne = await time(() => eng.sync(list2));
  const hitOne = (await eng.query('獨一無二')).items.length;
  fs.rmSync(idxDir, { recursive: true, force: true });

  const entries = new Map();
  for (let i = 0; i < 20000; i++) entries.set(`ch${i % 200}/doc-${i}.md`, { title: `文件 ${i}`, desc: '簡介', words: 100, mtimeMs: 0, h2: [] });
  const sumMs = await time(() => S.buildSummary({ bookName: 'x', entries }));

  const mem = process.memoryUsage();
  const fmt = (ms) => `${ms.toFixed(ms < 10 ? 1 : 0)} ms`;
  const rows = [
    ['第一次開書（走訪＋解析＋摘要）', res.firstOpen, TARGETS.firstOpen],
    ['從暫存重新開啟', res.cachedOpen, TARGETS.cachedOpen],
    ['沒有變動的完整比對', res.noChange, TARGETS.noChange],
    ['修改一個檔案後更新', res.oneFile, TARGETS.oneFile],
    ['開啟 1 MB 文件：第一屏的轉換', res.render1mb, TARGETS.render1mb],
    ['1 MB 文件完整轉換（閒置時進行）', res.full1mb, null],
    ['1 MB 文件改一處後重新轉換（分割模式輸入）', res.incremental, null],
    ['第一次建立全文索引（worker）', res.indexBuild, TARGETS.indexBuild],
    ['載入索引存檔＋檢查變動', res.indexLoad, TARGETS.indexLoad],
    ['有索引的搜尋，第一批結果（最慢的查詢）', res.query, TARGETS.query],
    ['規則運算式逐檔比對，第一批', res.regex, null],
    ['修改一個檔案後更新索引', res.indexOne, TARGETS.indexOne],
  ];
  console.log(`\n${count} 篇 Markdown，合計 ${(bytes / 1024 / 1024).toFixed(1)} MB；${os.platform()} ${os.arch()}，Node ${process.version}，每項取 ${runs} 次中位數\n`);
  console.log('| 項目 | 時間 | 目標 |\n|---|---|---|');
  let failed = false;
  for (const [name, ms, target] of rows) {
    const over = target && ms > target * 1.2;
    if (over) failed = true;
    console.log(`| ${name} | ${fmt(ms)} | ${target ? `< ${fmt(target)}${over ? ' ⚠ 超過' : ''}` : '—'} |`);
  }
  console.log(`| 摘要組成（2 萬篇） | ${fmt(sumMs)} | — |`);
  console.log(`\n查詢：${Object.entries(qms).map(([q, ms]) => `${q} ${fmt(ms)}`).join('、')}；索引存檔 ${(idxSize / 1024 / 1024).toFixed(1)} MB（gzip），heap ${(heapIdx / 1024 / 1024).toFixed(0)} MB；更新後找得到新詞：${hitOne ? '是' : '否'}`);
  console.log(`\n改一處後需要重繪的段落：${changed} / ${before.length}；記憶體 heap ${(mem.heapUsed / 1024 / 1024).toFixed(0)} MB、RSS ${(mem.rss / 1024 / 1024).toFixed(0)} MB`);
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(1); });
