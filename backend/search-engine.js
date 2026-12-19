// @ts-check
'use strict';
/**
 * 全文索引與整本書搜尋、取代（設計文件〈索引〉〈搜尋與取代〉）。在 worker thread 中執行（search-worker.js），
 * 不支援 worker 時由 search.js 直接在後端執行。
 *
 * 索引：以「標題區段」為單位的倒排索引。
 * - 詞項：英數字整個字、中日韓文字單字＋二字詞（search-core.js）；標題的詞頻 ×3、檔名 ×2
 * - 詞項編號 → posting（Int32Array，可成長）：元素是 區段id × 64 + min(詞頻, 63)，依區段 id 遞增
 *   （新區段的 id 一定比較大，所以只要附加），查詢時以合併的方式求交集
 * - 刪除：區段標成 null，查詢時略過；存檔時若超過 30% 已刪除才整理
 * - 存檔：gzip（JSON 表頭＋以差值 varint 編碼的 posting），載入時不重新斷詞
 * 查詢：所有詞的詞項都要出現 → BM25 排序 → 依序讀原文確認（片語、排除、大小寫、整個字）並取前後文，
 *       分批回傳（每批最多 50 個區段，或用完時間預算就先回傳），原文不放在索引中（最近讀過的檔案以 LRU 快取）。
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const S = require('../ui/search-core');
const C = require('../ui/md-core');
const files = require('./files');
const { resolveIn } = require('./safe-path');

const INDEX_VERSION = 3;
const MAX_INDEX_BYTES = 5 * 1024 * 1024; // 單一檔案超過時不建索引（列在略過清單）
const W_TITLE = 3;
const W_NAME = 2;
const K1 = 1.2;
const B = 0.75;
const PAGE = 50;
const BUDGET_MS = 60; // 一批結果的時間預算（之後先回傳，畫面要下一批時繼續）
const MAX_PREFIX_TERMS = 300;
const MAX_REPLACE_MATCHES = 5000;
const UNDO_KEEP = 10;

class LRU {
  constructor(max) { this.max = max; this.map = new Map(); }
  get(k) { const v = this.map.get(k); if (v !== undefined) { this.map.delete(k); this.map.set(k, v); } return v; }
  set(k, v) { this.map.delete(k); this.map.set(k, v); while (this.map.size > this.max) this.map.delete(this.map.keys().next().value); }
  delete(k) { this.map.delete(k); }
  clear() { this.map.clear(); }
}

/* ───────────── varint ───────────── */

class ByteWriter {
  constructor(size) { this.buf = new Uint8Array(Math.max(1024, size)); this.n = 0; }
  ensure(k) {
    if (this.n + k <= this.buf.length) return;
    const b = new Uint8Array(Math.max(this.buf.length * 2, this.n + k));
    b.set(this.buf.subarray(0, this.n));
    this.buf = b;
  }
  varint(v) {
    this.ensure(8);
    while (v >= 128) { this.buf[this.n++] = (v % 128) | 128; v = Math.floor(v / 128); }
    this.buf[this.n++] = v;
  }
}

class SearchEngine {
  /**
   * @param {{ root: string, dir: string, progress?: (p: object) => void }} o  dir：這本書的資料夾（ctx.paths.data/books/<id>）
   */
  constructor(o) {
    this.root = o.root;
    this.dir = o.dir;
    this.file = path.join(o.dir, 'index.bin.gz');
    this.progress = o.progress || (() => {});
    this.reset();
    this.textCache = new LRU(200);
    this.lastQuery = null;
    /** 目前的檔案清單（含標題、標籤；索引建立前也能比對檔名） */
    this.list = [];
    this.ready = false;
  }

  reset() {
    /** @type {Map<string, { m: number, z: number, s: number[], skip?: boolean }>} */
    this.files = new Map();
    /** @type {Array<{ f: string, a: string, p: string, l: number, e: number, n: number } | null>} */
    this.secs = [];
    /** @type {Map<string, number>} 詞項 → 編號 */
    this.terms = new Map();
    /** @type {string[]} */
    this.termList = [];
    /** @type {Int32Array[]} posting（可能比實際長度大，實際長度在 pN） */
    this.pA = [];
    /** @type {number[]} */
    this.pN = [];
    this.cnt = new Int32Array(1024);
    this.sorted = null; // 排序後的詞項（前綴比對用）
    this.newTerms = [];
    this.totalLen = 0;
    this.live = 0;
    this.dirty = false;
  }

  abs(rel) { return resolveIn(this.root, rel); }

  /** rel → 檔案清單中的項目（標題、標籤） */
  listMap() {
    if (this._listFor !== this.list) { this._listFor = this.list; this._listMap = new Map(this.list.map((x) => [x.rel, x])); }
    return this._listMap;
  }

  /* ───────────── 詞項與 posting ───────────── */

