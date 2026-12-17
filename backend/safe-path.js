'use strict';
/**
 * 所有從畫面傳來的路徑都經過這裡：相對於書根目錄的 posix 路徑 → 絕對路徑。
 * - 拒絕 ..、絕對路徑、NUL 字元
 * - 以 realpath 確認仍在書的根目錄底下（擋符號連結跳出去）；檔案還不存在時檢查最近一層存在的上層資料夾
 */
const fs = require('fs');
const path = require('path');

class PathError extends Error {
  constructor(message) { super(message); this.code = 'MDBOOK_PATH'; }
}

const isWin = process.platform === 'win32';
const norm = (p) => (isWin ? p.toLowerCase() : p);

/** child 是否在 parent 之內（或相同）；兩者都要是絕對路徑 */
function inside(parent, child) {
  const rel = path.relative(norm(parent), norm(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** 驗證相對路徑的格式，回傳正規化的 posix 路徑（'' 表示根目錄） */
function cleanRel(rel) {
  if (rel == null) return '';
  if (typeof rel !== 'string') throw new PathError('路徑格式不正確');
  if (rel.includes('\0')) throw new PathError('路徑格式不正確');
  const s = rel.replace(/\\/g, '/');
  if (s.startsWith('/') || /^[a-z]:/i.test(s)) throw new PathError('只能使用書中的相對路徑');
  const out = [];
  for (const seg of s.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') throw new PathError('路徑不在書的資料夾內');
    out.push(seg);
  }
  return out.join('/');
}

const realCache = new Map();
function realRoot(root) {
  let r = realCache.get(root);
  if (!r) {
    try { r = fs.realpathSync.native(root); } catch { r = path.resolve(root); }
    realCache.set(root, r);
  }
  return r;
}

/**
 * 相對路徑 → 絕對路徑，並確認在書的根目錄內。mustExist 為 false 時允許檔案不存在（建立新檔用）。
 */
function resolveIn(root, rel, { mustExist = true } = {}) {
  const r = cleanRel(rel);
  const abs = r ? path.join(root, ...r.split('/')) : root;
  const rootReal = realRoot(root);
  let probe = abs;
  for (;;) {
    let real;
    try { real = fs.realpathSync.native(probe); } catch (err) {
      if (err.code !== 'ENOENT' || mustExist) throw new PathError(err.code === 'ENOENT' ? `找不到：${r || '（根目錄）'}` : `無法存取：${r}`);
      const up = path.dirname(probe);
      if (up === probe) throw new PathError('路徑不在書的資料夾內');
      probe = up;
      continue;
    }
    if (!inside(rootReal, real)) throw new PathError('路徑不在書的資料夾內');
    return abs;
  }
}

const toRel = (root, abs) => path.relative(root, abs).split(path.sep).join('/');

module.exports = { resolveIn, cleanRel, inside, toRel, PathError };
