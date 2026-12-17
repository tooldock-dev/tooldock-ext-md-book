// @ts-check
'use strict';
/**
 * 連結圖（反向連結、斷掉的連結報告）。資料來自摘要暫存中每篇記錄的連結（lk）、純文字路徑（rf）與錨點（an），
 * 不需要讀檔；檔案有變動時整份重建（幾千篇 < 50 ms）。
 */
const fs = require('fs');
const path = require('path');
const C = require('../ui/md-core');
const S = require('../ui/search-core');

/** 錨點比對：GitHub 風格 slug；連結中的錨點可能大小寫不同或沒有轉成 slug */
function anchorOk(anchors, hash) {
  if (!hash) return true;
  if (/^(L\d+(-L?\d+)?|page=\d+.*)$/i.test(hash)) return true; // 行號、PDF 頁碼
  const set = anchors instanceof Set ? anchors : new Set(anchors);
  return set.has(hash) || set.has(hash.toLowerCase()) || set.has(C.slugBase(hash));
}

class LinkGraph {
  /**
   * @param {{ root: string, files: Map<string, { kind: string }>, meta: Map<string, any> }} book
   */
  constructor(book) {
    this.root = book.root;
    /** @type {Map<string, { from: string, line: number, href: string, hash: string, auto: boolean }[]>} 目標 → 連到它的地方 */
    this.inbound = new Map();
    /** @type {{ from: string, line: number, href: string, target?: string, hash?: string, kind: string }[]} */
    this.out = [];
    const fileSet = new Set(book.files.keys());
    const nameIndex = C.buildNameIndex(fileSet);
    const add = (target, e) => {
      let a = this.inbound.get(target);
      if (!a) { a = []; this.inbound.set(target, a); }
      a.push(e);
    };
    for (const [from, m] of book.meta) {
      for (const [href, line] of m.lk || []) {
        const r = C.resolveLink(from, href, this.root);
        if (r.type === 'anchor') { this.out.push({ from, line, href, target: from, hash: r.hash, kind: 'anchor' }); continue; }
        if (r.type !== 'local') continue;
        let target = r.path;
        if (r.dir || !fileSet.has(target)) {
          // 資料夾連結：資料夾中的 README／index
          const idx = ['README.md', 'readme.md', 'index.md', 'Readme.md'].map((n) => (target ? `${target.replace(/\/$/, '')}/${n}` : n)).find((x) => fileSet.has(x));
          if (idx) target = idx;
        }
        this.out.push({ from, line, href, target, hash: r.hash, kind: r.dir ? 'dir' : 'local' });
        if (fileSet.has(target) && target !== from) add(target, { from, line, href, hash: r.hash, auto: false });
      }
      for (const [p, hash, line] of m.rf || []) {
        const hit = C.resolvePathRef(from, p, fileSet, nameIndex);
        if (hit && hit.rel !== from) add(hit.rel, { from, line, href: p, hash, auto: true });
      }
    }
  }

  /** 連到 rel 的文件（每篇一筆，列出所有行號），依路徑排序 */
  backlinks(rel) {
    const byFrom = new Map();
    for (const e of this.inbound.get(rel) || []) {
      let g = byFrom.get(e.from);
      if (!g) { g = { from: e.from, lines: [], auto: true }; byFrom.set(e.from, g); }
      if (!g.lines.includes(e.line)) g.lines.push(e.line);
      if (!e.auto) g.auto = false;
    }
    return [...byFrom.values()].sort((a, b) => C.naturalCompare(a.from, b.from));
  }

  /**
   * 斷掉的連結：找不到的檔案（書中沒有、磁碟上也沒有）、找不到的錨點（目標是 Markdown 時）
   * @param {Map<string, any>} meta
   */
  check(meta, fileSet) {
    const out = [];
    const existsCache = new Map();
    const exists = (rel) => {
      if (fileSet.has(rel)) return true;
      let v = existsCache.get(rel);
      if (v === undefined) {
        try { v = fs.existsSync(path.join(this.root, rel)); } catch { v = false; }
        existsCache.set(rel, v);
      }
      return v;
    };
    let checked = 0;
    for (const l of this.out) {
      checked++;
      const target = /** @type {string} */ (l.target);
      if (l.kind !== 'anchor' && !exists(target.replace(/\/$/, '') || '.')) {
        out.push({ from: l.from, line: l.line, href: l.href, reason: 'file', target });
        continue;
      }
      if (l.hash && C.fileKind(target) === 'md') {
        const m = meta.get(target);
        if (m && m.an && !anchorOk(m.an, l.hash)) out.push({ from: l.from, line: l.line, href: l.href, reason: 'anchor', target, hash: l.hash });
      }
    }
    out.sort((a, b) => C.naturalCompare(a.from, b.from) || a.line - b.line);
    return { broken: out, checked };
  }
}