  termId(t) {
    let id = this.terms.get(t);
    if (id === undefined) {
      id = this.termList.length;
      this.terms.set(t, id);
      this.termList.push(t);
      this.pA.push(new Int32Array(2));
      this.pN.push(0);
      if (this.sorted) this.newTerms.push(t);
      if (id >= this.cnt.length) { const c = new Int32Array(this.cnt.length * 2); c.set(this.cnt); this.cnt = c; }
    }
    return id;
  }

  append(tid, v) {
    let a = this.pA[tid];
    const n = this.pN[tid];
    if (n === a.length) {
      const b = new Int32Array(Math.max(4, n * 2));
      b.set(a);
      a = b;
      this.pA[tid] = b;
    }
    a[n] = v;
    this.pN[tid] = n + 1;
  }

  /** @returns {Int32Array} 實際長度的 posting（不複製） */
  posting(tid) { return this.pA[tid].subarray(0, this.pN[tid]); }

  /* ───────────── 存檔 ───────────── */

  async load() {
    let buf;
    try { buf = await fs.promises.readFile(this.file); } catch { return false; }
    try {
      const raw = zlib.gunzipSync(buf);
      const hl = raw.readUInt32LE(0);
      const head = JSON.parse(raw.toString('utf8', 4, 4 + hl));
      if (head.v !== INDEX_VERSION || head.root !== this.root) return false;
      this.reset();
      // 檔案：[rel, mtime, size, skip, [區段 id…], [錨點, 標題路徑, 起始行, 結束行, 長度, …]]
      this.secs = new Array(head.nsecs).fill(null);
      for (const [rel, m, z, skip, ids, flat] of head.files) {
        this.files.set(rel, { m, z, s: ids, skip: !!skip });
        for (let k = 0; k < ids.length; k++) {
          const b = k * 5;
          this.secs[ids[k]] = { f: rel, a: flat[b], p: flat[b + 1], l: flat[b + 2], e: flat[b + 3], n: flat[b + 4] };
        }
      }
      this.termList = head.terms ? head.terms.split('\n') : [];
      const T = this.termList.length;
      this.terms = new Map();
      for (let i = 0; i < T; i++) this.terms.set(this.termList[i], i);
      // posting：每個詞項 varint(長度)、再來每個元素 varint(與前一個區段 id 的差 × 64 + 詞頻)
      const bytes = raw.subarray(4 + hl);
      const all = new Int32Array(head.total);
      this.pA = new Array(T);
      this.pN = new Array(T);
      let pos = 0;
      let off = 0;
      const rd = () => {
        let v = 0;
        let mul = 1;
        let b;
        do { b = bytes[pos++]; v += (b & 127) * mul; mul *= 128; } while (b & 128);
        return v;
      };
      for (let t = 0; t < T; t++) {
        const len = rd();
        let prev = 0;
        for (let k = 0; k < len; k++) {
          const v = rd();
          const id = prev + Math.floor(v / 64);
          all[off + k] = id * 64 + (v % 64);
          prev = id;
        }
        this.pA[t] = all.subarray(off, off + len);
        this.pN[t] = len;
        off += len;
      }
      let c = 1024;
      while (c < T) c *= 2;
      this.cnt = new Int32Array(c);
      for (const s of this.secs) if (s) { this.live++; this.totalLen += s.n; }
      return true;
    } catch {
      this.reset();
      return false;
    }
  }

