'use strict';
/**
 * 檔案讀寫與操作（路徑都已由 safe-path 驗證成書內的絕對路徑）。
 * - 讀取：UTF-8，去掉 BOM、換行統一成 LF，回傳原本的換行字元與 BOM，存檔時還原
 * - 寫入：帶讀取時的修改時間，檔案已被外部修改時回報衝突而不覆蓋
 * - 刪除：移到系統的垃圾桶（macOS Finder、Windows 資源回收筒、Linux gio trash）
 */
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const MAX_TEXT = 20 * 1024 * 1024;

function detectEol(text) {
  const crlf = (text.match(/\r\n/g) || []).length;
  const lf = (text.match(/\n/g) || []).length - crlf;
  return crlf > lf ? '\r\n' : '\n';
}

/** 解碼文字：回傳 { text（LF）, eol, bom } */
function decode(buf) {
  let s = buf.toString('utf8');
  const bom = s.charCodeAt(0) === 0xfeff;
  if (bom) s = s.slice(1);
  const eol = detectEol(s);
  return { text: eol === '\r\n' ? s.replace(/\r\n/g, '\n') : s, eol, bom };
}

function encode(text, { eol = '\n', bom = false } = {}) {
  let s = String(text);
  if (eol === '\r\n') s = s.replace(/\r?\n/g, '\r\n');
  return (bom ? '\uFEFF' : '') + s;
}

async function readText(abs) {
  const st = await fs.promises.stat(abs);
  if (!st.isFile()) throw new Error('不是檔案');
  if (st.size > MAX_TEXT) return { tooLarge: true, size: st.size, max: MAX_TEXT, mtimeMs: st.mtimeMs };
  const buf = await fs.promises.readFile(abs);
  if (buf.subarray(0, 8000).includes(0)) return { binary: true, size: st.size, mtimeMs: st.mtimeMs };
  return { ...decode(buf), mtimeMs: st.mtimeMs, size: st.size };
}

/**
 * 寫入文字。expectMtime：讀取時的修改時間，和目前不同時回傳 { conflict: true } 不寫入（force 時照寫）。
 */
async function writeText(abs, text, { eol, bom, expectMtime, force = false } = {}) {
  if (!force && expectMtime != null) {
    try {
      const st = await fs.promises.stat(abs);
      if (Math.abs(st.mtimeMs - expectMtime) > 1) return { conflict: true, mtimeMs: st.mtimeMs };
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
  await fs.promises.writeFile(abs, encode(text, { eol, bom }), 'utf8');
  const st = await fs.promises.stat(abs);
  return { mtimeMs: st.mtimeMs, size: st.size };
}

async function createFile(abs, content = '') {
  await fs.promises.mkdir(path.dirname(abs), { recursive: true });
  await fs.promises.writeFile(abs, content, { encoding: 'utf8', flag: 'wx' }).catch((err) => {
    if (err.code === 'EEXIST') throw new Error('已有同名的檔案');
    throw err;
  });
}

async function createDir(abs) {
  try { await fs.promises.mkdir(abs); } catch (err) {
    if (err.code === 'EEXIST') throw new Error('已有同名的資料夾');
    throw err;
  }
}

async function rename(fromAbs, toAbs) {
  const same = fromAbs.toLowerCase() === toAbs.toLowerCase();
  if (!same && fs.existsSync(toAbs)) throw new Error('已有同名的檔案或資料夾');
  await fs.promises.mkdir(path.dirname(toAbs), { recursive: true });
  await fs.promises.rename(fromAbs, toAbs);
}

const run = (cmd, args) => new Promise((resolve, reject) => {
  execFile(cmd, args, { timeout: 30000, windowsHide: true }, (err, stdout, stderr) => (err ? reject(new Error(String(stderr || err.message).trim())) : resolve(stdout)));
});

/** 移到系統的垃圾桶；不支援時丟出例外（不會直接刪除） */
async function trash(abs) {
  if (process.platform === 'darwin') {
    const esc = abs.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    await run('osascript', ['-e', `tell application "Finder" to delete (POSIX file "${esc}" as alias)`]);
  } else if (process.platform === 'win32') {
    const isDir = fs.statSync(abs).isDirectory();
    const ps = `Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::${isDir ? 'DeleteDirectory' : 'DeleteFile'}($env:MDBOOK_TRASH, 'OnlyErrorDialogs', 'SendToRecycleBin')`;
    await new Promise((resolve, reject) => {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 30000, windowsHide: true, env: { ...process.env, MDBOOK_TRASH: abs } }, (err, so, se) => (err ? reject(new Error(String(se || err.message).trim())) : resolve()));
    });
  } else {
    await run('gio', ['trash', abs]);
  }
  if (fs.existsSync(abs)) throw new Error('無法移到垃圾桶');
}

module.exports = { decode, encode, detectEol, readText, writeText, createFile, createDir, rename, trash, MAX_TEXT };