/* ───────────── 重新命名時改寫連結 ───────────── */

const encAll = (p) => encodeURI(p).replace(/[#?]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/**
 * 依原本連結的寫法產生新的網址：保留錨點、./ 開頭、/ 開頭（書的根目錄）、file:///、編碼方式
 * @param {string} orig 原本的網址 @param {string} fromNew 連結所在文件的新路徑 @param {string} targetNew 目標的新路徑
 */
function rewriteHref(orig, fromNew, targetNew, { dir = false, root = '' } = {}) {
  const hashAt = orig.indexOf('#');
  const hash = hashAt >= 0 ? orig.slice(hashAt) : '';
  const encodedStyle = /%[0-9A-F]{2}/i.test(hashAt >= 0 ? orig.slice(0, hashAt) : orig) && !/[^\x00-\x7f]/.test(orig);
  const enc = (p) => (encodedStyle ? encAll(p) : C.linkPath(p));
  const tail = dir ? '/' : '';
  if (/^file:\/\//i.test(orig)) {
    const abs = `${String(root).replace(/\\/g, '/').replace(/\/+$/, '')}/${targetNew}`;
    return `file://${/^[a-z]:\//i.test(abs) ? '/' : ''}${encAll(abs)}${tail}${hash}`;
  }
  if (orig.startsWith('/')) return `/${enc(targetNew)}${tail}${hash}`;
  const from = C.dirOf(fromNew).split('/').filter(Boolean);
  const to = targetNew.split('/').filter(Boolean);
  let k = 0;
  while (k < from.length && k < to.length - (dir ? 0 : 1) && from[k] === to[k]) k++;
  let rel = [...from.slice(k).map(() => '..'), ...to.slice(k)].join('/');
  if (!rel) rel = '.';
  if (orig.startsWith('./') && !rel.startsWith('../') && rel !== '.') rel = `./${rel}`;
  return `${enc(rel)}${tail}${hash}`;
}

/**
 * 重新命名（或移動）from → to 時，要改寫的連結。只讀有可能受影響的文件（摘要暫存中的連結先篩選）。
 * @param {{ root: string, meta: Map<string, any>, files: Map<string, any> }} book
 * @param {(rel: string) => Promise<string>} readText
 * @returns {Promise<{ files: { rel: string, newRel: string, matches: { offset: number, text: string, rep: string, line: number }[] }[], links: number, textRefs: number }>}
 */
async function planRename(book, from, to, readText) {
  const affected = (x) => x === from || x.startsWith(`${from}/`);
  const mapRel = (x) => (affected(x) ? to + x.slice(from.length) : x);
  const out = [];
  let links = 0;
  for (const [src, m] of book.meta) {
    const lk = m.lk || [];
    const srcMoves = affected(src) && C.dirOf(mapRel(src)) !== C.dirOf(src);
    const maybe = lk.some(([href]) => {
      const r = C.resolveLink(src, href, book.root);
      return r.type === 'local' && (affected(r.path) || srcMoves);
    });
    if (!maybe) continue;
    let text;
    try { text = await readText(src); } catch { continue; }
    const srcNew = mapRel(src);
    const matches = [];
    for (const h of S.findLinkHrefs(text)) {
      const r = C.resolveLink(src, h.href, book.root);
      if (r.type !== 'local') continue;
      if (!affected(r.path) && !srcMoves) continue;
      if (!affected(r.path) && h.href.startsWith('/')) continue; // 書根目錄開頭的連結：目標沒動就不用改
      if (!affected(r.path) && /^file:/i.test(h.href)) continue;
      const rep = rewriteHref(h.href, srcNew, mapRel(r.path), { dir: r.dir, root: book.root });
      if (rep === h.href) continue;
      matches.push({ offset: h.offset, text: h.href, rep, line: h.line });
    }
    if (matches.length) { out.push({ rel: src, newRel: srcNew, matches }); links += matches.length; }
  }
  // 文字中的路徑（自動連結）不改寫，只回報數量
  let textRefs = 0;
  const g = new LinkGraph(book);
  for (const [target, list] of g.inbound) if (affected(target)) textRefs += list.filter((e) => e.auto).length;
  return { files: out, links, textRefs };
}

module.exports = { LinkGraph, anchorOk, rewriteHref, planRename };