  /** 存檔（已刪除的區段超過 30% 時先整理） */
  async save() {
    if (!this.dirty) return;
    if (this.secs.length - this.live > this.secs.length * 0.3) this.compact();
    const T = this.termList.length;
    let total = 0;
    for (let t = 0; t < T; t++) total += this.pN[t];
    const w = new ByteWriter(total * 3 + T * 2);
    for (let t = 0; t < T; t++) {
      const p = this.posting(t);
      w.varint(p.length);
      let prev = 0;
      for (let k = 0; k < p.length; k++) {
        const id = p[k] >> 6;
        w.varint((id - prev) * 64 + (p[k] & 63));
        prev = id;
      }
    }
    const head = Buffer.from(JSON.stringify({
      v: INDEX_VERSION,
      root: this.root,
      total,
      nsecs: this.secs.length,
      files: [...this.files].map(([rel, f]) => {
        const flat = [];
        for (const id of f.s) { const x = /** @type {any} */ (this.secs[id]); flat.push(x.a, x.p, x.l, x.e, x.n); }
        return [rel, f.m, f.z, f.skip ? 1 : 0, f.s, flat];
      }),
      terms: this.termList.join('\n'),
    }), 'utf8');
    const len = Buffer.alloc(4);
    len.writeUInt32LE(head.length, 0);
    const gz = zlib.gzipSync(Buffer.concat([len, head, w.buf.subarray(0, w.n)]), { level: 1 });
    await fs.promises.mkdir(this.dir, { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    await fs.promises.writeFile(tmp, gz);
    await fs.promises.rename(tmp, this.file);
    this.dirty = false;
  }

  /** 去掉已刪除的區段並重新編號（沒有區段的詞項保留，長度為 0） */
  compact() {
    const map = new Int32Array(this.secs.length).fill(-1);
    const next = [];
    for (let i = 0; i < this.secs.length; i++) if (this.secs[i]) { map[i] = next.length; next.push(this.secs[i]); }
    for (const f of this.files.values()) f.s = f.s.map((id) => map[id]).filter((id) => id >= 0);
    for (let t = 0; t < this.termList.length; t++) {
      const p = this.posting(t);
      const out = new Int32Array(p.length);
      let n = 0;
      for (let k = 0; k < p.length; k++) {
        const id = map[p[k] >> 6];
        if (id >= 0) out[n++] = id * 64 + (p[k] & 63);
      }
      this.pA[t] = n === p.length ? out : out.slice(0, Math.max(2, n));
      this.pN[t] = n;
    }
    this.secs = next;
    this.live = next.length;
    this.lastQuery = null;
  }

  /* ───────────── 建立與更新 ───────────── */

  /**
   * 和目前的檔案清單比對，只重新建立有變動的檔案（僅 Markdown 與純文字／log 檔，排除圖片、PDF 與其他）。
   * @param {{ rel: string, kind?: string, mtimeMs: number, size: number, title?: string, tags?: string[] }[]} list
   */
  async sync(list) {
    const clean = list.filter(isSearchableKind);
    this.list = clean;
    const want = new Map(clean.map((x) => [x.rel, x]));
    for (const rel of [...this.files.keys()]) if (!want.has(rel)) this.removeFile(rel);
    const todo = clean.filter((x) => { const f = this.files.get(x.rel); return !f || f.m !== x.mtimeMs || f.z !== x.size; });
    const total = todo.length;
    let done = 0;
    let last = Date.now();
    this.progress({ done, total, ready: this.ready && !total });
    // 讀檔與斷詞交錯：先開始讀下一個檔案
    const read = (x) => (x.size <= MAX_INDEX_BYTES ? files.readText(this.abs(x.rel)).then((d) => d.text ?? null, () => null) : Promise.resolve(null));
    let next = todo.length ? read(todo[0]) : null;
    for (let i = 0; i < todo.length; i++) {
      const text = await next;
      next = i + 1 < todo.length ? read(todo[i + 1]) : null;
      this.indexFile(todo[i], text);
      done++;
      if (Date.now() - last > 150) { last = Date.now(); this.progress({ done, total, ready: false }); }
    }
    if (total) this.dirty = true;
    if (this.removedAny) { this.dirty = true; this.removedAny = false; }
    this.ready = true;
    this.lastQuery = null;
    this.progress({ done, total, ready: true });
    return { indexed: total, files: this.files.size, sections: this.live, terms: this.termList.length };
  }

  removeFile(rel) {
    const f = this.files.get(rel);
    if (!f) return;
    for (const id of f.s) {
      const s = this.secs[id];
      if (s) { this.totalLen -= s.n; this.secs[id] = null; this.live--; }
    }
    this.files.delete(rel);
    this.textCache.delete(rel);
    this.removedAny = true;
    this.lastQuery = null;
  }

  /** @param {{ rel: string, mtimeMs: number, size: number }} x @param {string | null} text */
  indexFile(x, text) {
    this.removeFile(x.rel);
    const entry = { m: x.mtimeMs, z: x.size, s: [], skip: text == null };
    this.files.set(x.rel, entry);
    this.textCache.delete(x.rel);
    if (text == null) return;
    const { sections } = S.splitFileSections(x.rel, text);
    const nlines = S.norm(text).split('\n'); // NFKC、小寫不會改變行數
    const cnt = this.cnt;
    const touched = [];
    let w = 1;
    let n = 0;
    const add = (t) => {
      const tid = this.termId(t);
      const c = this.cnt; // termId 可能換了更大的陣列
      if (c[tid] === 0) touched.push(tid);
      c[tid] += w;
    };
    const addBody = (t) => { add(t); n++; };
    const nameNorm = S.norm(C.baseName(x.rel).replace(/\.[^.]+$/, ''));
    for (let k = 0; k < sections.length; k++) {
      const sec = sections[k];
      n = 0;
      w = 1;
      for (let i = sec.line - 1; i < sec.end - 1 && i < nlines.length; i++) S.eachTokenNorm(nlines[i], addBody);
      w = W_TITLE - 1; // 標題那一行在內文已算過一次
      if (sec.title) S.eachTokenNorm(S.norm(sec.title), add);
      w = W_NAME;
      if (k === 0) S.eachTokenNorm(nameNorm, add);
      const id = this.secs.length;
      const len = Math.max(1, n);
      this.secs.push({ f: x.rel, a: sec.slug, p: sec.path.join(' › '), l: sec.line, e: sec.end, n: len });
      this.live++;
      this.totalLen += len;
      entry.s.push(id);
      const c = this.cnt;
      for (const tid of touched) {
        this.append(tid, id * 64 + Math.min(63, c[tid]));
        c[tid] = 0;
      }
      touched.length = 0;
    }
    void cnt;
  }

  /* ───────────── 查詢 ───────────── */

  /** 以 prefix 開頭的詞項編號（英數字的前綴比對） */
  termsWithPrefix(prefix) {
    if (!this.sorted) { this.sorted = [...this.termList].sort(); this.newTerms = []; } else if (this.newTerms.length) {
      if (this.newTerms.length > 2000) this.sorted = [...this.termList].sort();
      else {
        for (const t of this.newTerms) {
          let lo = 0;
          let hi = this.sorted.length;
          while (lo < hi) { const m = (lo + hi) >> 1; if (this.sorted[m] < t) lo = m + 1; else hi = m; }
          this.sorted.splice(lo, 0, t);
        }
      }
      this.newTerms = [];
    }
    const a = this.sorted;
    let lo = 0;
    let hi = a.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] < prefix) lo = m + 1; else hi = m; }
    const out = [];
    for (let i = lo; i < a.length && a[i].startsWith(prefix) && out.length < MAX_PREFIX_TERMS; i++) out.push(/** @type {number} */ (this.terms.get(a[i])));
    return out;
  }

  /**
   * 一個查詢詞項的 posting（依區段 id 遞增；前綴比對時合併多個詞項、詞頻相加）
   * @param {{ t: string, prefix: boolean }} tok @returns {Int32Array}
   */
  postingsFor(tok) {
    const tids = tok.prefix ? this.termsWithPrefix(tok.t) : (this.terms.has(tok.t) ? [/** @type {number} */ (this.terms.get(tok.t))] : []);
    if (!tids.length) return new Int32Array(0);
    if (tids.length === 1) return this.posting(tids[0]);
    let total = 0;
    for (const t of tids) total += this.pN[t];
    const all = new Int32Array(total);
    let off = 0;
    for (const t of tids) { all.set(this.posting(t), off); off += this.pN[t]; }
    all.sort();
    // 同一個區段合併（詞頻相加，最多 63）
    let n = 0;
    for (let k = 0; k < all.length; k++) {
      if (n && (all[n - 1] >> 6) === (all[k] >> 6)) {
        const id = all[k] >> 6;
        all[n - 1] = id * 64 + Math.min(63, (all[n - 1] & 63) + (all[k] & 63));
      } else all[n++] = all[k];
    }
    return all.subarray(0, n);
  }

  /** 讀檔（LRU 快取）：{ lines, nf }（nf：NFKC 後的各行，用到時才算） */
  async readCached(rel) {
    let t = this.textCache.get(rel);
    if (t === undefined) {
      let text = '';
      try { const d = await files.readText(this.abs(rel)); text = d.text || ''; } catch { text = ''; }
      t = { text, lines: text.split('\n'), nf: null };
      this.textCache.set(rel, t);
    }
    return t;
  }

  /**
   * 搜尋。cursor：上一批回傳的 next（同一個查詢繼續往下）。
   * @param {string} q @param {{ caseSensitive?: boolean, word?: boolean, regex?: boolean, target?: 'all' | 'files' | 'content', include?: string, exclude?: string, cursor?: number }} o
   */
  async query(q, o = {}) {
    const t0 = Date.now();
    const pq = S.parseQuery(q, { regex: !!o.regex });
    if (pq.error) return { error: pq.error, docs: [], docsTotal: 0, items: [], next: null };
    const target = o.target === 'files' || o.target === 'content' ? o.target : 'all';
    const pos = pq.terms.filter((x) => !x.neg);
    const neg = pq.terms.filter((x) => x.neg);
    const qPath = S.compilePathFilter({ include: pq.paths, exclude: pq.excludePaths });
    const oPath = S.compilePathFilter({ include: o.include, exclude: o.exclude });
    const lm = this.listMap();
    const okCache = new Map();
    const fileOk = (rel) => {
      let v = okCache.get(rel);
      if (v !== undefined) return v;
      const f = lm.get(rel);
      v = isSearchableKind(f || { rel }) && qPath.test(rel) && oPath.test(rel);
      if (v && pq.tags.length) {
        const tags = ((f && f.tags) || []).map((x) => String(x).toLowerCase());
        if (!pq.tags.every((t) => tags.includes(t))) v = false;
      }
      okCache.set(rel, v);
      return v;
    };
    if (pq.regex) {
      if (target === 'files') {
        const re = new RegExp(pq.regex.source, `${pq.regex.flags.replace(/g/g, '')}${o.caseSensitive || pq.regex.flags.includes('i') ? '' : 'i'}`);
        const matched = this.list
          .filter((x) => fileOk(x.rel) && (re.test(x.rel) || !!(x.title && re.test(x.title))))
          .map((x) => ({ rel: x.rel, title: x.title || '', kind: kindOf(x) }));
        return { docs: matched.slice(0, 200), docsTotal: matched.length, items: [], next: null, total: 0, ms: Date.now() - t0, ready: this.ready, regex: true, filesOnly: true };
      }
      return this.scanRegex(pq, o, fileOk, t0);
    }

    const hasFilter = qPath.active || oPath.active || pq.tags.length > 0;
    const filesOnly = target === 'files' || (target === 'all' && !pos.length && (neg.length > 0 || hasFilter));

    // 文件（檔名、資料夾、標題、標籤）
    const docRes = target === 'content' || o.cursor
      ? { docs: [], total: 0 }
      : this.matchDocs(pos, neg, fileOk, { limit: target === 'files' || !pos.length ? 200 : 30, hasFilter });
    const docs = docRes.docs;
    const docsTotal = docRes.total;

    if (filesOnly || !pos.length) {
      return { docs, docsTotal, items: [], next: null, total: 0, ms: Date.now() - t0, ready: this.ready, filesOnly };
    }
    if (!this.ready) return this.scanLiteral(pq, o, fileOk, docs, docsTotal, t0);

    const key = JSON.stringify([q, !!o.caseSensitive, !!o.word, String(o.include || ''), String(o.exclude || ''), target]);
    let ranked;
    if (this.lastQuery && this.lastQuery.key === key) ranked = this.lastQuery.ranked;
    else {
      ranked = this.rank(pos, neg, fileOk, o);
      this.lastQuery = { key, ranked };
    }
    const m = this.matchers(pos, neg, o);
    const items = [];
    let i = o.cursor || 0;
    for (; i < ranked.length && items.length < PAGE; i++) {
      if (Date.now() - t0 > BUDGET_MS && (items.length || Date.now() - t0 > BUDGET_MS * 3)) break;
      const sec = this.secs[ranked[i]];
      if (!sec) continue;
      const hit = await this.verify(sec, m, o);
      if (hit) items.push(hit);
    }
    return { docs, docsTotal, items, next: i < ranked.length ? i : null, total: ranked.length, ms: Date.now() - t0, ready: true, filesOnly: false };
  }

  matchers(pos, neg, o) {
    const ms = pos.map((x) => S.termMatcher(x.text, o));
    return {
      pos: ms,
      neg: neg.map((x) => S.termMatcher(x.text, o)),
      any: new RegExp(ms.map((r) => `(?:${r.source})`).join('|'), ms[0] ? ms[0].flags : 'giu'),
    };
  }

  /** 候選區段（所有詞項都出現）依 BM25 排序 → 區段 id 陣列 */
  rank(pos, neg, fileOk, o) {
    const N = Math.max(1, this.live);
    const avg = this.totalLen / N || 1;
    const lists = [];
    for (const term of pos) for (const tok of S.queryTokens(term.text)) lists.push(this.postingsFor(tok));
    if (!lists.length) return new Int32Array(0);
    lists.sort((a, b) => a.length - b.length);
    // 候選：最短的 posting，依序和其他 posting 求交集（兩者都依 id 遞增）
    const first = lists[0];
    let ids = new Int32Array(first.length);
    let score = new Float64Array(first.length);
    let n = 0;
    const bm = (tf, len, idf) => idf * ((tf * (K1 + 1)) / (tf + K1 * (1 - B + (B * len) / avg)));
    const idfOf = (df) => Math.log(1 + (N - df + 0.5) / (df + 0.5));
    let idf = idfOf(first.length);
    for (let k = 0; k < first.length; k++) {
      const id = first[k] >> 6;
      const sec = this.secs[id];
      if (!sec || !fileOk(sec.f)) continue;
      ids[n] = id;
      score[n] = bm(first[k] & 63, sec.n, idf);
      n++;
    }
    for (let li = 1; li < lists.length && n; li++) {
      const p = lists[li];
      idf = idfOf(p.length);
      let j = 0;
      let m = 0;
      for (let k = 0; k < n; k++) {
        const id = ids[k];
        // 往前找到 >= id 的位置（差距大時用二分搜尋）
        if (j < p.length && (p[j] >> 6) < id) {
          let lo = j;
          let step = 1;
          while (lo + step < p.length && (p[lo + step] >> 6) < id) { lo += step; step *= 2; }
          let hi = Math.min(p.length, lo + step + 1);
          lo += 1;
          while (lo < hi) { const mid = (lo + hi) >> 1; if ((p[mid] >> 6) < id) lo = mid + 1; else hi = mid; }
          j = lo;
        }
        if (j < p.length && (p[j] >> 6) === id) {
          ids[m] = id;
          score[m] = score[k] + bm(p[j] & 63, /** @type {any} */ (this.secs[id]).n, idf);
          m++;
        }
      }
      n = m;
    }
    // 排除：只有一個詞項的排除詞，索引就能確定（不分大小寫、不是整個字時）
    if (!o.caseSensitive && !o.word) {
      for (const term of neg) {
        const toks = S.queryTokens(term.text);
        if (toks.length !== 1) continue;
        const p = this.postingsFor(toks[0]);
        if (!p.length) continue;
        const bad = new Set();
        for (let k = 0; k < p.length; k++) bad.add(p[k] >> 6);
        let m = 0;
        for (let k = 0; k < n; k++) if (!bad.has(ids[k])) { ids[m] = ids[k]; score[m] = score[k]; m++; }
        n = m;
      }
    }
    ids = ids.subarray(0, n);
    score = score.subarray(0, n);
    const order = new Uint32Array(n);
    for (let k = 0; k < n; k++) order[k] = k;
    const sc = score;
    const sortedIdx = Array.from(order).sort((a, b) => sc[b] - sc[a] || ids[a] - ids[b]);
    const out = new Int32Array(n);
    for (let k = 0; k < n; k++) out[k] = ids[sortedIdx[k]];
    return out;
  }

  /** 讀原文確認區段真的符合（片語、排除），並取前後文 */
  async verify(sec, m, o) {
    const doc = await this.readCached(sec.f);
    let lines = doc.lines;
    if (!o.caseSensitive) {
      if (!doc.nf) doc.nf = doc.text.normalize('NFKC').split('\n');
      lines = doc.nf;
    }
    const from = sec.l - 1;
    const to = Math.min(sec.e - 1, lines.length);
    let hay = lines.slice(from, to).join('\n');
    // 和索引一致：第一個區段另外比對檔名
    if (sec.l === 1) hay += `\n${C.baseName(sec.f).replace(/\.[^.]+$/, '').normalize('NFKC')}`;
    for (const re of m.pos) { re.lastIndex = 0; if (!re.test(hay)) return null; }
    for (const re of m.neg) { re.lastIndex = 0; if (re.test(hay)) return null; }
    // 前後文：符合的行（最多 3 行）
    const snippets = [];
    for (let i = from; i < to && snippets.length < 3; i++) {
      m.any.lastIndex = 0;
      if (m.any.test(lines[i])) snippets.push({ line: i + 1, ...S.snippet(lines[i], m.any) });
    }
    return { rel: sec.f, slug: sec.a, path: sec.p, line: sec.l, snippets };
  }

  /** 檔名、資料夾、標題、標籤符合所有詞的文件 */
  matchDocs(pos, neg, fileOk, { limit = 30, hasFilter = false } = {}) {
    if (!pos.length && !neg.length) {
      if (!hasFilter) return { docs: [], total: 0 };
      const all = this.list.filter((x) => fileOk(x.rel));
      return { docs: all.slice(0, limit).map((x) => ({ rel: x.rel, title: x.title || '', kind: kindOf(x) })), total: all.length };
    }
    const out = [];
    const ms = pos.map((x) => S.termMatcher(x.text));
    const ns = neg.map((x) => S.termMatcher(x.text));
    for (const x of this.list) {
      if (!fileOk(x.rel)) continue;
      const hay = `${x.rel} ${x.title || ''} ${(x.tags || []).join(' ')}`.normalize('NFKC');
      if (!ms.every((re) => { re.lastIndex = 0; return re.test(hay); })) continue;
      if (ns.some((re) => { re.lastIndex = 0; return re.test(hay); })) continue;
      const name = `${C.baseName(x.rel)} ${x.title || ''}`.normalize('NFKC');
      const nameHit = ms.every((re) => { re.lastIndex = 0; return re.test(name); });
      out.push({ rel: x.rel, title: x.title || '', kind: kindOf(x), score: (nameHit ? 10 : 0) - x.rel.length / 1000 });
      if (out.length >= 2000) break;
    }
    out.sort((a, b) => b.score - a.score);
    return { docs: out.slice(0, limit).map(({ rel, title, kind }) => ({ rel, title, kind })), total: out.length };
  }

  /** 索引建立完成前：逐檔讀取比對（不排序，依檔案順序） */
  async scanLiteral(pq, o, fileOk, docs, docsTotal, t0) {
    const m = this.matchers(pq.terms.filter((x) => !x.neg), pq.terms.filter((x) => x.neg), o);
    const items = [];
    let i = o.cursor || 0;
    for (; i < this.list.length && items.length < PAGE; i++) {
      if (Date.now() - t0 > BUDGET_MS * 2) break;
      const x = this.list[i];
      if (!fileOk(x.rel) || x.size > MAX_INDEX_BYTES) continue;
      const doc = await this.readCached(x.rel);
      for (const sec of S.splitFileSections(x.rel, doc.text).sections) {
        const hit = await this.verify({ f: x.rel, a: sec.slug, p: sec.path.join(' › '), l: sec.line, e: sec.end, n: 1 }, m, o);
        if (hit) items.push(hit);
      }
    }
    return { docs, docsTotal, items, next: i < this.list.length ? i : null, total: null, ms: Date.now() - t0, ready: false, filesOnly: false };
  }

  /** 規則運算式：逐檔比對（不使用索引） */
  async scanRegex(pq, o, fileOk, t0) {
    const re = new RegExp(pq.regex.source, `g${pq.regex.flags.replace(/g/g, '')}${o.caseSensitive || pq.regex.flags.includes('i') ? '' : 'i'}`);
    const items = [];
    let i = o.cursor || 0;
    let scanned = 0;
    for (; i < this.list.length && items.length < PAGE; i++) {
      if (Date.now() - t0 > BUDGET_MS * 2) break;
      const x = this.list[i];
      if (!fileOk(x.rel) || x.size > MAX_INDEX_BYTES) continue;
      const doc = await this.readCached(x.rel);
      scanned++;
      re.lastIndex = 0;
      if (!re.test(doc.text)) continue;
      const lines = doc.lines;
      for (const sec of S.splitFileSections(x.rel, doc.text).sections) {
        const snippets = [];
        for (let k = sec.line - 1; k < sec.end - 1 && k < lines.length && snippets.length < 3; k++) {
          re.lastIndex = 0;
          if (re.test(lines[k])) snippets.push({ line: k + 1, ...S.snippet(lines[k], re) });
        }
        if (snippets.length) items.push({ rel: x.rel, slug: sec.slug, path: sec.path.join(' › '), line: sec.line, snippets });
      }
    }
    return { docs: [], docsTotal: 0, items, next: i < this.list.length ? i : null, total: null, scanned, ms: Date.now() - t0, ready: this.ready, regex: true, filesOnly: false };
  }

  /* ───────────── 整本書取代 ───────────── */

  /**
   * 列出每一處符合與取代後的結果。
   * @param {{ find: string, replace: string, regex?: boolean, caseSensitive?: boolean, word?: boolean, include?: string, exclude?: string }} o
   */
  async replacePreview(o) {
    const t0 = Date.now();
    if (!o.find) return { files: [], total: 0 };
    let re;
    try { re = S.makeMatcher(o.find, o); } catch (err) { return { error: `規則運算式錯誤：${err.message}`, files: [], total: 0 }; }
    const pf = S.compilePathFilter({ include: o.include, exclude: o.exclude });
    // 一般文字：用索引縮小要讀的檔案
    let cands = this.list.map((x) => x.rel);
    if (!o.regex && this.ready) {
      // 取代是子字串比對：中文二字詞一定在索引中；英數字只有「整個字」時才能用索引
      const toks = S.queryTokens(o.find).filter((t) => !t.prefix || o.word).map((t) => ({ t: t.t, prefix: false }));
      if (toks.length) {
        // 每個詞項出現過的檔案求交集（以檔案為單位：取代不限同一個區段）
        let fileSet = null;
        for (const t of toks) {
          const p = this.postingsFor(t);
          const fs1 = new Set();
          for (let k = 0; k < p.length; k++) { const s = this.secs[p[k] >> 6]; if (s && (!fileSet || fileSet.has(s.f))) fs1.add(s.f); }
          fileSet = fs1;
        }
        const fset = /** @type {Set<string>} */ (fileSet);
        cands = cands.filter((rel) => fset.has(rel));
      }
    }
    const out = [];
    let total = 0;
    for (const rel of cands) {
      if (!pf.test(rel)) continue;
      let doc;
      try { doc = await files.readText(this.abs(rel)); } catch { continue; }
      if (doc.tooLarge || doc.binary) continue;
      const text = doc.text;
      const ms = S.findAll(text, re, MAX_REPLACE_MATCHES - total);
      if (!ms.length) continue;
      const lineStarts = [0];
      for (let k = text.indexOf('\n'); k >= 0; k = text.indexOf('\n', k + 1)) lineStarts.push(k + 1);
      const lineOf = (off) => { let lo = 0; let hi = lineStarts.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (lineStarts[m] <= off) lo = m; else hi = m - 1; } return lo; };
      const matches = ms.map((m) => {
        const li = lineOf(m.index);
        const ls = lineStarts[li];
        const le = li + 1 < lineStarts.length ? lineStarts[li + 1] - 1 : text.length;
        return { offset: m.index, text: m[0], rep: S.expandReplace(o.replace || '', m, !!o.regex), line: li + 1, col: m.index - ls, lineText: text.slice(ls, Math.min(le, ls + 400)) };
      });
      total += matches.length;
      out.push({ rel, mtimeMs: doc.mtimeMs, matches });
      if (total >= MAX_REPLACE_MATCHES) break;
    }
    return { files: out, total, truncated: total >= MAX_REPLACE_MATCHES, ms: Date.now() - t0 };
  }

  /**
   * 寫入勾選的取代：每一處重新確認原文一致才取代（不一致的略過並回報），寫入前備份以便復原。
   * @param {{ rel: string, matches: { offset: number, text: string, rep: string }[] }[]} items
   */
  async replaceApply(items) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const undoDir = path.join(this.dir, 'undo', stamp);
    const record = { time: Date.now(), files: [] };
    const report = { files: 0, replaced: 0, skipped: [], changed: [] };
    for (const it of items) {
      let abs;
      try { abs = this.abs(it.rel); } catch { report.skipped.push({ rel: it.rel, reason: '路徑不在書中' }); continue; }
      let raw;
      try { raw = await fs.promises.readFile(abs); } catch { report.skipped.push({ rel: it.rel, reason: '讀取失敗' }); continue; }
      const doc = files.decode(raw);
      let text = doc.text;
      let n = 0;
      const ms = [...it.matches].sort((a, b) => b.offset - a.offset);
      let prevStart = Infinity;
      for (const m of ms) {
        if (m.offset + m.text.length > prevStart || text.slice(m.offset, m.offset + m.text.length) !== m.text) {
          report.skipped.push({ rel: it.rel, offset: m.offset, reason: '原文已變更' });
          continue;
        }
        text = text.slice(0, m.offset) + m.rep + text.slice(m.offset + m.text.length);
        prevStart = m.offset;
        n++;
      }
      if (!n) continue;
      await fs.promises.mkdir(undoDir, { recursive: true });
      const backup = path.join(undoDir, `${record.files.length}.bak`);
      await fs.promises.writeFile(backup, raw);
      const enc = files.encode(text, { eol: doc.eol, bom: doc.bom });
      await fs.promises.writeFile(abs, enc, 'utf8');
      record.files.push({ rel: it.rel, backup: path.basename(backup), hash: sha1(Buffer.from(enc, 'utf8')) });
      report.files++;
      report.replaced += n;
      report.changed.push(it.rel);
      this.textCache.delete(it.rel);
    }
    if (record.files.length) {
      await fs.promises.writeFile(path.join(undoDir, 'undo.json'), JSON.stringify(record));
      await this.pruneUndo();
    }
    report.canUndo = record.files.length > 0;
    return report;
  }

  async undoDirs() {
    const base = path.join(this.dir, 'undo');
    let names = [];
    try { names = (await fs.promises.readdir(base)).sort(); } catch { return []; }
    return names.map((n) => path.join(base, n));
  }

  async pruneUndo() {
    const dirs = await this.undoDirs();
    for (const d of dirs.slice(0, Math.max(0, dirs.length - UNDO_KEEP))) await fs.promises.rm(d, { recursive: true, force: true });
  }

  /** 上一次取代的資訊（沒有時 null） */
  async lastUndo() {
    const dirs = await this.undoDirs();
    const d = dirs[dirs.length - 1];
    if (!d) return null;
    try {
      const rec = JSON.parse(await fs.promises.readFile(path.join(d, 'undo.json'), 'utf8'));
      return { time: rec.time, files: rec.files.length };
    } catch { return null; }
  }

  /** 復原上一次取代：檔案仍是取代後的內容才還原（之後又被修改的略過並回報） */
  async undo() {
    const dirs = await this.undoDirs();
    const d = dirs[dirs.length - 1];
    if (!d) return { restored: 0, skipped: [], changed: [] };
    const rec = JSON.parse(await fs.promises.readFile(path.join(d, 'undo.json'), 'utf8'));
    const out = { restored: 0, skipped: [], changed: [] };
    for (const f of rec.files) {
      let abs;
      try { abs = this.abs(f.rel); } catch { out.skipped.push({ rel: f.rel, reason: '路徑不在書中' }); continue; }
      let cur;
      try { cur = await fs.promises.readFile(abs); } catch { out.skipped.push({ rel: f.rel, reason: '檔案不存在' }); continue; }
      if (sha1(cur) !== f.hash) { out.skipped.push({ rel: f.rel, reason: '取代後又被修改過' }); continue; }
      await fs.promises.writeFile(abs, await fs.promises.readFile(path.join(d, f.backup)));
      this.textCache.delete(f.rel);
      out.restored++;
      out.changed.push(f.rel);
    }
    await fs.promises.rm(d, { recursive: true, force: true });
    return out;
  }
}

const sha1 = (buf) => crypto.createHash('sha1').update(buf).digest('hex');
const kindOf = (x) => (x && x.kind) || C.fileKind(x.rel);
const isSearchableKind = (x) => { const k = kindOf(x); return k === 'md' || k === 'text'; };

module.exports = { SearchEngine, INDEX_VERSION };
