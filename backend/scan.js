'use strict';
/**
 * 走訪書的資料夾：
 * - scanBook：完整走訪一次，列出 Markdown、圖片、PDF 與各自的修改時間、大小（摘要、快速開啟用）
 *   同時進行的 stat 有上限；遇到被忽略的資料夾整個不進去；資料夾的符號連結不跟進（避免迴圈）
 * - listDir：檔案樹的延遲展開，只讀一層
 */
const fs = require('fs');
const path = require('path');
const C = require('../ui/md-core');

const CONCURRENCY = 64;

/** 有限並行的工作佇列 */
function pool(limit) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= limit || !queue.length) return;
    active++;
    const { fn, resolve, reject } = queue.shift();
    fn().then(resolve, reject).finally(() => { active--; next(); });
  };
  return (fn) => new Promise((resolve, reject) => { queue.push({ fn, resolve, reject }); next(); });
}

/**
 * 回傳 { files: Map<rel, { kind, mtimeMs, size }>, truncated, dirs }
 * kinds：要收錄的種類（預設 md、image、pdf、text）
 */
async function scanBook(root, ignorer, { maxFiles = 20000, kinds = ['md', 'image', 'pdf', 'text'] } = {}) {
  const files = new Map();
  let dirs = 0;
  let truncated = false;
  const run = pool(CONCURRENCY);

  async function walk(dirRel) {
    if (truncated) return;
    let ents;
    try { ents = await fs.promises.readdir(dirRel ? path.join(root, dirRel) : root, { withFileTypes: true }); } catch { return; }
    dirs++;
    const names = new Set(ents.map((e) => e.name));
    const frame = ignorer.frame(dirRel, names);
    const subdirs = [];
    const stats = [];
    for (const e of ents) {
      const rel = dirRel ? `${dirRel}/${e.name}` : e.name;
      let isDir = e.isDirectory();
      if (e.isSymbolicLink()) {
        // 檔案的符號連結照常收錄（讀取時會再檢查是否在書內）；資料夾的符號連結不跟進
        try { if ((await fs.promises.stat(path.join(root, rel))).isDirectory()) continue; } catch { continue; }
        isDir = false;
      }
      if (ignorer.ignored(rel, isDir, frame)) continue;
      if (isDir) { subdirs.push(rel); continue; }
      const kind = C.fileKind(e.name);
      if (!kinds.includes(kind)) continue;
      if (files.size >= maxFiles) { truncated = true; break; }
      files.set(rel, null);
      stats.push(run(async () => {
        try {
          const st = await fs.promises.stat(path.join(root, rel));
          files.set(rel, { kind, mtimeMs: st.mtimeMs, size: st.size });
        } catch { files.delete(rel); }
      }));
    }
    await Promise.all([...stats, ...subdirs.map((d) => walk(d))]);
  }

  await walk('');
  for (const [k, v] of files) if (!v) files.delete(k);
  return { files, truncated, dirs };
}

/**
 * 一層的內容：[{ name, rel, dir, kind }]，資料夾在前、自然排序。
 * showOther 為 false 時只列 Markdown、圖片、PDF。
 */
async function listDir(root, dirRel, ignorer, { showOther = false } = {}) {
  const abs = dirRel ? path.join(root, dirRel) : root;
  const ents = await fs.promises.readdir(abs, { withFileTypes: true });
  const names = new Set(ents.map((e) => e.name));
  const frame = ignorer.frame(dirRel, names);
  const out = [];
  for (const e of ents) {
    const rel = dirRel ? `${dirRel}/${e.name}` : e.name;
    let isDir = e.isDirectory();
    if (e.isSymbolicLink()) {
      try { isDir = (await fs.promises.stat(path.join(abs, e.name))).isDirectory(); } catch { continue; }
      if (isDir) continue;
    }
    if (ignorer.ignored(rel, isDir, frame)) continue;
    const kind = isDir ? 'dir' : C.fileKind(e.name);
    if (!isDir && !showOther && kind === 'other') continue;
    out.push({ name: e.name, rel, dir: isDir, kind });
  }
  out.sort((a, b) => (a.dir !== b.dir ? (a.dir ? -1 : 1) : C.naturalCompare(a.name, b.name)));
  return out;
}

module.exports = { scanBook, listDir, pool };
