'use strict';
/**
 * 預覽用的本機圖片與 PDF：畫面在 tbx-ext:// 頁面裡讀不到 file:，由這裡讀檔。
 * 做法同程式碼編輯器的 backend/preview.js：只允許圖片格式、單張上限、依修改時間快取（LRU）。
 * 路徑的安全檢查（在書的資料夾內、符號連結）由呼叫端先以 safe-path 完成。
 */
const fs = require('fs');
const path = require('path');

const MAX_IMAGE = 20 * 1024 * 1024;
const MAX_PDF = 100 * 1024 * 1024;
const CACHE_MAX = 64;
const CACHE_BYTES = 128 * 1024 * 1024;

const IMAGE_MIME = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  bmp: 'image/bmp', ico: 'image/x-icon', svg: 'image/svg+xml', avif: 'image/avif',
};

const cache = new Map(); // abs → { mtimeMs, size, url }
let cacheBytes = 0;

const mimeOf = (p) => IMAGE_MIME[path.extname(p).slice(1).toLowerCase()] || null;

function remember(abs, entry) {
  const old = cache.get(abs);
  if (old) { cacheBytes -= old.url.length; cache.delete(abs); }
  cache.set(abs, entry);
  cacheBytes += entry.url.length;
  while (cache.size > CACHE_MAX || cacheBytes > CACHE_BYTES) {
    const [k, v] = cache.entries().next().value;
    cache.delete(k);
    cacheBytes -= v.url.length;
  }
}

/** 圖片 → { url（data:）, size, mtimeMs }；不允許或讀不到時丟出例外（訊息給使用者看） */
async function imageDataUrl(abs) {
  const mime = mimeOf(abs);
  if (!mime) throw new Error(`不支援的圖片格式：${path.basename(abs)}`);
  let st;
  try { st = await fs.promises.stat(abs); } catch { throw new Error(`找不到圖片：${path.basename(abs)}`); }
  if (!st.isFile()) throw new Error(`找不到圖片：${path.basename(abs)}`);
  if (st.size > MAX_IMAGE) throw new Error(`圖片超過 ${MAX_IMAGE / 1024 / 1024} MB：${path.basename(abs)}`);
  const hit = cache.get(abs);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
    cache.delete(abs);
    cache.set(abs, hit);
    return { url: hit.url, size: st.size, mtimeMs: st.mtimeMs };
  }
  const url = `data:${mime};base64,${(await fs.promises.readFile(abs)).toString('base64')}`;
  remember(abs, { mtimeMs: st.mtimeMs, size: st.size, url });
  return { url, size: st.size, mtimeMs: st.mtimeMs };
}

/** PDF → { base64, size, mtimeMs } 或 { tooLarge, size, max } */
async function readPdf(abs) {
  const st = await fs.promises.stat(abs);
  if (!st.isFile()) throw new Error('找不到 PDF');
  if (st.size > MAX_PDF) return { tooLarge: true, size: st.size, max: MAX_PDF, mtimeMs: st.mtimeMs };
  const buf = await fs.promises.readFile(abs);
  return { base64: buf.toString('base64'), size: st.size, mtimeMs: st.mtimeMs };
}

module.exports = { imageDataUrl, readPdf, mimeOf, MAX_IMAGE, MAX_PDF };
