// @ts-check
'use strict';
/**
 * 連結圖（反向連結、斷掉的連結報告）。資料來自摘要暫存中每篇記錄的連結（lk）、純文字路徑（rf）與錨點（an），
 * 不需要讀檔；檔案有變動時整份重建（幾千篇 < 50 ms）。
 */
const fs = require('fs');
const path = require('path');
const C = require('../ui/md-core');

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

module.exports = { LinkGraph, anchorOk };
