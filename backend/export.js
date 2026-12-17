// @ts-check
'use strict';
/**
 * 匯出 PDF（整本書、資料夾或一篇，依摘要順序）與分享用的表格擷取（M3）。
 *
 * 整份 HTML 在後端組成，交給平台的 ctx.render.pdf（隱藏的 Chromium 視窗排版，中文用系統字型）：
 * - 每篇一個 <section>，從新的一頁開始；標題 id 加上文件編號避免重複，書中文件之間的連結換成 PDF 內的跳轉
 * - 圖片換成相對於書根目錄的路徑（baseDir = 書的資料夾，平台只允許讀取這個資料夾）
 * - 程式碼以 highlight.js 上色；數學式以 KaTeX 轉成 HTML（字型內嵌）
 * - Mermaid 需要瀏覽器才能繪製：先留位置，由畫面畫成 SVG 後再填入（轉換頁面不執行 JavaScript）
 */
const fs = require('fs');
const path = require('path');
const C = require('../ui/md-core');
const R = require('../ui/md-render');

const EXT_ROOT = path.join(__dirname, '..');
const MAX_HTML = 9.5 * 1024 * 1024; // 平台上限 10 MB

let mdr = null;
let hljs = null;
let katex = null;
const md = () => { if (!mdr) mdr = R.create(require('../ui/vendor/markdown-it.min.js')); return mdr; };
const hl = () => { if (!hljs) hljs = require('highlight.js/lib/common'); return hljs; };
const kx = () => { if (!katex) katex = require('../ui/vendor/katex/katex.min.js'); return katex; };

const escHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const unescHtml = (s) => String(s).replace(/&(lt|gt|quot|#39|amp);/g, (m, k) => ({ lt: '<', gt: '>', quot: '"', '#39': "'", amp: '&' }[k]));

const LANG_ALIAS = { js: 'javascript', ts: 'typescript', sh: 'bash', shell: 'bash', zsh: 'bash', yml: 'yaml', py: 'python', rb: 'ruby', html: 'xml', vue: 'xml', kt: 'kotlin', rs: 'rust', cs: 'csharp', 'c#': 'csharp', 'c++': 'cpp', md: 'markdown', golang: 'go' };

/** KaTeX 樣式＋字型（data: URL 內嵌，轉換頁面不能讀取書以外的檔案） */
let katexCss = null;
function katexStyle() {
  if (katexCss === null) {
    const dir = path.join(EXT_ROOT, 'ui', 'vendor', 'katex');
    katexCss = fs.readFileSync(path.join(dir, 'katex.min.css'), 'utf8').replace(/src:([^;}]*)/g, (all, list) => {
      const m = /url\(fonts\/([^)]+\.woff2)\)/.exec(list);
      if (!m) return all;
      const b64 = fs.readFileSync(path.join(dir, 'fonts', m[1])).toString('base64');
      return `src:url(data:font/woff2;base64,${b64}) format("woff2")`;
    });
  }
  return katexCss;
}

const BOOK_CSS = `
.cover { display: flex; flex-direction: column; justify-content: center; min-height: 80vh; }
.cover .book-title { font-size: 30pt; font-weight: 700; margin-bottom: 12pt; }
.cover .book-meta { color: #666; }
.toc { break-before: page; }
.toc .toc-title { font-size: 18pt; font-weight: 700; margin-bottom: 10pt; }
.toc ol { list-style: none; padding: 0; margin: 0; }
.toc li { margin: 3pt 0; }
.toc li a { color: inherit; text-decoration: none; }
.toc .dir { margin-top: 8pt; color: #666; font-weight: 600; }
section.doc { break-before: page; }
.doc-path { color: #888; font-size: 8pt; margin-bottom: 4pt; }
.mermaid-view { text-align: center; margin: 0 0 12pt; break-inside: avoid; }
.mermaid-view svg { max-width: 100%; height: auto; }
.math-block { text-align: center; margin: 0 0 12pt; overflow: hidden; }
.page-break { break-after: page; }
img { max-width: 100%; }
`;

/**
 * 組成 HTML。
 * @param {{ root: string, name: string, meta: Map<string, any>, files: Map<string, any> }} book
 * @param {string[]} rels 依順序
 * @param {(rel: string) => Promise<string>} readText
 * @param {{ title: string, cover?: boolean }} o
 * @returns {Promise<{ html: string, css: string, mermaid: string[], docs: number, bytes: number, missing: string[] }>}
 */
