'use strict';
/**
 * 一本書（一個資料夾）的狀態：檔案清單、每篇的資訊、摘要，以及暫存與檔案監看。
 *
 * 效能（設計文件〈效能設計〉）：
 * - open()：先讀暫存（meta.json、summary.md）立刻回傳，背景再 refresh()
 * - refresh()：走訪＋stat 全部檔案，只重新解析修改時間或大小有變的 Markdown（並行上限 16）
 * - 檔案監看事件 300 ms 合併；只牽涉檔案時逐檔更新，牽涉資料夾或不確定時整本 refresh（只有 stat，很快）
 * - 暫存以「寫到暫存檔再 rename」寫入，2 秒合併一次
 */
const fs = require('fs');
const path = require('path');
const C = require('../ui/md-core');
const { Ignorer } = require('./ignore');
const { scanBook, pool } = require('./scan');
const S = require('./summary');
const SC = require('../ui/search-core');
const { LinkGraph } = require('./links');
const { SearchService } = require('./search');

const CACHE_VERSION = 4; // 解析或摘要規則改變時加一，舊暫存自動作廢
const MAX_LINKS = 1000; // 每篇最多記錄幾個連結
const MAX_ANCHORS = 2000;
const MAX_PARSE = 20 * 1024 * 1024; // 超過的 Markdown 不解析標題與簡介（照常列入摘要）
const WATCH_DEBOUNCE = 300;
const SAVE_DEBOUNCE = 2000;

async function writeAtomic(file, data) {
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.promises.writeFile(tmp, data);
  await fs.promises.rename(tmp, file);
}

/** 解析一篇 Markdown → 暫存的資訊 */
async function parseFile(abs, st) {
  const base = { mtimeMs: st.mtimeMs, size: st.size, title: null, desc: '', words: 0, h2: [], tags: [], lk: [], rf: [], an: [] };
  if (st.size > MAX_PARSE) return base;
  let text;
  try { text = await fs.promises.readFile(abs, 'utf8'); } catch { return base; }
  const m = C.extractMeta(text, { maxLevel: 6 });
  // 連結與錨點（反向連結、斷掉的連結報告；不用再讀檔）
  const L = SC.extractLinks(text, { max: MAX_LINKS });
  return {
    ...base,
    title: m.title,
    desc: m.desc,
    words: m.words,
    tags: m.tags,
    h2: m.headings.filter((h) => h.level === 2).slice(0, 30).map((h) => ({ t: h.text, s: h.slug })),
    lk: L.links.map((x) => [x.href, x.line]),
    rf: L.refs.map((x) => [x.path, x.hash, x.line]),
    an: m.headings.slice(0, MAX_ANCHORS).map((h) => h.slug),
  };
}

class Book {
  /**
   * @param {{ id: string, root: string, name: string }} info
   * @param {{ dataDir: string, settings: () => object, emit: (event: string, data: any) => void, log: any }} env
   */
  constructor(info, env) {
    this.id = info.id;
    this.root = info.root;
    this.name = info.name;
    this.env = env;
    this.dir = path.join(env.dataDir, 'books', info.id);
    this.files = new Map(); // rel → { kind, mtimeMs, size }（Markdown、圖片、PDF）
    this.meta = new Map(); // rel → parseFile 的結果（只有 Markdown）
    this.summary = { markdown: '', order: [], source: 'auto', generatedAt: 0 };
    this.truncated = false;
    this.ready = null; // 第一次 refresh 的 Promise
    this.refreshing = null;
    this.watcher = null;
    this.pending = new Set();
    this.pendingFull = false;
    this.watchTimer = null;
    this.saveTimer = null;
    this.disposed = false;
    /** @type {LinkGraph | null} 連結圖（有變動時作廢，用到時重建） */
    this.graph = null;
    this.search = new SearchService({
      bookId: this.id,
      root: this.root,
      dir: this.dir,
      list: () => this.searchList(),
      onProgress: (p) => this.env.emit('index:progress', { bookId: this.id, ...p }),
      log: env.log,
    });
    this.makeIgnorer();
  }

  /** 要建立索引的 Markdown：[{ rel, mtimeMs, size, title, tags }]（依路徑排序） */
  mdList() {
    const out = [];
    for (const [rel, m] of this.meta) out.push({ rel, mtimeMs: m.mtimeMs, size: m.size, title: m.title || '', tags: m.tags || [] });
    return out.sort((a, b) => C.naturalCompare(a.rel, b.rel));
  }