async function buildHtml(book, rels, readText, o) {
  const index = new Map(rels.map((rel, k) => [rel, k]));
  const mermaid = [];
  const missing = [];
  let hasMath = false;
  const parts = [];
  const titleOf = (rel) => (book.meta.get(rel) && book.meta.get(rel).title) || C.titleFromName(C.baseName(rel));

  for (let k = 0; k < rels.length; k++) {
    const rel = rels[k];
    let text;
    try { text = await readText(rel); } catch { missing.push(rel); continue; }
    let html = md().render(text);
    const did = `d${k}`;
    // 標題 id 加上文件編號
    html = html.replace(/<(h[1-6])([^>]*?) id="([^"]*)"/g, (m, tag, attrs, id) => `<${tag}${attrs} id="${did}-${id}"`);
    // 連結：書中的文件 → PDF 內跳轉；同一篇的錨點；其他本機檔案只保留文字
    html = html.replace(/<a ([^>]*?)href="([^"]*)"([^>]*)>/g, (m, pre, hrefEsc, post) => {
      const attrs = pre + post;
      const href = unescHtml(hrefEsc);
      if (/data-ext="1"/.test(attrs)) return `<a href="${hrefEsc}">`;
      if (/data-anchor="1"/.test(attrs) || href.startsWith('#')) return `<a href="#${did}-${escHtml(C.slugBase(decodeSafe(href.slice(1))) || '')}">`;
      const r = C.resolveLink(rel, href, book.root);
      if (r.type === 'local') {
        let target = r.path;
        if (r.dir || !index.has(target)) {
          const idx = ['README.md', 'readme.md', 'index.md'].map((n) => (target ? `${target}/${n}` : n)).find((x) => index.has(x));
          if (idx) target = idx;
        }
        if (index.has(target)) {
          const tk = index.get(target);
          return `<a href="#d${tk}${r.hash ? `-${escHtml(C.slugBase(r.hash))}` : ''}">`;
        }
      }
      return '<a>';
    });
    // 圖片：相對於書根目錄
    html = html.replace(/<img ([^>]*?)data-local="([^"]*)"([^>]*)>/g, (m, pre, srcEsc, post) => {
      const r = C.resolveLink(rel, unescHtml(srcEsc), book.root);
      if (r.type !== 'local') return `<img ${pre}${post}>`;
      return `<img ${pre}src="${escHtml(C.linkPath(r.path))}"${post.replace(/ loading="lazy"/, '')}>`;
    });
    html = html.replace(/<img ([^>]*?)data-remote="([^"]*)"/g, '<img $1src="$2"');
    // 程式碼上色、Mermaid 位置
    html = html.replace(/<pre([^>]*)><code class="language-([^"]+)" data-lang="[^"]*">([\s\S]*?)<\/code><\/pre>/g, (m, attrs, lang, body) => {
      if (lang === 'mermaid') { mermaid.push(unescHtml(body)); return `<div class="mermaid-slot" data-i="${mermaid.length - 1}"></div>`; }
      const id = LANG_ALIAS[lang] || lang;
      if (!hl().getLanguage(id) || body.length > 200000) return m;
      try { return `<pre${attrs}><code class="hljs language-${escHtml(id)}">${hl().highlight(unescHtml(body), { language: id, ignoreIllegals: true }).value}</code></pre>`; } catch { return m; }
    });
    // 數學式
    html = html.replace(/<div class="math-block"([^>]*?) data-tex="([^"]*)">[\s\S]*?<\/div>/g, (m, attrs, tex) => {
      hasMath = true;
      return `<div class="math-block"${attrs}>${kx().renderToString(unescHtml(tex), { displayMode: true, throwOnError: false, output: 'html' })}</div>`;
    });
    html = html.replace(/<span class="math" data-tex="([^"]*)">[\s\S]*?<\/span>/g, (m, tex) => {
      hasMath = true;
      return kx().renderToString(unescHtml(tex), { throwOnError: false, output: 'html' });
    });
    const hasH1 = /^\s*<h1[\s>]/.test(html);
    parts.push(`<section class="doc" id="${did}">${rels.length > 1 ? `<div class="doc-path">${escHtml(rel)}</div>` : ''}${hasH1 ? '' : `<h1 id="${did}-title">${escHtml(titleOf(rel))}</h1>`}\n${html}</section>`);
  }

  let head = '';
  if (o.cover && rels.length > 1) {
    const date = new Date().toISOString().slice(0, 10);
    head += `<div class="cover"><div class="book-title">${escHtml(o.title)}</div><div class="book-meta">${rels.length} 篇 · ${date}</div></div>`;
    let lastDir = null;
    const items = rels.map((rel, k) => {
      if (missing.includes(rel)) return '';
      const dir = C.dirOf(rel);
      const dirHead = dir !== lastDir && dir ? `<li class="dir">${escHtml(dir)}</li>` : '';
      lastDir = dir;
      return `${dirHead}<li style="margin-left:${dir ? 12 : 0}pt"><a href="#d${k}">${escHtml(titleOf(rel))}</a></li>`;
    }).join('');
    head += `<nav class="toc"><div class="toc-title">目錄</div><ol>${items}</ol></nav>`;
  }
  const html = `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><title>${escHtml(o.title)}</title></head><body>${head}${parts.join('\n')}</body></html>`;
  let css = fs.readFileSync(path.join(EXT_ROOT, 'node_modules', 'highlight.js', 'styles', 'github.css'), 'utf8') + BOOK_CSS;
  if (hasMath) css += katexStyle();
  return { html, css, mermaid, docs: rels.length - missing.length, bytes: Buffer.byteLength(html), missing };
}

function decodeSafe(s) { try { return decodeURIComponent(s); } catch { return s; } }

/** Mermaid 的 SVG 填回位置（畫面畫好的；沒有的保留原始碼） */
function fillMermaid(html, sources, svgs) {
  return html.replace(/<div class="mermaid-slot" data-i="(\d+)"><\/div>/g, (m, i) => {
    const svg = svgs && svgs[Number(i)];
    if (svg && /^\s*<svg[\s>]/.test(svg)) return `<div class="mermaid-view">${svg}</div>`;
    return `<pre><code>${escHtml(sources[Number(i)] || '')}</code></pre>`;
  });
}

/* ───────────── 表格（分享成 tooldock.table） ───────────── */

const NUM_RE = /^-?(0|[1-9]\d{0,14})(\.\d+)?$/;

function plain(inline) {
  if (!inline || !inline.children) return '';
  let out = '';
  for (const t of inline.children) {
    if (t.type === 'text') out += t.content;
    else if (t.type === 'text_special' || t.type === 'code_inline' || t.type === 'math_inline') out += t.content;
    else if (t.type === 'softbreak' || t.type === 'hardbreak') out += ' ';
    else if (t.type === 'image') out += plain(t);
  }
  return out.trim();
}

/** 文件中的表格：[{ name, line, columns, rows }] */
function tables(text) {
  const toks = md().md.parse(R.hideFrontMatter(String(text || '')), {});
  const out = [];
  let heading = '';
  let cur = null;
  let row = null;
  let inHead = false;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.type === 'heading_open') heading = plain(toks[i + 1]);
    else if (t.type === 'table_open') cur = { line: t.map ? t.map[0] + 1 : 0, head: [], rows: [] };
    else if (!cur) continue;
    else if (t.type === 'thead_open') inHead = true;
    else if (t.type === 'thead_close') inHead = false;
    else if (t.type === 'tr_open') row = [];
    else if ((t.type === 'th_open' || t.type === 'td_open') && row) row.push(plain(toks[i + 1]));
    else if (t.type === 'tr_close' && row) { if (inHead) cur.head = row; else cur.rows.push(row); row = null; }
    else if (t.type === 'table_close') {
      const n = out.length + 1;
      const seen = new Map();
      const columns = cur.head.map((h, ci) => {
        const b = h || `欄位${ci + 1}`;
        const k = seen.get(b) || 0;
        seen.set(b, k + 1);
        return k ? `${b}(${k + 1})` : b;
      });
      out.push({ name: heading ? `${heading}（表 ${n}）` : `表 ${n}`, line: cur.line, columns, rows: cur.rows.map((r) => columns.map((_, ci) => r[ci] ?? '')) });
      cur = null;
    }
  }
  return out;
}

/** 表格 → tooldock.table：整欄都是數字時轉成 int／float，其餘為文字 */
function toTablePayload(t) {
  const types = t.columns.map((_, ci) => {
    const vals = t.rows.map((r) => r[ci]).filter((v) => v !== '');
    if (!vals.length || !vals.every((v) => NUM_RE.test(v))) return 'string';
    return vals.every((v) => /^-?\d+$/.test(v)) ? 'int' : 'float';
  });
  return {
    columns: t.columns.map((name, i) => ({ name, type: types[i] })),
    rows: t.rows.map((r) => r.map((v, i) => (v === '' ? null : types[i] === 'string' ? v : Number(v)))),
  };
}

module.exports = { buildHtml, fillMermaid, tables, toTablePayload, MAX_HTML, katexStyle };