  /** 要納入搜尋的檔案（Markdown 與 log/純文字檔，排除圖片、PDF 與其他） */
  searchList() {
    const out = [];
    for (const [rel, f] of this.files) {
      if (f.kind !== 'md' && f.kind !== 'text') continue;
      const m = f.kind === 'md' ? this.meta.get(rel) : null;
      out.push({
        rel,
        kind: f.kind,
        mtimeMs: f.mtimeMs,
        size: f.size,
        title: (m && m.title) || '',
        tags: (m && m.tags) || [],
      });
    }
    return out.sort((a, b) => C.naturalCompare(a.rel, b.rel));
  }

  links() {
    if (!this.graph) this.graph = new LinkGraph(this);
    return this.graph;
  }

  /** Markdown 有變動：連結圖作廢、索引稍後更新 */
  mdChanged() {
    this.graph = null;
    this.search.touch();
  }

  get opts() {
    const s = this.env.settings();
    return {
      exclude: s['mdBook.exclude'] || '',
      gitignore: s['mdBook.useGitignore'] !== false,
      maxFiles: Number(s['mdBook.maxFiles']) || 20000,
      summaryName: C.baseName(String(s['mdBook.summary.fileName'] || 'SUMMARY.md')) || 'SUMMARY.md',
      includeHeadings: !!s['mdBook.summary.includeHeadings'],
      showOther: !!s['mdBook.showOtherFiles'],
    };
  }

  makeIgnorer() {
    const o = this.opts;
    this.ignorer = new Ignorer(this.root, { patterns: o.exclude, gitignore: o.gitignore });
  }

  /* ───────────── 暫存 ───────────── */

  async loadCache() {
    try {
      const raw = JSON.parse(await fs.promises.readFile(path.join(this.dir, 'meta.json'), 'utf8'));
      if (raw.v !== CACHE_VERSION || raw.root !== this.root) return false;
      this.files = new Map(Object.entries(raw.files || {}));
      this.meta = new Map(Object.entries(raw.meta || {}));
      this.truncated = !!raw.truncated;
      this.summary = raw.summary || this.summary;
      return true;
    } catch { return false; }
  }

  scheduleSave() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => { this.saveCache().catch((err) => this.env.log.warn(`暫存寫入失敗：${err.message}`)); }, SAVE_DEBOUNCE);
  }

  async saveCache() {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    const data = {
      v: CACHE_VERSION,
      root: this.root,
      savedAt: Date.now(),
      truncated: this.truncated,
      files: Object.fromEntries(this.files),
      meta: Object.fromEntries(this.meta),
      summary: this.summary,
    };
    await writeAtomic(path.join(this.dir, 'meta.json'), JSON.stringify(data));
    await writeAtomic(path.join(this.dir, 'SUMMARY.md'), this.summary.markdown || '');
  }

  async clearCache() {
    await this.search.stop().catch(() => {});
    await fs.promises.rm(this.dir, { recursive: true, force: true });
    this.graph = null;
    this.files = new Map();
    this.meta = new Map();
    this.summary = { markdown: '', order: [], source: 'auto', generatedAt: 0 };
  }

  /* ───────────── 開啟與更新 ───────────── */

  /** 開書：有暫存時立刻回傳，背景更新；沒有暫存時等第一次走訪完成 */
  async open() {
    const t0 = Date.now();
    const cached = await this.loadCache();
    this.ready = this.refresh();
    this.watch();
    if (!cached) await this.ready;
    // 背景建立或更新全文索引（worker thread，不影響閱讀）
    this.ready.then(() => { if (!this.disposed) return this.search.build(); }).catch((err) => this.env.log.warn(`索引建立失敗：${err.message}`));
    this.env.log.info(`開啟「${this.name}」：${cached ? '暫存' : '完整走訪'} ${Date.now() - t0} ms，${this.meta.size} 篇`);
    return this.snapshot();
  }

  snapshot() {
    return {
      id: this.id,
      name: this.name,
      root: this.root,
      truncated: this.truncated,
      files: [...this.files.keys()],
      titles: Object.fromEntries([...this.meta].map(([k, v]) => [k, v.title || ''])),
      summary: this.summaryView(),
    };
  }

  summaryView() {
    return {
      markdown: S.stripMarker(this.summary.markdown),
      order: this.summary.order,
      source: this.summary.source,
      generatedAt: this.summary.generatedAt,
      fileName: this.opts.summaryName,
    };
  }

  /** 完整比對：走訪全部檔案，只重新解析有變動的 Markdown */
  refresh() {
    if (this.refreshing) { this.refreshAgain = true; return this.refreshing; }
    this.refreshing = (async () => {
      try {
        do {
          this.refreshAgain = false;
          const t0 = Date.now();
          const o = this.opts;
          const { files, truncated } = await scanBook(this.root, this.ignorer, { maxFiles: o.maxFiles });
          if (this.disposed) return;
          const changed = [];
          const removed = [];
          let textChanged = false;
          for (const rel of this.files.keys()) if (!files.has(rel)) removed.push(rel);
          for (const [rel, f] of files) {
            const old = this.files.get(rel);
            if (f.kind === 'md' && (!old || old.mtimeMs !== f.mtimeMs || old.size !== f.size || !this.meta.has(rel))) changed.push(rel);
            else if (f.kind === 'text' && (!old || old.mtimeMs !== f.mtimeMs || old.size !== f.size)) textChanged = true;
          }
          const filesChanged = removed.length > 0 || files.size !== this.files.size || changed.length > 0;
          this.files = files;
          this.truncated = truncated;
          for (const rel of removed) this.meta.delete(rel);
          await this.parseMany(changed);
          if (this.disposed) return;
          const summaryChanged = this.rebuildSummary();
          if (changed.length || removed.length) this.mdChanged();
          else if (textChanged) this.search.touch();
          if (filesChanged || summaryChanged) {
            this.scheduleSave();
            this.env.emit('book:changed', { bookId: this.id, full: true, files: [...changed, ...removed], snapshot: this.snapshot() });
          }
          this.env.log.info(`比對「${this.name}」：${files.size} 個檔案，重新解析 ${changed.length} 篇，移除 ${removed.length}，${Date.now() - t0} ms`);
        } while (this.refreshAgain && !this.disposed);
      } finally {
        this.refreshing = null;
      }
    })();
    return this.refreshing;
  }

  async parseMany(rels) {
    const run = pool(16);
    await Promise.all(rels.map((rel) => run(async () => {
      const f = this.files.get(rel);
      if (!f) return;
      this.meta.set(rel, await parseFile(path.join(this.root, rel), f));
    })));
  }

  /**
   * 重新組成摘要。書根目錄有使用者手寫的 SUMMARY.md 時照它的順序，否則自動產生。
   * 回傳摘要內容是否改變。
   */
  rebuildSummary() {
    const o = this.opts;
    const summaryRel = o.summaryName;
    const mdEntries = this.meta;
    let next;
    let source = 'auto';
    let hand = null;
    if (this.files.has(summaryRel)) {
      try { hand = fs.readFileSync(path.join(this.root, summaryRel), 'utf8'); } catch { hand = null; }
    }
    if (hand !== null && !S.isGenerated(hand)) {
      source = 'handwritten';
      next = S.composeHandwritten({ text: hand, entries: mdEntries, summaryRel });
    } else {
      next = S.buildSummary({ bookName: this.name, entries: mdEntries, includeHeadings: o.includeHeadings, exclude: [summaryRel] });
    }
    // 產生時間不算變動：比較時忽略第一行的標記
    const body = (md) => String(md || '').replace(/^<!--[^\n]*-->\n/, '');
    if (this.summary.markdown && body(next.markdown) === body(this.summary.markdown) && source === this.summary.source) return false;
    this.summary = { markdown: next.markdown, order: next.order, source, generatedAt: Date.now() };
    return true;
  }

  /* ───────────── 檔案監看 ───────────── */

  watch() {
    if (this.watcher) return;
    try {
      this.watcher = fs.watch(this.root, { recursive: true }, (event, filename) => {
        if (!filename) { this.pendingFull = true; } else {
          const rel = String(filename).split(path.sep).join('/');
          if (/(^|\/)\.git(\/|$)/.test(rel)) return;
          this.pending.add(rel);
        }
        clearTimeout(this.watchTimer);
        this.watchTimer = setTimeout(() => this.flushWatch(), WATCH_DEBOUNCE);
      });
      this.watcher.on('error', (err) => {
        this.env.log.warn(`檔案監看停止：${err.message}；改成切換回畫面時檢查`);
        this.unwatch();
      });
    } catch (err) {
      this.env.log.warn(`無法監看「${this.root}」：${err.message}；改成切換回畫面時檢查`);
      this.watcher = null;
    }
  }

  unwatch() {
    if (this.watcher) { try { this.watcher.close(); } catch { /* 忽略 */ } this.watcher = null; }
    clearTimeout(this.watchTimer);
  }

  get watching() { return !!this.watcher; }

  async flushWatch() {
    const rels = [...this.pending];
    const full = this.pendingFull;
    this.pending.clear();
    this.pendingFull = false;
    if (this.disposed) return;
    if (full) { await this.refresh(); return; }
    const o = this.opts;
    const dirs = new Set();
    const changedFiles = [];
    let needFull = false;
    let filesChanged = false;
    for (const rel of rels) {
      if (rel === '.gitignore' || rel.endsWith('/.gitignore')) { this.makeIgnorer(); needFull = true; break; }
      let st = null;
      try { st = await fs.promises.stat(path.join(this.root, rel)); } catch { st = null; }
      if (st && st.isDirectory()) { needFull = true; break; }
      if (!st) {
        // 刪除：可能是檔案也可能是資料夾
        if (this.files.has(rel)) { this.files.delete(rel); this.meta.delete(rel); filesChanged = true; changedFiles.push(rel); dirs.add(C.dirOf(rel)); } else {
          const pre = `${rel}/`;
          let hit = false;
          for (const k of this.files.keys()) if (k.startsWith(pre)) { this.files.delete(k); this.meta.delete(k); hit = true; }
          if (hit) { filesChanged = true; changedFiles.push(rel); }
          dirs.add(C.dirOf(rel));
        }
        continue;
      }
      const kind = C.fileKind(rel);
      dirs.add(C.dirOf(rel));
      if (kind === 'other') continue;
      if (this.ignorer.pathIgnored(rel, false)) continue;
      const old = this.files.get(rel);
      if (old && old.mtimeMs === st.mtimeMs && old.size === st.size) continue;
      if (!old) {
        if (this.files.size >= o.maxFiles) { this.truncated = true; continue; }
        filesChanged = true;
      }
      this.files.set(rel, { kind, mtimeMs: st.mtimeMs, size: st.size });
      if (kind === 'md') this.meta.set(rel, await parseFile(path.join(this.root, rel), st));
      changedFiles.push(rel);
    }
    if (needFull) { await this.refresh(); return; }
    if (changedFiles.some((rel) => C.fileKind(rel) === 'md' || !this.files.has(rel))) this.mdChanged();
    else if (changedFiles.some((rel) => C.fileKind(rel) === 'text')) this.search.touch();
    const summaryChanged = changedFiles.length ? this.rebuildSummary() : false;
    if (changedFiles.length) this.scheduleSave();
    if (changedFiles.length || dirs.size) {
      this.env.emit('book:changed', {
        bookId: this.id,
        full: false,
        dirs: [...dirs],
        files: changedFiles,
        filesChanged,
        summaryChanged,
        snapshot: filesChanged || summaryChanged ? this.snapshot() : null,
      });
    }
  }

  /** 擴充自己寫入檔案後直接更新（不等監看事件） */
  async touched(rel) {
    this.pending.add(rel);
    clearTimeout(this.watchTimer);
    await this.flushWatch();
  }

  /** 把摘要寫回書中；使用者手寫的檔案不覆蓋 */
  async writeSummaryToBook() {
    const o = this.opts;
    const abs = path.join(this.root, o.summaryName);
    let cur = null;
    try { cur = await fs.promises.readFile(abs, 'utf8'); } catch { cur = null; }
    if (cur !== null && !S.isGenerated(cur)) {
      return { status: 'handwritten', file: o.summaryName };
    }
    const next = S.buildSummary({ bookName: this.name, entries: this.meta, includeHeadings: o.includeHeadings, exclude: [o.summaryName] });
    await fs.promises.writeFile(abs, next.markdown, 'utf8');
    await this.touched(o.summaryName);
    return { status: 'written', file: o.summaryName };
  }

  async dispose() {
    this.disposed = true;
    this.unwatch();
    if (this.saveTimer) await this.saveCache().catch(() => {});
    await this.search.dispose().catch(() => {});
  }
}

module.exports = { Book, parseFile, CACHE_VERSION };
