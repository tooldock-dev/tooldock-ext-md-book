/**
 * MD Book 畫面。
 * 效能原則（設計文件〈效能設計〉）：先顯示暫存、背景補齊；只做看得到的部分（虛擬檔案樹、分段繪製、
 * 圖片與程式碼上色進入可視範圍才處理）；編輯器第一次編輯才載入；輸入時只重繪變動的段落。
 * pdf-view.js 依賴這裡的全域：$、$$、td、st、ask、fail、fmtSize、updateStatusBar
 */
'use strict';

const td = window.tooldock;
const C = window.MdCore;
const hljs = window.hljs;
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => td.escape(s);
const mdr = window.MdRender.create(window.markdownit);

/* ───────────── 狀態 ───────────── */

const st = {
  settings: {},
  books: [],
  bookId: null,
  book: null, // book.open 的結果：{ name, root, files, titles, summary, truncated }
  fileSet: new Set(),
  dirSet: new Set(),
  watching: true,
  tabs: [],
  active: null, // 目前分頁的 id
  side: 'files',
  seq: 0,
};

const setting = (k, d) => (st.settings[k] === undefined || st.settings[k] === null || st.settings[k] === '' ? d : st.settings[k]);

/* ───────────── 共用小工具 ───────────── */

function fmtSize(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

const errMsg = (err) => (err && err.message) || String(err);
function fail(err) { console.warn(err); td.toast(errMsg(err), 'error'); }
const toast = (m, type = 'info') => td.toast(m, type);

function debounce(fn, ms) {
  let t = 0;
  const f = (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), typeof ms === 'function' ? ms() : ms); };
  f.cancel = () => clearTimeout(t);
  return f;
}

const idle = window.requestIdleCallback ? (fn) => window.requestIdleCallback(fn, { timeout: 200 }) : (fn) => setTimeout(() => fn({ timeRemaining: () => 8 }), 16);

/** 輸入對話框（不用瀏覽器的 prompt，避免卡住畫面）；取消回傳 null */
function ask(title, value = '', { secret = false, validate, selectBase = false } = {}) {
  const box = $('#modal');
  const form = $('#modalForm');
  const input = $('.m-input', form);
  const err = $('.m-err', form);
  $('.m-title', form).textContent = title;
  input.type = secret ? 'password' : 'text';
  input.value = value;
  err.textContent = '';
  box.hidden = false;
  input.focus();
  if (selectBase) {
    const slash = value.lastIndexOf('/') + 1;
    const dot = value.lastIndexOf('.');
    input.setSelectionRange(slash, dot > slash ? dot : value.length);
  } else input.select();
  return new Promise((resolve) => {
    const done = (v) => { box.hidden = true; form.onsubmit = null; $('[data-m=cancel]', form).onclick = null; box.onkeydown = null; resolve(v); };
    form.onsubmit = (e) => {
      e.preventDefault();
      const v = input.value;
      const msg = validate ? validate(v) : '';
      if (msg) { err.textContent = msg; return; }
      done(v);
    };
    $('[data-m=cancel]', form).onclick = () => done(null);
    box.onkeydown = (e) => { if (e.key === 'Escape') { e.stopPropagation(); done(null); } };
  });
}

async function confirmBox(message, detail, buttons) {
  const r = await td.dialog.message({ type: 'question', message, detail, buttons, defaultId: 0, cancelId: buttons.length - 1 });
  return r.response;
}

/** 從 from 所在資料夾到 to 的相對路徑（Markdown 連結用） */
function relPath(fromRel, toRel) {
  const a = C.dirOf(fromRel).split('/').filter(Boolean);
  const b = toRel.split('/');
  let i = 0;
  while (i < a.length && i < b.length - 1 && a[i] === b[i]) i++;
  return [...a.slice(i).map(() => '..'), ...b.slice(i)].join('/');
}

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.append(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
}

/* ───────────── 程式碼上色（語言延遲載入） ───────────── */

const LANG_ALIAS = {
  js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript', ts: 'typescript', tsx: 'typescript',
  html: 'xml', vue: 'xml', svg: 'xml', golang: 'go', 'c#': 'csharp', cs: 'csharp', 'c++': 'cpp', kt: 'kotlin', rs: 'rust',
  ps1: 'powershell', ps: 'powershell', yml: 'yaml', toml: 'ini', py: 'python', rb: 'ruby', md: 'markdown', bat: 'dos', cmd: 'dos',
  sh: 'bash', shell: 'bash', zsh: 'bash', console: 'bash', dockerfile: 'dockerfile', jsonc: 'json', h: 'c', hpp: 'cpp',
};
const LANG_DEPS = { xml: ['css', 'javascript'], php: ['xml', 'css', 'javascript'], markdown: ['xml'], typescript: ['javascript'] };
const langLoads = new Map();

function ensureLang(id) {
  if (!id || id === 'plaintext' || id === 'text') return Promise.resolve(false);
  if (hljs.getLanguage(id)) return Promise.resolve(true);
  if (!/^[a-z0-9-]+$/.test(id)) return Promise.resolve(false);
  if (!langLoads.has(id)) {
    langLoads.set(id, (async () => {
      try {
        const m = await import(`../node_modules/highlight.js/es/languages/${id}.js`);
        hljs.registerLanguage(id, m.default);
        await Promise.all((LANG_DEPS[id] || []).map(ensureLang));
        return true;
      } catch { return false; }
    })());
  }
  return langLoads.get(id);
}

async function highlightPre(pre) {
  const code = pre.firstElementChild;
  if (!code || code.dataset.hl) return;
  code.dataset.hl = '1';
  const raw = (code.dataset.lang || '').toLowerCase();
  if (!raw) return;
  const id = LANG_ALIAS[raw] || raw;
  if (!(await ensureLang(id))) return;
  if (code.textContent.length > 200000) return;
  try { code.innerHTML = hljs.highlight(code.textContent, { language: id, ignoreIllegals: true }).value; } catch { /* 維持純文字 */ }
}

/* ───────────── 數學式（KaTeX）與 Mermaid：用到時才載入 ───────────── */

const scriptLoads = new Map();
function loadScript(src) {
  if (!scriptLoads.has(src)) {
    scriptLoads.set(src, new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.onload = () => resolve();
      s.onerror = () => { scriptLoads.delete(src); reject(new Error(`無法載入 ${src}`)); };
      document.head.append(s);
    }));
  }
  return scriptLoads.get(src);
}

async function ensureKatex() {
  if (!document.getElementById('katexCss')) {
    const l = document.createElement('link');
    l.id = 'katexCss';
    l.rel = 'stylesheet';
    l.href = 'vendor/katex/katex.min.css';
    document.head.append(l);
  }
  await loadScript('vendor/katex/katex.min.js');
  return window.katex;
}

async function renderMath(el) {
  if (el.dataset.done) return;
  el.dataset.done = '1';
  const tex = el.dataset.tex || '';
  try {
    const katex = await ensureKatex();
    katex.render(tex, el, { displayMode: el.classList.contains('math-block'), throwOnError: false, trust: false, strict: 'ignore', output: 'htmlAndMathml' });
  } catch (err) { el.title = errMsg(err); }
}

const isDark = () => {
  const c = getComputedStyle(document.body).backgroundColor.match(/\d+/g);
  return !!c && (Number(c[0]) * 0.299 + Number(c[1]) * 0.587 + Number(c[2]) * 0.114) < 128;
};
let mermaidReady = null;
let mermaidSeq = 0;
function ensureMermaid() {
  if (!mermaidReady) {
    mermaidReady = loadScript('vendor/mermaid/mermaid.min.js').then(() => {
      const m = window.mermaid;
      // strict：圖表中的 HTML 與點擊事件都不執行
      m.initialize({ startOnLoad: false, securityLevel: 'strict', theme: isDark() ? 'dark' : 'default', fontFamily: 'inherit' });
      return m;
    }, (err) => { mermaidReady = null; throw err; });
  }
  return mermaidReady;
}

/** ```mermaid 程式碼區塊 → 圖；失敗時保留原文並顯示錯誤 */
async function renderMermaid(pre) {
  const code = pre.firstElementChild;
  if (!code || code.dataset.hl) return;
  code.dataset.hl = '1';
  const src = code.textContent;
  const id = `mdbook-mmd-${++mermaidSeq}`;
  try {
    const m = await ensureMermaid();
    const { svg } = await m.render(id, src);
    if (!pre.isConnected) return;
    const box = document.createElement('div');
    box.className = 'mermaid-view';
    box.innerHTML = svg;
    box.dataset.line = pre.dataset.line || '';
    box.title = '雙擊顯示原始碼';
    box.addEventListener('dblclick', () => { box.replaceWith(pre); pre.classList.add('mermaid-src'); });
    pre.replaceWith(box);
  } catch (err) {
    pre.classList.add('mermaid-err');
    pre.dataset.err = `Mermaid：${String((err && err.message) || err).split('\n')[0]}`;
    // 失敗時 mermaid 會在 body 留下暫存的元素
    for (const x of [document.getElementById(id), document.getElementById(`d${id}`)]) if (x && !x.closest('#app')) x.remove();
  }
}

/* ───────────── 預覽（分段繪製、增量更新） ───────────── */

const FIRST_CHUNKS = 3; // 第一次繪製時同步放進畫面的段數，其餘閒置時補上

class Preview {
  /** @param {{ rel: string }} ctxDoc 連結解析的基準文件 */
  constructor(ctxDoc, scroll, art) {
    this.ctx = ctxDoc;
    this.scroll = scroll;
    this.art = art;
    this.chunks = []; // { key, el, line }
    this.gen = 0;
    this.complete = true;
    this.waiters = [];
    this.lineMap = null;
    this.headEls = null;
    this.io = new IntersectionObserver((entries) => {
      for (const en of entries) {
        if (!en.isIntersecting) continue;
        this.io.unobserve(en.target);
        const t = en.target;
        if (t.tagName === 'IMG') loadImage(t, this.ctx);
        else if (t.classList.contains('math') || t.classList.contains('math-block')) renderMath(t);
        else if (t.firstElementChild && t.firstElementChild.dataset.lang === 'mermaid') renderMermaid(t);
        else highlightPre(t);
      }
    }, { root: scroll, rootMargin: '150% 0px' });
  }

  /** 轉換並更新畫面；只替換 key 改變的段落 */
  render(text) {
    const gen = ++this.gen;
    // 第一次開啟大文件：先轉換開頭一段顯示，完整的轉換在閒置時進行（分段的位置由內容決定，前面的段落會沿用）
    if (!this.chunks.some((c) => c.el)) {
      const head = window.MdRender.firstScreen(text);
      if (head !== null) {
        this.apply(mdr.renderChunks(head), gen, true);
        this.complete = false;
        idle(() => { if (gen === this.gen) { this.gen++; this.apply(mdr.renderChunks(text, this.knownKeys()), this.gen, false); } });
        return;
      }
    }
    this.apply(mdr.renderChunks(text, this.knownKeys()), gen, !this.chunks.some((c) => c.el));
  }

  knownKeys() { return new Set(this.chunks.filter((c) => c.el).map((c) => c.key)); }

  apply(next, gen, initial) {
    this.lineMap = null;
    this.headEls = null;
    // 第一次繪製還沒補完的段落不在畫面上，不能沿用
    const old = this.chunks.filter((c) => c.el);
    let p = 0;
    while (p < old.length && p < next.length && old[p].key === next[p].key) p++;
    let s = 0;
    while (s < old.length - p && s < next.length - p && old[old.length - 1 - s].key === next[next.length - 1 - s].key) s++;
    const before = s ? old[old.length - s].el : null;
    // 中間被替換的段落：key 相同的（例如段落移動）沿用原本的元素
    const pool = new Map();
    for (const c of old.slice(p, old.length - s)) { if (!pool.has(c.key)) pool.set(c.key, []); pool.get(c.key).push(c.el); }
    const middle = next.slice(p, next.length - s).map((c) => {
      const reuse = pool.get(c.key);
      return { ...c, el: reuse && reuse.length ? reuse.shift() : null };
    });
    for (const els of pool.values()) for (const el of els) el.remove();
    const kept = [...old.slice(0, p), ...middle, ...old.slice(old.length - s)];
    for (let i = 0; i < kept.length; i++) kept[i].line = next[i].line;
    this.chunks = kept;
    const make = (c) => {
      if (c.el) return c.el;
      const el = document.createElement('div');
      el.className = 'chunk';
      el.innerHTML = c.html || '';
      c.el = el;
      c.html = null;
      c.fresh = true;
      return el;
    };
    const insertNow = initial && middle.length > FIRST_CHUNKS ? middle.slice(0, FIRST_CHUNKS) : middle;
    const frag = document.createDocumentFragment();
    for (const c of insertNow) frag.append(make(c));
    this.art.insertBefore(frag, before);
    for (const c of insertNow) if (c.fresh) { c.fresh = false; this.process(c.el); }
    for (const c of kept) if (c.el) c.el.dataset.l0 = c.line;
    if (insertNow.length === middle.length) { this.finish(); return; }
    // 其餘段落在閒置時補上，第一屏不必等整份文件
    this.complete = false;
    let i = insertNow.length;
    const step = (dl) => {
      if (gen !== this.gen) return;
      const f = document.createDocumentFragment();
      const added = [];
      do {
        const c = middle[i++];
        f.append(make(c));
        c.el.dataset.l0 = c.line;
        if (c.fresh) { c.fresh = false; added.push(c.el); }
      } while (i < middle.length && dl.timeRemaining() > 2);
      this.art.insertBefore(f, before);
      for (const el of added) this.process(el);
      if (i < middle.length) idle(step);
      else this.finish();
    };
    idle(step);
  }

  finish() {
    this.complete = true;
    this.lineMap = null;
    this.headEls = null;
    const w = this.waiters.splice(0);
    for (const fn of w) fn();
  }

  /** 全部段落都放進畫面後執行（捲到錨點、搜尋用） */
  whenComplete(fn) { if (this.complete) fn(); else this.waiters.push(fn); }

  /** 一段新放進畫面的內容：圖片、程式碼延遲處理；標示斷掉的連結 */
  process(el) {
    for (const img of el.querySelectorAll('img[data-local], img[data-remote]')) this.io.observe(img);
    for (const pre of el.querySelectorAll('pre > code[data-lang]')) if (pre.dataset.lang) this.io.observe(pre.parentElement);
    for (const m of el.querySelectorAll('.math, .math-block')) this.io.observe(m);
    for (const a of el.querySelectorAll('a[data-href]')) markLink(a, this.ctx.rel);
    autoLinkPaths(el, this.ctx.rel);
  }

  /** 最上層區塊與它的原始行號（捲動同步用），依位置排序 */
  blocks() {
    if (!this.lineMap) {
      const out = [];
      for (const c of this.chunks) {
        if (!c.el) continue;
        for (const b of c.el.children) {
          const rel = Number(b.dataset.line);
          if (rel) out.push({ line: c.line + rel - 1, el: b });
        }
      }
      this.lineMap = out;
    }
    return this.lineMap;
  }

  headings() {
    if (!this.headEls) this.headEls = $$('h1[id], h2[id], h3[id], h4[id]', this.art);
    return this.headEls;
  }

  /** 原始行號（可以有小數）→ 捲到對應的位置 */
  scrollToLine(lineF) {
    const bl = this.blocks();
    if (!bl.length) return;
    let lo = 0;
    let hi = bl.length - 1;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (bl[m].line <= lineF) lo = m; else hi = m - 1; }
    const a = bl[lo];
    const b = bl[lo + 1];
    let y = a.el.offsetTop;
    if (b && b.line > a.line && lineF > a.line) y += (b.el.offsetTop - a.el.offsetTop) * Math.min(1, (lineF - a.line) / (b.line - a.line));
    this.scroll.scrollTop = Math.max(0, y - 8);
  }

  /** 目前捲動位置 → 原始行號（可以有小數） */
  lineAtTop() {
    const bl = this.blocks();
    if (!bl.length) return 1;
    const y = this.scroll.scrollTop + 8;
    let lo = 0;
    let hi = bl.length - 1;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (bl[m].el.offsetTop <= y) lo = m; else hi = m - 1; }
    const a = bl[lo];
    const b = bl[lo + 1];
    if (!b || y <= a.el.offsetTop) return a.line;
    const span = b.el.offsetTop - a.el.offsetTop;
    return a.line + (span > 0 ? ((y - a.el.offsetTop) / span) * (b.line - a.line) : 0);
  }

  scrollToAnchor(hash) {
    this.whenComplete(() => {
      const id = String(hash || '');
      const el = id && (this.art.querySelector(`[id="${CSS.escape(id)}"]`) || this.art.querySelector(`[id="${CSS.escape(id.toLowerCase())}"]`));
      if (el) { this.scroll.scrollTop = Math.max(0, el.offsetTop - 8); flash(el); }
      else if (id) toast(`找不到標題：#${id}`, 'warn');
    });
  }

  destroy() { this.gen++; this.io.disconnect(); }
}

/** 讓一個元素閃一下（跳到的標題、返回時剛才點的連結） */
function flash(el) {
  el.classList.remove('flash');
  void el.offsetWidth; // 重新開始動畫
  el.classList.add('flash');
  setTimeout(() => el.classList.remove('flash'), 2000);
}

function titleOf(rel) {
  return (st.book && st.book.titles && st.book.titles[rel]) || C.baseName(rel);
}

/** 連結解析：file:/// 連到書中的檔案時換成書中的路徑 */
function resolveHref(fromRel, href) { return C.resolveLink(fromRel, href, st.book && st.book.root); }

/** 檔名索引（自動連結用）；檔案清單改變時清掉，下次用到再建立 */
function nameIndex() {
  if (!st.nameIdx) st.nameIdx = C.buildNameIndex(st.fileSet);
  return st.nameIdx;
}

const AUTOLINK_SKIP = 'a, pre, script, style, .katex, .md-find-hit';

/**
 * 純文字（含行內程式碼）中的檔案路徑：書中確實有這個檔案時變成連結。
 * 開啟文件時每一段放進畫面時掃描一次；找不到或對到好幾個檔案時不連結，不會產生斷掉的連結。
 */
function autoLinkPaths(el, fromRel) {
  if (!st.book || !st.fileSet.size || !setting('mdBook.autoLinkPaths', true)) return;
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.nodeValue.length < 4 || n.parentElement.closest(AUTOLINK_SKIP) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  const nodes = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n);
  const idx = nameIndex();
  for (const node of nodes) {
    const refs = C.findPathRefs(node.nodeValue);
    if (!refs.length) continue;
    const text = node.nodeValue;
    const parts = [];
    let pos = 0;
    for (const ref of refs) {
      const hit = C.resolvePathRef(fromRel, ref.path, st.fileSet, idx);
      if (!hit || hit.rel === fromRel && !ref.hash) continue;
      const start = ref.start + hit.trim;
      if (start > pos) parts.push(document.createTextNode(text.slice(pos, start)));
      const a = document.createElement('a');
      a.className = 'auto-link';
      a.textContent = text.slice(start, ref.end);
      a.setAttribute('href', '#');
      a.dataset.href = C.linkPath(`/${hit.rel}`) + (ref.hash ? `#${ref.hash}` : '');
      a.title = `${hit.rel}${ref.hash ? `#${ref.hash}` : ''}（自動連結）`;
      parts.push(a);
      pos = ref.end;
    }
    if (!parts.length) continue;
    if (pos < text.length) parts.push(document.createTextNode(text.slice(pos)));
    // 整段行內程式碼就是路徑時，連結包住 <code>，保留程式碼的樣式
    const code = node.parentElement;
    if (code.tagName === 'CODE' && parts.length === 1 && code.childNodes.length === 1) {
      const a = parts[0];
      a.textContent = '';
      code.replaceWith(a);
      a.append(code);
    } else node.replaceWith(...parts);
  }
}

/** 本機連結：標示找不到的檔案 */
function markLink(a, fromRel) {
  const r = resolveHref(fromRel, a.getAttribute('data-href'));
  if (r.type === 'outside') { a.classList.add('broken'); a.title = '這個連結不在書的資料夾內'; return; }
  if (r.type !== 'local') return;
  a.title = r.path + (r.hash ? `#${r.hash}` : '');
  const kind = C.fileKind(r.path);
  if (kind === 'other' || !st.book) return;
  if (!st.fileSet.has(r.path) && !st.dirSet.has(r.path)) {
    a.classList.add('broken');
    a.title = `找不到：${r.path}（或在排除的資料夾中）`;
  }
}

/** 文件中的圖片：本機圖片由後端讀成 data: URL；網路圖片依設定 */
function loadImage(img, ctxDoc) {
  if (img.dataset.remote) {
    if (setting('mdBook.allowRemoteImages', false)) { img.src = img.dataset.remote; return; }
    const span = document.createElement('a');
    span.className = 'img-note';
    span.textContent = `🌐 網路圖片未載入：${img.alt || img.dataset.remote}`;
    span.title = `${img.dataset.remote}\n（設定「載入網路圖片」可以直接顯示）`;
    span.dataset.ext = '1';
    span.setAttribute('href', img.dataset.remote);
    img.replaceWith(span);
    return;
  }
  const r = resolveHref(ctxDoc.rel, img.dataset.local);
  const note = (msg) => { const s = document.createElement('span'); s.className = 'img-note'; s.textContent = `🖼 ${msg}`; img.replaceWith(s); };
  if (r.type !== 'local') { note(`圖片不在書的資料夾內：${img.dataset.local}`); return; }
  const kind = C.fileKind(r.path);
  if (kind === 'pdf') {
    const a = document.createElement('a');
    a.className = 'pdf-card';
    a.dataset.href = img.dataset.local;
    a.textContent = `📕 ${img.alt || C.baseName(r.path)}`;
    a.title = r.path;
    img.replaceWith(a);
    return;
  }
  if (kind !== 'image') { note(`不是圖片：${img.dataset.local}`); return; }
  img.dataset.path = r.path;
  td.invoke('asset.image', st.bookId, r.path).then((res) => { img.src = res.url; }, (err) => note(errMsg(err)));
}

/* ───────────── 文件 ───────────── */

/** Markdown 文件：閱讀／分割／編輯 */
class MdDoc {
  constructor(tab, rel, data, { mode } = {}) {
    this.tab = tab;
    this.id = tab.id;
    this.kind = 'md';
    this.rel = rel;
    this.bookId = st.bookId;
    this.text = data.text;
    this.eol = data.eol;
    this.bom = data.bom;
    this.mtimeMs = data.mtimeMs;
    this.size = data.size;
    this.dirty = false;
    this.words = C.wordCount(data.text);
    this.editor = null;
    this.editorLoading = null;
    this.previewStale = false;
    this.syncLock = '';
    this.el = document.createElement('div');
    this.el.className = 'view md-view';
    this.el.innerHTML = '<div class="ed-pane"></div><div class="split-handle"></div>'
      + '<div class="pv-pane"><div class="md-scroll" tabindex="-1"><article class="md-doc"></article><nav class="doc-foot"></nav></div></div>';
    this.edPane = $('.ed-pane', this.el);
    this.scroll = $('.md-scroll', this.el);
    this.art = $('.md-doc', this.el);
    this.preview = new Preview(this, this.scroll, this.art);
    this.el.style.setProperty('--split', `${localStorage.getItem('mdbook:split') || 50}%`);
    this.scroll.addEventListener('scroll', () => this.onPreviewScroll(), { passive: true });
    this.art.addEventListener('click', (e) => onDocClick(e, this));
    $('.doc-foot', this.el).addEventListener('click', (e) => onDocClick(e, this));
    bindSplitHandle(this);
    this.mode = mode || setting('mdBook.defaultMode', 'read');
    this.preview.render(this.text);
    this.renderFoot();
    this.applyMode();
    setTimeout(() => window.MdSearch.loadBacklinks(this), 0);
  }

  get name() { return C.baseName(this.rel); }

  getText() { return this.editor ? this.editor.getText() : this.text; }

  async ensureEditor() {
    if (this.editor) return this.editor;
    if (!this.editorLoading) {
      this.edPane.innerHTML = '<div class="ed-loading">正在載入編輯器…</div>';
      this.editorLoading = window.MdEditor.Editor.create(this.edPane, this.text, {
        fontSize: Number(setting('mdBook.editor.fontSize', 14)),
        lineNumbers: setting('mdBook.editor.lineNumbers', true) !== false,
        wrap: setting('mdBook.editor.wordWrap', true) !== false,
        onChange: () => this.onEdit(),
        onScroll: () => this.onEditorScroll(),
        onSelection: () => { if (this.id === st.active) { updateStatusBar(); updateToolState(); } },
      }).then((ed) => {
        $('.ed-loading', this.edPane)?.remove();
        this.editor = ed;
        return ed;
      }, (err) => {
        this.editorLoading = null;
        this.edPane.innerHTML = `<div class="ed-loading err">${esc(errMsg(err))}</div>`;
        throw err;
      });
    }
    return this.editorLoading;
  }

  async setMode(mode) {
    if (mode !== 'read') {
      try { await this.ensureEditor(); } catch (err) { fail(err); return; }
    }
    const prev = this.mode;
    // 切換時保留閱讀位置：以原始行號對應
    let line = null;
    if (prev === 'edit' && this.editor) { const t = this.editor.topLine(); line = t.line + t.frac; } else if (prev !== 'edit') line = this.preview.lineAtTop();
    this.mode = mode;
    if (mode !== 'edit' && this.previewStale) this.refreshPreview();
    this.applyMode();
    if (line != null) {
      requestAnimationFrame(() => {
        if (mode === 'edit' || mode === 'split') this.editor && this.editor.scrollToFraction(Math.floor(line), line % 1);
        if (mode !== 'edit') this.preview.whenComplete(() => this.preview.scrollToLine(line));
      });
    }
    if (mode !== 'read' && this.editor) this.editor.focus();
    saveSession();
  }

  applyMode() {
    this.el.classList.toggle('mode-read', this.mode === 'read');
    this.el.classList.toggle('mode-split', this.mode === 'split');
    this.el.classList.toggle('mode-edit', this.mode === 'edit');
    if (this.id === st.active) syncChrome();
  }

  onEdit() {
    this.checkDirty();
    if (this.mode === 'split') this.schedulePreview();
    else this.previewStale = true;
    this.scheduleOutline();
  }

  checkDirty = debounce(() => {
    const d = !!this.editor && this.editor.isDirty();
    if (d !== this.dirty) { this.dirty = d; renderTabs(); updateKeepAlive(); }
  }, 150);

  schedulePreview = debounce(() => this.refreshPreview(), () => (this.editor && this.editor.length > 200000 ? 150 : 40));

  scheduleOutline = debounce(() => {
    this.words = C.wordCount(this.getText());
    if (this.id === st.active) { renderOutline(); updateStatusBar(); }
  }, 300);

  refreshPreview() {
    this.previewStale = false;
    this.preview.render(this.getText());
    if (this.id === st.active) renderOutline();
  }

  onEditorScroll() {
    if (this.mode !== 'split' || this.syncLock === 'pv') return;
    if (this.rafEd) return;
    this.rafEd = requestAnimationFrame(() => {
      this.rafEd = 0;
      const t = this.editor.topLine();
      this.syncLock = 'ed';
      this.preview.scrollToLine(t.line + t.frac);
      clearTimeout(this.lockTimer);
      this.lockTimer = setTimeout(() => { this.syncLock = ''; }, 80);
    });
  }

  onPreviewScroll() {
    if (this.rafPv) return;
    this.rafPv = requestAnimationFrame(() => {
      this.rafPv = 0;
      if (this.id === st.active) markOutline(this);
      saveSessionSoon();
      if (this.mode !== 'split' || this.syncLock === 'ed' || !this.editor) return;
      const l = this.preview.lineAtTop();
      this.syncLock = 'pv';
      this.editor.scrollToFraction(Math.floor(l), l % 1);
      clearTimeout(this.lockTimer);
      this.lockTimer = setTimeout(() => { this.syncLock = ''; }, 80);
    });
  }

  /** 閱讀模式底部：摘要中的上一篇／下一篇 */
  renderFoot() {
    const foot = $('.doc-foot', this.el);
    const order = (st.book && st.book.summary && st.book.summary.order) || [];
    const i = order.indexOf(this.rel);
    if (i < 0) { foot.innerHTML = ''; return; }
    const link = (rel, cls, k) => {
      if (!rel) return '<span class="sp"></span>';
      const t = (st.book.titles && st.book.titles[rel]) || C.titleFromName(C.baseName(rel));
      return `<a class="${cls}" data-goto="${esc(rel)}"><span class="k">${k}</span>${esc(t)}</a>`;
    };
    foot.innerHTML = link(order[i - 1], 'prev', '← 上一篇') + link(order[i + 1], 'next', '下一篇 →');
  }

  /** 從磁碟重新載入（外部修改） */
  setText(data) {
    this.text = data.text;
    this.eol = data.eol;
    this.bom = data.bom;
    this.mtimeMs = data.mtimeMs;
    this.size = data.size;
    this.words = C.wordCount(data.text);
    if (this.editor) { this.editor.replaceAll(data.text); this.editor.markSaved(); }
    this.dirty = false;
    this.previewStale = false;
    this.preview.render(data.text);
    if (this.id === st.active) { renderOutline(); renderTabs(); }
  }

  scrollState() {
    if (this.mode === 'edit' && this.editor) { const t = this.editor.topLine(); return { line: t.line + t.frac }; }
    return { line: this.preview.lineAtTop() };
  }

  restoreScroll(s) {
    if (!s || !s.line) return;
    this.preview.whenComplete(() => this.preview.scrollToLine(s.line));
    if (this.editor && this.mode !== 'read') this.editor.scrollToFraction(Math.floor(s.line), s.line % 1);
  }

  goAnchor(hash) {
    if (this.mode === 'edit') {
      const h = C.extractMeta(this.getText()).headings.find((x) => x.slug === hash);
      if (h && this.editor) this.editor.scrollToLine(h.line, { select: true });
      return;
    }
    this.preview.scrollToAnchor(hash);
  }

  info() {
    const parts = [];
    if (this.editor && this.mode !== 'read') {
      const c = this.editor.cursorInfo();
      parts.push(`第 ${c.line} 行，第 ${c.col} 欄${c.selected ? `（已選取 ${c.selected}）` : ''}${c.cursors > 1 ? `，${c.cursors} 個游標` : ''}`);
    }
    parts.push(`${this.words.toLocaleString()} 字`);
    parts.push(this.eol === '\r\n' ? 'CRLF' : 'LF');
    parts.push(this.bom ? 'UTF-8 BOM' : 'UTF-8');
    return parts.join(' · ');
  }

  show() { this.el.hidden = false; }
  hide() { this.el.hidden = true; }
  destroy() {
    this.preview.destroy();
    if (this.editor) this.editor.destroy();
    this.checkDirty.cancel();
    this.schedulePreview.cancel();
    const ol = $('#outline', this.el); // 大綱元素是共用的：先移回 #stage，免得跟著文件一起被移除
    if (ol) { ol.hidden = true; $('#stage').append(ol); }
    this.el.remove();
  }
}

/** 圖片 */
class ImageDoc {
  constructor(tab, rel) {
    this.tab = tab;
    this.id = tab.id;
    this.kind = 'image';
    this.rel = rel;
    this.bookId = st.bookId;
    this.dirty = false;
    this.el = document.createElement('div');
    this.el.className = 'view img-view fit';
    this.el.innerHTML = '<div class="img-bar"><span class="faint nm"></span><span class="sp"></span><button class="ghost sm" data-a="fit">實際大小</button>'
      + '<button class="ghost sm" data-a="ext">用預設應用程式開啟</button></div><div class="img-scroll" tabindex="-1"><div class="img-box"><img alt=""></div></div>';
    $('.nm', this.el).textContent = rel;
    this.img = $('img', this.el);
    this.el.addEventListener('click', (e) => {
      const a = e.target.closest('[data-a]');
      if (!a) return;
      if (a.dataset.a === 'fit') {
        const fit = this.el.classList.toggle('fit');
        a.textContent = fit ? '實際大小' : '符合視窗';
      } else td.invoke('file.openExternal', st.bookId, this.rel).catch(fail);
    });
    this.load();
  }

  get name() { return C.baseName(this.rel); }
  async load() {
    try {
      const r = await td.invoke('asset.image', st.bookId, this.rel);
      this.img.src = r.url;
      this.size = r.size;
      this.img.onload = () => { if (this.id === st.active) updateStatusBar(); };
    } catch (err) {
      $('.img-box', this.el).innerHTML = `<div class="img-msg"><div class="t">${esc(errMsg(err))}</div></div>`;
    }
  }

  info() {
    const dims = this.img.naturalWidth ? `${this.img.naturalWidth} × ${this.img.naturalHeight}` : '';
    return [dims, this.size ? fmtSize(this.size) : ''].filter(Boolean).join(' · ');
  }

  scrollState() { return null; }
  restoreScroll() {}
  show() { this.el.hidden = false; }
  hide() { this.el.hidden = true; }
  destroy() { this.el.remove(); }
}

/** 純文字檔（log、XML、JSON、設定檔…）：唯讀顯示，行號、程式碼上色、自動換行切換 */
class TextDoc {
  constructor(tab, rel, data) {
    this.tab = tab;
    this.id = tab.id;
    this.kind = 'text';
    this.rel = rel;
    this.bookId = st.bookId;
    this.dirty = false;
    this.el = document.createElement('div');
    this.el.className = 'view text-view';
    this.el.innerHTML = '<div class="img-bar"><span class="faint nm"></span><span class="sp"></span>'
      + '<button class="ghost sm" data-a="wrap">自動換行</button><button class="ghost sm" data-a="ext">用預設應用程式開啟</button></div>'
      + '<div class="text-scroll" tabindex="-1"><div class="text-body"><pre class="gutter" aria-hidden="true"></pre><pre class="text-src"><code></code></pre></div></div>';
    $('.nm', this.el).textContent = rel;
    this.scroll = $('.text-scroll', this.el);
    this.el.addEventListener('click', (e) => {
      const a = e.target.closest('[data-a]');
      if (!a) return;
      if (a.dataset.a === 'wrap') a.classList.toggle('on', this.el.classList.toggle('wrap'));
      else td.invoke('file.openExternal', st.bookId, this.rel).catch(fail);
    });
    this.setText(data);
  }

  get name() { return C.baseName(this.rel); }

  setText(data) {
    this.mtimeMs = data.mtimeMs;
    this.size = data.size;
    const text = data.text || '';
    this.lines = text ? text.split('\n').length : 0;
    const code = $('code', this.el);
    code.removeAttribute('data-hl');
    code.textContent = text;
    const ext = C.extOf(this.rel);
    code.dataset.lang = ['log', 'out', 'txt', 'csv', 'tsv'].includes(ext) ? '' : ext;
    let g = '';
    for (let i = 1; i <= this.lines; i++) g += `${i}\n`;
    $('.gutter', this.el).textContent = g;
    if (text.length <= 200000) highlightPre($('pre.text-src', this.el));
  }

  info() { return [`${this.lines.toLocaleString()} 行`, this.size != null ? fmtSize(this.size) : ''].filter(Boolean).join(' · '); }
  scrollState() { return { top: this.scroll.scrollTop }; }
  restoreScroll(s) {
    if (!s) return;
    if (s.top != null) requestAnimationFrame(() => { this.scroll.scrollTop = s.top; });
    else if (s.line && this.lines) requestAnimationFrame(() => {
      const pre = $('pre.text-src', this.el);
      const lh = pre && this.lines ? pre.scrollHeight / this.lines : 19.4;
      this.scroll.scrollTop = Math.max(0, (s.line - 3) * lh);
    });
  }
  show() { this.el.hidden = false; }
  hide() { this.el.hidden = true; }
  destroy() { this.el.remove(); }
}

/** PDF（pdf-view.js 的 PdfView） */
class PdfDoc {
  constructor(tab, rel, { page } = {}) {
    this.tab = tab;
    this.id = tab.id;
    this.kind = 'pdf';
    this.rel = rel;
    this.bookId = st.bookId;
    this.dirty = false;
    this.pdfPage = page || 1;
    this.view = new PdfView(this, $("#stage")); // pdf-view.js 的全域類別
    this.el = this.view.el;
    this.view.load();
  }

  get name() { return C.baseName(this.rel); }
  get file() { return this.rel; }
  info() { return this.view.info(); }
  scrollState() { return { page: this.view.cur }; }
  restoreScroll(s) { if (s && s.page) { this.pdfPage = s.page; if (this.view.doc) this.view.goto(s.page, false); } }
  goPage(n) { if (this.view.doc) this.view.goto(n); else this.pdfPage = n; }
  /** 顯示時重新排版：在隱藏狀態下開始的繪製量不到尺寸，重新開始 */
  show() {
    this.el.hidden = false;
    requestAnimationFrame(() => {
      const v = this.view;
      if (!v.doc || this.el.hidden) return;
      for (const pg of v.pages) if (pg.state === 'rendering') v.release(pg);
      v.relayout();
    });
  }
  hide() { this.el.hidden = true; }
  destroy() { this.view.destroy(); }
}

/** 文件中的點擊：連結、圖片、上一篇／下一篇 */
function onDocClick(e, doc) {
  const g = e.target.closest('[data-goto]');
  if (g) { e.preventDefault(); openPath(g.dataset.goto, { newTab: e.metaKey || e.ctrlKey }); return; }
  const img = e.target.closest('img[data-path]');
  if (img && !e.target.closest('a')) {
    e.preventDefault();
    if (e.metaKey || e.ctrlKey) openPath(img.dataset.path, { newTab: true });
    else openImagePopup(doc, img.dataset.path);
    return;
  }
  const a = e.target.closest('a');
  if (!a) return;
  e.preventDefault();
  const href = a.getAttribute('href') || '';
  if (a.dataset.ext) { td.shell.openExternal(/^\/\//.test(href) ? `https:${href}` : href); return; }
  if (a.dataset.anchor) { doc.goAnchor(resolveHref(doc.rel, href).hash); return; }
  if (a.dataset.href) {
    const r = resolveHref(doc.rel, a.dataset.href);
    if (r.type === 'local' && C.fileKind(r.path) === 'image' && !(e.metaKey || e.ctrlKey) && st.fileSet.has(r.path)) {
      openImagePopup(doc, r.path);
      return;
    }
    if (r.type === 'local') {
      const hash = r.hash || '';
      const page = /^page=(\d+)$/.exec(hash);
      // 右側窗格中的連結在右側跳轉；左邊的連結 ⌥點擊時開到右側
      // 摘要面板沒有所屬的窗格：開到目前操作中的那一邊
      const pane = isP2(doc) || e.altKey ? 2 : doc.tab ? 1 : undefined;
      // 記下點的是第幾個連結：返回時捲到它並閃一下
      const from = doc.art ? { rel: doc.rel, link: [...doc.art.querySelectorAll('a')].indexOf(a) } : null;
      openPath(r.path, { hash: page ? '' : hash, page: page ? Number(page[1]) : undefined, newTab: (e.metaKey || e.ctrlKey) && pane !== 2, dir: r.dir, fromLink: pane === 2 && !isP2(doc) ? null : from, pane });
    } else if (r.type === 'outside') toast('這個連結不在書的資料夾內，不能開啟', 'warn');
  }
}

/* ───────────── 圖片彈出檢視 ───────────── */

/** 文件中所有圖片（內嵌圖片與連到圖片的連結），依出現順序、不重複：[{ rel, el }] */
function docImages(doc) {
  const out = [];
  const seen = new Set();
  for (const el of doc.art.querySelectorAll('img[data-path], a[data-href]')) {
    let rel = el.dataset.path;
    if (!rel) {
      const r = resolveHref(doc.rel, el.dataset.href);
      if (r.type !== 'local' || C.fileKind(r.path) !== 'image' || !st.fileSet.has(r.path)) continue;
      rel = r.path;
    }
    if (seen.has(rel)) continue;
    seen.add(rel);
    out.push({ rel, el });
  }
  return out;
}

const lb = {
  list: [], i: 0, s: 1, x: 0, y: 0, fit: true, cache: new Map(), seq: 0,
  get el() { return $('#lightbox'); },
  get img() { return $('#lightbox img'); },
  get stage() { return $('#lightbox .lb-stage'); },

  open(list, i) {
    this.list = list;
    this.cache.clear();
    this.el.hidden = false;
    this.show(i);
  },
  close() {
    if (this.el.hidden) return false;
    this.el.hidden = true;
    this.img.removeAttribute('src');
    this.cache.clear();
    return true;
  },
  isOpen() { return !this.el.hidden; },
  async url(rel) {
    if (!this.cache.has(rel)) this.cache.set(rel, td.invoke('asset.image', st.bookId, rel).then((r) => r.url));
    return this.cache.get(rel);
  },
  async show(i) {
    const n = this.list.length;
    this.i = (i + n) % n;
    const rel = this.list[this.i].rel;
    const seq = ++this.seq;
    $('#lightbox .lb-name').textContent = rel;
    $('#lightbox .lb-name').title = rel;
    $('#lightbox .lb-count').textContent = n > 1 ? `${this.i + 1} / ${n}` : '';
    for (const b of $$('#lightbox .lb-nav')) b.hidden = n < 2;
    const msg = $('#lightbox .lb-msg');
    msg.textContent = '載入中…';
    this.img.style.visibility = 'hidden';
    try {
      const url = await this.url(rel);
      if (seq !== this.seq) return;
      this.img.onload = () => {
        if (seq !== this.seq) return;
        msg.textContent = '';
        this.fitView();
        this.img.style.visibility = '';
      };
      this.img.src = url;
    } catch (err) {
      if (seq === this.seq) msg.textContent = errMsg(err);
    }
    // 先讀前後兩張
    if (n > 1) { this.url(this.list[(this.i + 1) % n].rel).catch(() => {}); this.url(this.list[(this.i - 1 + n) % n].rel).catch(() => {}); }
  },
  apply() {
    this.img.style.transform = `translate(${this.x}px, ${this.y}px) scale(${this.s})`;
    this.img.classList.toggle('pixel', this.s >= 3);
    $('#lightbox [data-lb="zoom"]').textContent = this.fit ? '實際大小' : '符合視窗';
  },
  /** 縮放到 s，(cx, cy) 這一點不動 */
  zoomTo(s, cx, cy) {
    const box = this.stage.getBoundingClientRect();
    if (cx == null) { cx = box.width / 2; cy = box.height / 2; }
    s = Math.max(0.02, Math.min(32, s));
    this.x = cx - ((cx - this.x) * s) / this.s;
    this.y = cy - ((cy - this.y) * s) / this.s;
    this.s = s;
    this.fit = false;
    this.apply();
  },
  fitView() {
    const box = this.stage.getBoundingClientRect();
    const w = this.img.naturalWidth || 1;
    const h = this.img.naturalHeight || 1;
    this.s = Math.min(1, (box.width - 80) / w, (box.height - 40) / h);
    this.x = (box.width - w * this.s) / 2;
    this.y = (box.height - h * this.s) / 2;
    this.fit = true;
    this.apply();
  },
  actual() {
    const box = this.stage.getBoundingClientRect();
    this.zoomTo(1, box.width / 2, box.height / 2);
  },
  toggleZoom(cx, cy) { if (this.fit) this.zoomTo(1, cx, cy); else this.fitView(); },
  onKey(e) {
    const k = e.key;
    if (k === 'Escape') this.close();
    else if (k === 'ArrowLeft' || k === 'ArrowUp' || k === 'PageUp') this.show(this.i - 1);
    else if (k === 'ArrowRight' || k === 'ArrowDown' || k === 'PageDown' || k === ' ') this.show(this.i + 1);
    else if (k === '0') this.fitView();
    else if (k === '1') this.actual();
    else if (k === '+' || k === '=') this.zoomTo(this.s * 1.25);
    else if (k === '-') this.zoomTo(this.s / 1.25);
    else return;
    e.preventDefault();
  },
  bind() {
    const el = this.el;
    const stage = this.stage;
    el.addEventListener('click', (e) => {
      const b = e.target.closest('[data-lb]');
      if (!b) { if (e.target === stage) this.close(); return; }
      const a = b.dataset.lb;
      const rel = this.list[this.i] && this.list[this.i].rel;
      if (a === 'close') this.close();
      else if (a === 'prev') this.show(this.i - 1);
      else if (a === 'next') this.show(this.i + 1);
      else if (a === 'zoom') this.toggleZoom();
      else if (a === 'tab') { this.close(); openPath(rel, { newTab: true }); }
      else if (a === 'ext') td.invoke('file.openExternal', st.bookId, rel).catch(fail);
    });
    stage.addEventListener('wheel', (e) => {
      e.preventDefault();
      const r = stage.getBoundingClientRect();
      this.zoomTo(this.s * Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0025)), e.clientX - r.left, e.clientY - r.top);
    }, { passive: false });
    this.img.addEventListener('dblclick', (e) => {
      const r = stage.getBoundingClientRect();
      this.toggleZoom(e.clientX - r.left, e.clientY - r.top);
    });
    let drag = null;
    stage.addEventListener('pointerdown', (e) => {
      if (e.target !== this.img || e.button !== 0) return;
      e.preventDefault();
      drag = { px: e.clientX, py: e.clientY, x: this.x, y: this.y, moved: false };
      stage.setPointerCapture(e.pointerId);
      stage.classList.add('drag');
    });
    stage.addEventListener('pointermove', (e) => {
      if (!drag) return;
      this.x = drag.x + e.clientX - drag.px;
      this.y = drag.y + e.clientY - drag.py;
      drag.moved = true;
      this.apply();
    });
    const end = () => { drag = null; stage.classList.remove('drag'); };
    stage.addEventListener('pointerup', end);
    stage.addEventListener('pointercancel', end);
    window.addEventListener('resize', () => { if (this.isOpen() && this.fit) this.fitView(); });
  },
};

/** 點到圖片或連到圖片的連結：彈出檢視，可以切換文件中的其他圖片 */
function openImagePopup(doc, rel) {
  const list = docImages(doc);
  let i = list.findIndex((x) => x.rel === rel);
  if (i < 0) { list.unshift({ rel }); i = 0; }
  lb.open(list, i);
}

/* ───────────── 分割畫面（右側窗格） ───────────── */

const p2 = { open: false, sync: false, tab: { id: 'p2', doc: null, back: [], fwd: [], loadSeq: 0 } };
const isP2 = (doc) => !!doc && doc.tab === p2.tab;

function setPaneFocus(n) {
  st.focusPane = p2.open ? n : 1;
  $('#stage').classList.toggle('focus', p2.open && st.focusPane === 1);
  $('#pane2').classList.toggle('focus', p2.open && st.focusPane === 2);
}

function showPane2(on) {
  p2.open = on;
  $('#pane2').hidden = !on;
  $('#paneHandle').hidden = !on;
  $('#panes').classList.toggle('split', on);
  $('#paneBtn').classList.toggle('on', on);
  setPaneFocus(on ? 2 : 1);
}

/** 在右側窗格開啟（只能閱讀；有自己的上一頁／下一頁） */
async function openInPane2(rel, { hash = '', page, dir = false, push = true, scroll, fromLink = null } = {}) {
  if (!st.bookId) return;
  let target = rel;
  if (dir || st.dirSet.has(rel) || rel === '') {
    target = dirIndex(rel);
    if (!target) { toast('這個資料夾沒有 README.md 或 index.md', 'info'); return; }
  }
  const kind = C.fileKind(target);
  if (kind === 'other') { openPath(target); return; }
  const tab = p2.tab;
  if (!p2.open) showPane2(true);
  if (tab.doc && tab.doc.rel === target) {
    if (hash && tab.doc.goAnchor) tab.doc.goAnchor(hash);
    if (page && tab.doc.goPage) tab.doc.goPage(page);
    setPaneFocus(2);
    return;
  }
  const seq = ++tab.loadSeq;
  let doc;
  try { doc = await makeDoc(tab, target, { mode: 'read', page }); } catch (err) { fail(err); return; }
  if (tab.loadSeq !== seq) { doc.destroy(); return; }
  if (push && tab.doc) {
    tab.back.push({ rel: tab.doc.rel, scroll: tab.doc.scrollState(), mode: 'read', link: fromLink && fromLink.rel === tab.doc.rel ? fromLink.link : -1 });
    if (tab.back.length > 100) tab.back.shift();
    tab.fwd = [];
  }
  mountPane2(doc);
  if (hash && doc.goAnchor) doc.goAnchor(hash);
  else if (scroll) doc.restoreScroll(scroll);
  setPaneFocus(2);
}

function mountPane2(doc) {
  const tab = p2.tab;
  if (tab.doc) tab.doc.destroy();
  tab.doc = doc;
  $('#pane2 .p2-empty').hidden = true;
  $('#pane2 .p2-body').append(doc.el);
  doc.show();
  renderPane2Bar();
  saveSession();
}

async function goHistory2(dir) {
  const tab = p2.tab;
  const from = dir < 0 ? tab.back : tab.fwd;
  const to = dir < 0 ? tab.fwd : tab.back;
  const entry = from.pop();
  if (!entry || !tab.doc) return;
  let doc;
  try { doc = await makeDoc(tab, entry.rel, { mode: 'read' }); } catch (err) { fail(err); return; }
  to.push({ rel: tab.doc.rel, scroll: tab.doc.scrollState(), mode: 'read', link: -1 });
  mountPane2(doc);
  doc.restoreScroll(entry.scroll);
  if (entry.link >= 0 && doc.preview) {
    doc.preview.whenComplete(() => requestAnimationFrame(() => {
      const a = doc.art.querySelectorAll('a')[entry.link];
      if (a) { a.scrollIntoView({ block: 'center' }); flash(a); }
    }));
  }
}

function renderPane2Bar() {
  const tab = p2.tab;
  const d = tab.doc;
  $('#pane2 [data-p2="back"]').disabled = !tab.back.length;
  $('#pane2 [data-p2="fwd"]').disabled = !tab.fwd.length;
  $('#pane2 [data-p2="sync"]').classList.toggle('on', p2.sync);
  const t = $('#pane2 .p2-title');
  if (!d) { t.textContent = ''; return; }
  const dirPart = C.dirOf(d.rel);
  t.innerHTML = `${dirPart ? `${esc(dirPart)} › ` : ''}<b>${esc(d.kind === 'md' ? titleOf(d.rel) : C.baseName(d.rel))}</b>`;
  t.title = d.rel;
  const prev = tab.back[tab.back.length - 1];
  $('#pane2 [data-p2="back"]').title = prev ? `返回「${titleOf(prev.rel)}」` : '上一頁';
}

function closePane2() {
  const tab = p2.tab;
  if (tab.doc) tab.doc.destroy();
  tab.doc = null;
  tab.back = [];
  tab.fwd = [];
  $('#pane2 .p2-empty').hidden = false;
  showPane2(false);
  saveSession();
}

/** 左右對調 */
async function swapPanes() {
  const left = activeDoc();
  const right = p2.tab.doc;
  if (!right) return;
  if (left && left.dirty) { toast('請先儲存左邊的文件', 'warn'); return; }
  const lScroll = left ? left.scrollState() : null;
  const rScroll = right.scrollState();
  const lRel = left && left.rel;
  await openPath(right.rel, { pane: 1, scroll: rScroll });
  if (lRel) await openInPane2(lRel, { scroll: lScroll });
}

/** 分割畫面按鈕：沒開時把目前的文件也在右側開一份（之後點右側、再從檔案樹開別的文件） */
function togglePane2() {
  if (p2.open) { closePane2(); return; }
  showPane2(true);
  const d = activeDoc();
  if (d) openInPane2(d.rel, { scroll: d.scrollState() });
}

/** 同步捲動：兩邊依捲動比例一起捲（比對兩份結構相近的文件） */
let syncLock = 0;
function onAnyScroll(e) {
  if (!p2.open || !p2.sync) return;
  const left = activeDoc();
  const right = p2.tab.doc;
  if (!left || !right || !left.scroll || !right.scroll) return;
  const src = e.target === left.scroll ? left.scroll : e.target === right.scroll ? right.scroll : null;
  if (!src || performance.now() < syncLock) return;
  const dst = src === left.scroll ? right.scroll : left.scroll;
  const f = src.scrollTop / Math.max(1, src.scrollHeight - src.clientHeight);
  syncLock = performance.now() + 50;
  dst.scrollTop = f * (dst.scrollHeight - dst.clientHeight);
}

function bindPanes() {
  $('#paneBtn').onclick = togglePane2;
  $('#pane2 .p2-bar').addEventListener('click', (e) => {
    const b = e.target.closest('[data-p2]');
    if (!b) return;
    const a = b.dataset.p2;
    if (a === 'back') goHistory2(-1);
    else if (a === 'fwd') goHistory2(1);
    else if (a === 'close') closePane2();
    else if (a === 'swap') swapPanes();
    else if (a === 'sync') { p2.sync = !p2.sync; renderPane2Bar(); }
  });
  $('#stage').addEventListener('pointerdown', () => setPaneFocus(1), true);
  $('#pane2').addEventListener('pointerdown', () => setPaneFocus(2), true);
  document.addEventListener('scroll', onAnyScroll, true);
  const h = $('#paneHandle');
  h.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    h.setPointerCapture(e.pointerId);
    h.classList.add('drag');
    const rect = $('#panes').getBoundingClientRect();
    const move = (ev) => {
      const pct = Math.max(20, Math.min(80, ((rect.right - ev.clientX) / rect.width) * 100));
      $('#panes').style.setProperty('--p2w', `${pct.toFixed(1)}%`);
    };
    const up = () => {
      h.classList.remove('drag');
      h.removeEventListener('pointermove', move);
      h.removeEventListener('pointerup', up);
      localStorage.setItem('mdbook:p2w', parseFloat($('#panes').style.getPropertyValue('--p2w')) || 50);
    };
    h.addEventListener('pointermove', move);
    h.addEventListener('pointerup', up);
  });
  const w = Number(localStorage.getItem('mdbook:p2w'));
  if (w) $('#panes').style.setProperty('--p2w', `${w}%`);
}

/* ───────────── 獨立視窗（瀏覽器） ───────────── */

const IS_POPOUT = !!td.popout;
let popHeld = false;

/**
 * ToolDock 不讓擴充開新視窗：後端在本機開一個只有本機能連的服務，用預設瀏覽器開啟完整的閱讀器。
 * 開啟後保持一個進行中的呼叫，瀏覽器視窗都關閉後才結束，這段期間平台不會回收擴充。
 */
async function popOut() {
  if (!st.bookId) { toast('請先開啟一本書', 'warn'); return; }
  const d = activeDoc();
  try {
    await td.invoke('popout.open', { book: st.bookId, rel: d ? d.rel : '' });
  } catch (err) { fail(err); return; }
  toast('已用瀏覽器開啟獨立視窗：可以拖到另一個螢幕，按 ⌃⌘F 全螢幕', 'success');
  if (!popHeld) {
    popHeld = true;
    td.invoke('popout.hold').catch(() => {}).finally(() => { popHeld = false; });
  }
}

/* ───────────── 全螢幕查看 ───────────── */

function setFull(on) {
  const was = document.body.classList.contains('full');
  if (on === undefined) on = !was;
  if (on === was) return;
  const d = activeDoc();
  const keep = d && d.scrollState ? d.scrollState() : null;
  document.body.classList.toggle('full', on);
  $('#fullBtn').classList.toggle('on', on);
  // 能進入系統全螢幕就一起進入（不支援時只隱藏側欄與工具列）
  try {
    if (on && !document.fullscreenElement && document.documentElement.requestFullscreen) document.documentElement.requestFullscreen().catch(() => {});
    if (!on && document.fullscreenElement) document.exitFullscreen().catch(() => {});
  } catch { /* 忽略 */ }
  // 版面寬度改變，維持閱讀位置；檔案樹重畫（避免殘影）
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (keep && d.restoreScroll) d.restoreScroll(keep);
    if (!on && tree) tree.repaint();
  }));
}

function bindSplitHandle(doc) {
  const h = $('.split-handle', doc.el);
  h.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    h.setPointerCapture(e.pointerId);
    h.classList.add('drag');
    const rect = doc.el.getBoundingClientRect();
    const move = (ev) => {
      const pct = Math.max(20, Math.min(80, ((ev.clientX - rect.left) / rect.width) * 100));
      doc.el.style.setProperty('--split', `${pct.toFixed(1)}%`);
    };
    const up = () => {
      h.classList.remove('drag');
      h.removeEventListener('pointermove', move);
      h.removeEventListener('pointerup', up);
      localStorage.setItem('mdbook:split', parseFloat(doc.el.style.getPropertyValue('--split')) || 50);
    };
    h.addEventListener('pointermove', move);
    h.addEventListener('pointerup', up);
  });
}

/* ───────────── 分頁與導覽 ───────────── */

const activeTab = () => st.tabs.find((t) => t.id === st.active) || null;
const activeDoc = () => { const t = activeTab(); return t ? t.doc : null; };

/** 建立文件（讀檔）；失敗時丟出例外 */
async function makeDoc(tab, rel, { mode, page } = {}) {
  const kind = C.fileKind(rel);
  if (kind === 'image') return new ImageDoc(tab, rel);
  if (kind === 'pdf') return new PdfDoc(tab, rel, { page });
  if (kind !== 'md' && kind !== 'text') throw new Error(`不支援的檔案：${rel}`);
  const data = await td.invoke('file.read', st.bookId, rel);
  if (data.tooLarge) throw new Error(`檔案超過 ${fmtSize(data.max)}（${fmtSize(data.size)}），無法開啟`);
  if (data.binary) throw new Error('這個檔案不是文字檔');
  if (kind === 'text') return new TextDoc(tab, rel, data);
  return new MdDoc(tab, rel, data, { mode });
}

/** 資料夾的入口文件 */
function dirIndex(dir) {
  for (const n of ['README.md', 'readme.md', 'Readme.md', 'index.md', 'INDEX.md', 'README.markdown', 'index.markdown']) {
    const rel = dir ? `${dir}/${n}` : n;
    if (st.fileSet.has(rel)) return rel;
  }
  return null;
}

/**
 * 開啟書中的檔案。
 * 一般在目前的分頁中開啟（像瀏覽器一樣可以上一頁）；目前分頁有未儲存的內容、或 newTab 時開新分頁。
 */
async function openPath(rel, { hash = '', page, newTab = false, mode, dir = false, push = true, scroll, fromLink = null, pane } = {}) {
  if (!st.bookId) return;
  // 分割畫面：⌥點擊，或目前操作中的是右側窗格時，開到右側
  if (pane === 2 || (pane == null && p2.open && st.focusPane === 2 && !newTab)) return openInPane2(rel, { hash, page, dir, push, scroll, fromLink });
  let target = rel;
  if (dir || st.dirSet.has(rel) || rel === '') {
    const idx = dirIndex(rel);
    if (!idx) {
      setSide('files');
      if (rel) { await tree.reveal(rel); await tree.toggle(rel, true); }
      return;
    }
    target = idx;
  }
  const kind = C.fileKind(target);
  if (kind === 'other') {
    const r = await confirmBox(`用預設的應用程式開啟「${C.baseName(target)}」？`, target, ['開啟', '取消']);
    if (r === 0) td.invoke('file.openExternal', st.bookId, target).catch(fail);
    return;
  }
  // 點文件中的連結：在目前分頁跳轉（可以返回），不切到別的分頁，免得不知道自己在哪；
  // 別的分頁有這份文件且有未儲存的變更時才切過去
  const cur0 = activeTab();
  let existing = st.tabs.find((t) => t.doc && t.doc.rel === target);
  if (existing && fromLink && !newTab && existing !== cur0 && !existing.doc.dirty) existing = null;
  if (existing && fromLink && existing === cur0 && !hash && !page) return;
  if (existing) {
    activate(existing.id);
    if (hash && existing.doc.goAnchor) existing.doc.goAnchor(hash);
    if (page && existing.doc.goPage) existing.doc.goPage(page);
    return;
  }
  const cur = activeTab();
  const reuse = !newTab && cur && cur.doc && !cur.doc.dirty;
  if (!newTab && cur && cur.doc && cur.doc.dirty) toast(`「${cur.doc.name}」尚未儲存，在新分頁開啟`, 'info');
  const tab = reuse ? cur : { id: `t${++st.seq}`, doc: null, back: [], fwd: [], loadSeq: 0 };
  const seq = ++tab.loadSeq;
  let doc;
  try { doc = await makeDoc(tab, target, { mode, page }); } catch (err) { fail(err); return; }
  if (tab.loadSeq !== seq) { doc.destroy(); return; }
  if (reuse && push && cur.doc) {
    cur.back.push({ rel: cur.doc.rel, scroll: cur.doc.scrollState(), mode: cur.doc.mode, link: fromLink && fromLink.rel === cur.doc.rel ? fromLink.link : -1 });
    if (cur.back.length > 100) cur.back.shift();
    cur.fwd = [];
  }
  replaceDoc(tab, doc);
  if (!reuse) st.tabs.push(tab);
  activate(tab.id);
  if (reuse && push) { const b = $('#navBack'); b.classList.remove('pulse'); void b.offsetWidth; b.classList.add('pulse'); }
  if (hash && doc.goAnchor) doc.goAnchor(hash);
  else if (scroll) doc.restoreScroll(scroll);
  td.invoke('book.setLast', st.bookId, target).catch(() => {});
}

function replaceDoc(tab, doc) {
  if (tab.doc) tab.doc.destroy();
  tab.doc = doc;
  if (!doc.el.parentNode) $('#stage').append(doc.el);
  doc.hide();
}

function activate(id) {
  st.active = id;
  for (const t of st.tabs) if (t.doc) { if (t.id === id) t.doc.show(); else t.doc.hide(); }
  $('#empty').hidden = st.tabs.length > 0;
  $('#emptyAddBtn').textContent = st.bookId ? '快速開啟（⌘P）' : '加入資料夾…';
  const d = activeDoc();
  if (d) {
    tree.reveal(d.rel);
    markSummary();
  }
  closeFind();
  syncChrome();
  saveSession();
}

/** 上一頁／下一頁（分頁內的瀏覽紀錄） */
async function goHistory(dir) {
  const tab = activeTab();
  if (!tab || !tab.doc) return;
  const from = dir < 0 ? tab.back : tab.fwd;
  const to = dir < 0 ? tab.fwd : tab.back;
  const entry = from.pop();
  if (!entry) return;
  if (tab.doc.dirty) { from.push(entry); toast('請先儲存目前的文件', 'warn'); return; }
  let doc;
  try { doc = await makeDoc(tab, entry.rel, { mode: entry.mode }); } catch (err) { fail(err); return; }
  to.push({ rel: tab.doc.rel, scroll: tab.doc.scrollState(), mode: tab.doc.mode, link: -1 });
  replaceDoc(tab, doc);
  activate(tab.id);
  doc.restoreScroll(entry.scroll);
  // 返回時：捲到剛才點的連結（不在畫面內時）並閃一下，知道是從哪裡離開的
  if (entry.link >= 0 && doc.preview) {
    doc.preview.whenComplete(() => requestAnimationFrame(() => {
      const a = doc.art.querySelectorAll('a')[entry.link];
      if (!a) return;
      const box = doc.scroll.getBoundingClientRect();
      const r = a.getBoundingClientRect();
      if (r.top < box.top + 8 || r.bottom > box.bottom - 8) doc.scroll.scrollTop += r.top - box.top - box.height / 3;
      flash(a);
    }));
  }
}

/** 位置列：返回上一篇（顯示標題）＋書 › 資料夾 › 文件 */
function renderNav(tab, d) {
  const bar = $('#navBar');
  bar.hidden = !d || !st.book;
  if (bar.hidden) return;
  const back = $('#navBack');
  const prev = tab.back[tab.back.length - 1];
  back.hidden = !prev;
  if (prev) {
    back.textContent = `← 返回「${titleOf(prev.rel)}」`;
    back.title = `回到 ${prev.rel}（⌘[）`;
  }
  const nav = $('#crumbs');
  nav.textContent = '';
  const add = (label, data, cls) => {
    if (nav.childNodes.length) { const s = document.createElement('span'); s.className = 'sep'; s.textContent = '›'; nav.append(s); }
    const b = document.createElement('button');
    b.className = `crumb${cls ? ` ${cls}` : ''}`;
    b.textContent = label;
    if (data != null) b.dataset.crumb = data;
    nav.append(b);
    return b;
  };
  add(`📚 ${st.book.name}`, '').title = '顯示摘要';
  const segs = d.rel.split('/');
  segs.slice(0, -1).forEach((seg, i) => { add(seg, segs.slice(0, i + 1).join('/')).title = '在檔案樹中顯示'; });
  const last = add(d.kind === 'md' ? titleOf(d.rel) : segs[segs.length - 1], null, 'cur');
  last.title = d.rel;
}

async function closeTab(id) {
  const i = st.tabs.findIndex((t) => t.id === id);
  if (i < 0) return;
  const tab = st.tabs[i];
  if (tab.doc && tab.doc.dirty) {
    const r = await confirmBox(`「${tab.doc.name}」有尚未儲存的變更`, '要在關閉前儲存嗎？', ['儲存', '不儲存', '取消']);
    if (r === 2) return;
    if (r === 0 && !(await saveDoc(tab.doc))) return;
  }
  if (tab.doc) tab.doc.destroy();
  st.tabs.splice(i, 1);
  if (st.active === id) {
    const next = st.tabs[Math.min(i, st.tabs.length - 1)];
    st.active = null;
    if (next) activate(next.id);
    else { $('#empty').hidden = false; syncChrome(); renderOutline(); }
  } else renderTabs();
  updateKeepAlive();
  saveSession();
}

function renderTabs() {
  $('#tabs').innerHTML = st.tabs.map((t) => {
    const d = t.doc;
    const name = d ? d.name : '…';
    return `<div class="tab${t.id === st.active ? ' on' : ''}${d && d.dirty ? ' dirty' : ''}" data-id="${t.id}" title="${esc(d ? d.rel : '')}" role="tab">`
      + `<span class="nm">${esc(name)}</span><span class="x" data-close="1" title="關閉（⌘W）">✕</span></div>`;
  }).join('');
  const on = $('#tabs .tab.on');
  if (on) on.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

/** 依目前文件更新工具列、模式按鈕、大綱、狀態列 */
function syncChrome() {
  renderTabs();
  $('#emptyAddBtn').textContent = st.bookId ? '快速開啟（⌘P）' : '加入資料夾…';
  const tab = activeTab();
  const d = tab && tab.doc;
  $('#backBtn').disabled = !tab || !tab.back.length;
  $('#fwdBtn').disabled = !tab || !tab.fwd.length;
  renderNav(tab, d);
  if (IS_POPOUT) document.title = `${d ? `${d.kind === 'md' ? titleOf(d.rel) : C.baseName(d.rel)} · ` : ''}${st.book ? st.book.name : ''} — MD Book`;
  const isMd = !!d && d.kind === 'md';
  $('#modeSeg').hidden = !isMd;
  if (isMd) for (const b of $$('#modeSeg button')) b.classList.toggle('on', b.dataset.mode === d.mode);
  $('#mdTools').hidden = !isMd || d.mode === 'read';
  $('#extBanner').hidden = !(d && d.extChanged);
  if (d && d.extChanged) $('#extBanner .t').textContent = d.extChanged;
  renderOutline();
  updateStatusBar();
  updateToolState();
}

function updateStatusBar() {
  const b = st.book;
  $('#stLeft').textContent = b ? `${b.name} · ${(b.summary.order || []).length.toLocaleString()} 篇${b.truncated ? '（已達檔案數上限）' : ''}${st.watching ? '' : ' · 未監看檔案變動'}` : '';
  const d = activeDoc();
  $('#stRight').textContent = d && d.info ? d.info() : '';
}

function updateToolState() {
  const d = activeDoc();
  if (!d || d.kind !== 'md' || !d.editor || d.mode === 'read') return;
  const a = d.editor.activeState();
  for (const b of $$('#mdTools [data-act]')) {
    const k = b.dataset.act;
    const on = k === 'h1' || k === 'h2' || k === 'h3' ? a.heading === Number(k[1]) : !!a[k];
    b.classList.toggle('on', on);
  }
}

let keepAliveOn = false;
function updateKeepAlive() {
  const any = st.tabs.some((t) => t.doc && t.doc.dirty);
  if (any === keepAliveOn || !td.view || !td.view.keepAlive) return;
  keepAliveOn = any;
  td.view.keepAlive(any);
}

/* ───────────── 儲存與外部修改 ───────────── */

async function saveDoc(doc) {
  if (!doc || doc.kind !== 'md' || !doc.editor) return true;
  const text = doc.editor.getText();
  const doc0 = doc.editor.state.doc;
  try {
    let r = await td.invoke('file.write', st.bookId, doc.rel, text, { eol: doc.eol, bom: doc.bom, expectMtime: doc.mtimeMs });
    if (r.conflict) {
      const c = await confirmBox(`「${doc.name}」已在外部被修改`, '要用你的版本覆蓋磁碟上的檔案嗎？', ['覆蓋', '重新載入（放棄我的變更）', '取消']);
      if (c === 2) return false;
      if (c === 1) { await reloadDoc(doc, true); return false; }
      r = await td.invoke('file.write', st.bookId, doc.rel, text, { eol: doc.eol, bom: doc.bom, force: true });
    }
    doc.mtimeMs = r.mtimeMs;
    doc.size = r.size;
    doc.text = text;
    doc.editor.savedDoc = doc0;
    doc.dirty = doc.editor.isDirty();
    doc.extChanged = '';
    renderTabs();
    updateKeepAlive();
    if (doc.id === st.active) syncChrome();
    return true;
  } catch (err) { fail(err); return false; }
}

async function reloadDoc(doc, force = false) {
  if (doc.kind === 'md' || doc.kind === 'text') {
    const data = await td.invoke('file.read', st.bookId, doc.rel).catch(() => null);
    if (!data || data.tooLarge || data.binary) return;
    if (!force && data.mtimeMs === doc.mtimeMs) return;
    doc.setText(data);
  } else if (doc.kind === 'image') doc.load();
  else if (doc.kind === 'pdf') doc.view.load();
  doc.extChanged = '';
  if (doc.id === st.active) syncChrome();
}

/** 後端通知檔案變動：沒有未儲存內容的文件自動重新載入，有的話顯示提示 */
function onFilesChanged(rels) {
  const set = new Set(rels);
  for (const t of [...st.tabs, p2.tab]) {
    const d = t.doc;
    if (!d || !set.has(d.rel)) continue;
    if (!st.fileSet.has(d.rel) && C.fileKind(d.rel) !== 'other') {
      d.extChanged = '這個檔案已被刪除或移動';
    } else if (d.dirty) {
      d.extChanged = '這個檔案已在外部被修改；儲存時會詢問是否覆蓋';
    } else { reloadDoc(d).catch(() => {}); continue; }
    if (d.id === st.active) syncChrome();
  }
}

/* ───────────── 書 ───────────── */

let tree;

function applySnapshot(snap) {
  st.book = { ...(st.book || {}), ...snap };
  st.fileSet = new Set(snap.files);
  st.nameIdx = null;
  const dirs = new Set();
  for (const f of snap.files) {
    let d = C.dirOf(f);
    while (d && !dirs.has(d)) { dirs.add(d); d = C.dirOf(d); }
  }
  st.dirSet = dirs;
  if (window.MdSearch && window.MdSearch.refreshDirHints) window.MdSearch.refreshDirHints();
}

function renderBooks() {
  const sel = $('#bookSel');
  sel.innerHTML = st.books.length
    ? st.books.map((b) => `<option value="${esc(b.id)}"${b.id === st.bookId ? ' selected' : ''}>${esc(b.name)}</option>`).join('')
    : '<option value="">（還沒有書）</option>';
  sel.disabled = !st.books.length;
}

async function openBook(id) {
  if (!id) return;
  if (st.bookId && st.bookId !== id) {
    if (st.tabs.some((t) => t.doc && t.doc.dirty)) {
      const r = await confirmBox('有尚未儲存的文件', '切換書會關閉所有分頁，要先全部儲存嗎？', ['全部儲存', '不儲存', '取消']);
      if (r === 2) { renderBooks(); return; }
      if (r === 0) for (const t of st.tabs) if (t.doc && t.doc.dirty && !(await saveDoc(t.doc))) { renderBooks(); return; }
    }
    saveSession(true);
    for (const t of st.tabs) if (t.doc) t.doc.destroy();
    st.tabs = [];
    closePane2();
    st.active = null;
  }
  const t0 = performance.now();
  busy('正在開啟…');
  let snap;
  try { snap = await td.invoke('book.open', id); } catch (err) { busy(); fail(err); return; } finally { busy(); }
  st.bookId = id;
  st.book = null;
  applySnapshot(snap);
  st.watching = snap.watching !== false;
  renderBooks();
  const sess = loadSession();
  await tree.reset(sess.expanded);
  renderSummary();
  window.MdSearch.resetSearchPanel();
  setSide(sess.side || st.side);
  syncChrome();
  $('#empty').hidden = false;
  if (performance.now() - t0 > 0) console.debug(`[MD Book] 開書 ${Math.round(performance.now() - t0)} ms`);
  // 還原上次開啟的分頁；沒有時開啟最後閱讀的文件或 README
  const tabs = (sess.tabs || []).filter((x) => st.fileSet.has(x.rel));
  if (tabs.length) {
    for (const x of tabs) await openPath(x.rel, { newTab: true, mode: x.mode, scroll: x.scroll, push: false });
    const a = st.tabs[Math.min(sess.active || 0, st.tabs.length - 1)];
    if (a) activate(a.id);
    if (sess.pane2 && st.fileSet.has(sess.pane2.rel)) await openInPane2(sess.pane2.rel, { scroll: sess.pane2.scroll, push: false });
    setPaneFocus(1);
  } else {
    const first = (snap.lastFile && st.fileSet.has(snap.lastFile) && snap.lastFile) || dirIndex('') || (snap.summary.order || [])[0];
    if (first) await openPath(first, { newTab: true });
  }
  updateStatusBar();
}

async function addBook() {
  try {
    const info = await td.invoke('books.add');
    if (info) await openBook(info.id);
  } catch (err) { fail(err); }
}

function busy(text) {
  const b = $('#busy');
  if (!text) { clearTimeout(busy.t); b.hidden = true; return; }
  $('.t', b).textContent = text;
  clearTimeout(busy.t);
  busy.t = setTimeout(() => { b.hidden = false; }, 300); // 很快完成時不閃一下
}

/* ───────────── 側欄：分頁、摘要、大綱 ───────────── */

function setSide(side) {
  st.side = side;
  for (const b of $$('#sideTabs [data-side]')) b.classList.toggle('on', b.dataset.side === side);
  $('#filesPanel').hidden = side !== 'files';
  $('#summaryPanel').hidden = side !== 'summary';
  $('#searchPanel').hidden = side !== 'search';
  if (side === 'summary') markSummary(true);
  saveSessionSoon();
}

const summaryDoc = { rel: 'SUMMARY.md' };
let summaryPreview = null;
let summaryLinks = null; // 路徑 → 摘要中的連結（第一個）

function renderSummary() {
  const s = st.book && st.book.summary;
  if (!s) return;
  summaryDoc.rel = s.fileName || 'SUMMARY.md';
  if (!summaryPreview) {
    summaryPreview = new Preview(summaryDoc, $('#summaryScroll'), $('#summaryDoc'));
    $('#summaryDoc').addEventListener('click', (e) => onDocClick(e, summaryDoc));
  }
  summaryPreview.render(s.markdown);
  summaryLinks = null;
  summaryPreview.whenComplete(() => markSummary(false));
  $('#summaryInfo').textContent = s.source === 'handwritten' ? `依 ${s.fileName}（手寫）` : '依資料夾自動產生';
  $('#writeSummaryBtn').hidden = s.source === 'handwritten';
  for (const t of st.tabs) if (t.doc && t.doc.renderFoot) t.doc.renderFoot();
}

/** 摘要中標示目前的文件 */
function markSummary(scroll = true) {
  const d = activeDoc();
  const box = $('#summaryDoc');
  for (const a of $$('a.current', box)) a.classList.remove('current');
  if (!d || !summaryPreview || !summaryPreview.complete) return;
  if (!summaryLinks) {
    summaryLinks = new Map();
    for (const a of $$('a[data-href]', box)) {
      const r = resolveHref(summaryDoc.rel, a.dataset.href);
      if (r.type === 'local' && !r.hash && !summaryLinks.has(r.path)) summaryLinks.set(r.path, a);
    }
  }
  const a = summaryLinks.get(d.rel);
  if (a) {
    a.classList.add('current');
    if (scroll && st.side === 'summary') a.scrollIntoView({ block: 'nearest' });
  }
}

let outlineItems = [];
/** 大綱浮在使用中文件的左上角；不是 Markdown 或沒有標題時不顯示 */
function showOutline(d, on) {
  const box = $('#outline');
  for (const v of $$('.md-view.has-ol')) if (!on || v !== d.el) v.classList.remove('has-ol');
  box.hidden = !on;
  if (!on) return;
  if (box.parentElement !== d.el) { d.el.append(box); box.classList.remove('peek'); }
  d.el.classList.add('has-ol');
  olResize.disconnect();
  olResize.observe(d.el);
  olResize.observe($('.pv-pane', d.el));
  syncOutlineSize();
}

/** 內容區太窄（< 640px，例如窄視窗的分割模式）時大綱只留左上角的小按鈕，點開才暫時浮在內容上；收合時不讓出位置 */
const OL_NARROW = 640;
const olResize = new ResizeObserver(() => syncOutlineSize());
function syncOutlineSize() {
  const box = $('#outline');
  const v = box.parentElement;
  if (box.hidden || !v || !v.classList.contains('md-view')) return;
  const w = v.classList.contains('mode-edit') ? v.clientWidth : $('.pv-pane', v).clientWidth;
  const narrow = w > 0 && w < OL_NARROW;
  const shut = box.classList.contains('collapsed') || (narrow && !box.classList.contains('peek'));
  v.classList.toggle('ol-narrow', narrow);
  v.classList.toggle('ol-mini', shut || narrow);
  box.classList.toggle('shut', shut);
}

function renderOutline() {
  const d = activeDoc();
  const list = $('#outlineList');
  if (!d || d.kind !== 'md') { outlineItems = []; list.innerHTML = ''; showOutline(d, false); return; }
  const hs = C.extractMeta(d.getText(), { maxLevel: 4 }).headings;
  outlineItems = hs;
  if (!hs.length) { list.innerHTML = ''; showOutline(d, false); return; }
  showOutline(d, true);
  const min = Math.min(...hs.map((h) => h.level));
  list.innerHTML = hs.map((h, i) => `<div class="o l${h.level}" data-i="${i}" style="padding-left:${8 + (h.level - min) * 12}px" title="${esc(h.text)}">${esc(h.text || '（空白標題）')}</div>`).join('');
  markOutline(d);
}

function markOutline(doc) {
  if (!doc || doc.kind !== 'md' || doc.mode === 'edit') return;
  const hs = doc.preview.headings();
  const y = doc.scroll.scrollTop + 24;
  let cur = -1;
  for (let i = 0; i < hs.length; i++) { if (hs[i].offsetTop <= y) cur = i; else break; }
  const items = $$('#outlineList .o');
  items.forEach((el, i) => el.classList.toggle('cur', i === cur));
}

/* ───────────── 檔案樹的操作 ───────────── */

function treeContext(n, e) {
  const items = [];
  const dir = n ? (n.dir ? n.rel : C.dirOf(n.rel)) : '';
  if (n && !n.dir) {
    items.push(['開啟', () => openPath(n.rel, { pane: 1 })], ['在新分頁開啟', () => openPath(n.rel, { newTab: true })], ['在右側分割畫面開啟（⌥點擊）', () => openPath(n.rel, { pane: 2 })]);
    const d = activeDoc();
    if (d && d.rel !== n.rel) items.push(['複製連結（相對於目前文件）', () => copyLink(d.rel, n.rel)]);
    items.push(['複製路徑', () => copyText(n.rel).then(() => toast('已複製', 'success'))], '-');
  }
  if (n && n.dir) {
    items.push(['在此資料夾搜尋…', () => window.MdSearch.openFolderSearch(n.rel)], '-');
  }
  items.push(['新增 Markdown 檔案…', () => newFile(dir)], ['新增資料夾…', () => newFolder(dir)]);
  if (n) {
    items.push('-', ['重新命名…', () => renameEntry(n)], ['移到垃圾桶', () => trashEntry(n)], '-', ['在檔案管理員中顯示', () => td.invoke('file.reveal', st.bookId, n.rel).catch(fail)]);
    if (n.dir) items.push(['匯出這個資料夾為 PDF…', () => window.MdExport.exportPdf('dir', n.rel)]);
    else if (C.fileKind(n.rel) === 'md') items.push(['匯出為 PDF…', () => window.MdExport.exportPdf('doc', n.rel)]);
  }
  showMenu(items, e.clientX, e.clientY);
}

function showMenu(items, x, y) {
  const m = $('#ctxMenu');
  m.innerHTML = items.map((it, i) => (it === '-' ? '<div class="sep"></div>' : `<button class="item" data-i="${i}">${esc(it[0])}</button>`)).join('');
  m.hidden = false;
  const w = m.offsetWidth;
  const h = m.offsetHeight;
  m.style.left = `${Math.min(x, innerWidth - w - 4)}px`;
  m.style.top = `${Math.min(y, innerHeight - h - 4)}px`;
  m.onclick = (ev) => {
    const b = ev.target.closest('[data-i]');
    if (!b) return;
    m.hidden = true;
    Promise.resolve(items[Number(b.dataset.i)][1]()).catch(fail);
  };
}

async function copyLink(fromRel, toRel) {
  const title = (st.book.titles && st.book.titles[toRel]) || C.titleFromName(C.baseName(toRel));
  const link = C.fileKind(toRel) === 'image' ? `![${C.escLinkText(title)}](${C.linkPath(relPath(fromRel, toRel))})` : `[${C.escLinkText(title)}](${C.linkPath(relPath(fromRel, toRel))})`;
  await copyText(link);
  toast(`已複製：${link}`, 'success');
}

const badName = (v) => {
  const s = String(v || '').trim();
  if (!s) return '請輸入名稱';
  if (/(^|\/)\.\.?(\/|$)/.test(s) || /[\\:*?"<>|\0]/.test(s) || s.startsWith('/')) return '名稱不可包含 \\ : * ? " < > | 或 ..';
  return '';
};

async function newFile(dir) {
  const v = await ask('新增 Markdown 檔案（可以包含子資料夾）', `${dir ? `${dir}/` : ''}未命名.md`, { validate: badName, selectBase: true });
  if (!v) return;
  let rel = v.trim().replace(/\/+$/, '');
  if (C.fileKind(rel) !== 'md') rel += '.md';
  const created = await td.invoke('file.create', st.bookId, rel, 'file');
  st.fileSet.add(created);
  st.nameIdx = null;
  await tree.reload([C.dirOf(created)]);
  await openPath(created, { newTab: true, mode: 'split' });
}

async function newFolder(dir) {
  const v = await ask('新增資料夾', `${dir ? `${dir}/` : ''}新資料夾`, { validate: badName, selectBase: true });
  if (!v) return;
  const rel = await td.invoke('file.create', st.bookId, v.trim().replace(/\/+$/, ''), 'dir');
  await tree.reload([C.dirOf(rel)]);
  tree.toggle(rel, true);
}

async function renameEntry(n) {
  const v = await ask(`重新命名「${n.name}」`, n.rel, { validate: badName, selectBase: true });
  if (!v || v.trim() === n.rel) return;
  const want = v.trim().replace(/\/+$/, '');
  // 其他文件中指向它（或資料夾中的檔案）的連結：詢問是否一併改寫
  let updateLinks = false;
  const dirty = st.tabs.filter((t) => t.doc && t.doc.dirty).map((t) => t.doc.rel);
  try {
    const plan = await td.invoke('links.renamePlan', st.bookId, n.rel, want);
    if (plan.links) {
      const list = plan.files.slice(0, 6).map((f) => `・${f.rel}（${f.count}）`).join('\n') + (plan.files.length > 6 ? `\n…等 ${plan.files.length} 篇` : '');
      const notes = [];
      if (plan.textRefs) notes.push(`文字中直接寫的路徑（${plan.textRefs} 處）不會更改。`);
      const dirtyHit = plan.files.filter((f) => dirty.includes(f.rel));
      if (dirtyHit.length) notes.push(`有未儲存修改的文件不會更改：${dirtyHit.map((f) => f.rel).join('、')}。`);
      notes.push('寫入前會備份，可以在搜尋分頁「復原上一次」還原連結。');
      const r = await confirmBox(`同時更新 ${plan.files.length} 篇文件中的 ${plan.links} 個連結？`, `${list}\n\n${notes.join('\n')}`, ['更新連結', '只重新命名', '取消']);
      if (r === 2 || r == null || r < 0) return;
      updateLinks = r === 0;
    }
  } catch (err) { console.warn(err); }
  const res = await td.invoke('file.rename', st.bookId, n.rel, want, { updateLinks, skip: dirty });
  const to = res.to;
  if (res.links) toast(`已重新命名，並更新 ${res.files} 篇文件中的 ${res.links} 個連結${res.skipped.length ? `；略過 ${res.skipped.length} 篇` : ''}`, res.skipped.length ? 'warn' : 'success');
  for (const t of st.tabs) {
    const d = t.doc;
    if (!d) continue;
    if (d.rel === n.rel) d.rel = to;
    else if (d.rel.startsWith(`${n.rel}/`)) d.rel = to + d.rel.slice(n.rel.length);
  }
  await tree.reload([C.dirOf(n.rel), C.dirOf(to)]);
  syncChrome();
  saveSession();
}

async function trashEntry(n) {
  const r = await confirmBox(`把「${n.name}」移到垃圾桶？`, n.dir ? '資料夾裡的所有檔案也會一起移到垃圾桶。' : n.rel, ['移到垃圾桶', '取消']);
  if (r !== 0) return;
  await td.invoke('file.trash', st.bookId, n.rel);
  for (const t of [...st.tabs]) {
    const d = t.doc;
    if (d && (d.rel === n.rel || d.rel.startsWith(`${n.rel}/`))) { d.dirty = false; await closeTab(t.id); }
  }
  await tree.reload([C.dirOf(n.rel)]);
}

/* ───────────── 文件中尋找（閱讀模式） ───────────── */

const finder = { hits: [], cur: -1, q: '' };

function openFind() {
  const d = activeDoc();
  if (!d) return;
  if (d.kind === 'pdf') { d.view.focusFind(); return; }
  if (d.kind !== 'md') return;
  const sel = String(window.getSelection() || '').trim();
  if (d.mode !== 'read' && d.editor) { d.editor.openSearch(sel && sel.length < 200 && !sel.includes('\n') ? sel : null); return; }
  $('#findBar').hidden = false;
  const input = $('#findInput');
  if (sel && sel.length < 200 && !sel.includes('\n')) input.value = sel;
  input.focus();
  input.select();
  if (input.value) runFind(input.value);
}

function clearHits() {
  for (const m of finder.hits) {
    const p = m.parentNode;
    if (!p) continue;
    m.replaceWith(document.createTextNode(m.textContent));
    p.normalize();
  }
  finder.hits = [];
  finder.cur = -1;
}

function closeFind() {
  if ($('#findBar').hidden) return;
  clearHits();
  $('#findBar').hidden = true;
  $('#findCount').textContent = '';
}

const MAX_HITS = 5000;
function runFind(q) {
  const d = activeDoc();
  clearHits();
  finder.q = q;
  if (!q || !d || d.kind !== 'md') { $('#findCount').textContent = ''; return; }
  d.preview.whenComplete(() => {
    if (finder.q !== q) return;
    const ql = q.toLowerCase();
    const walker = document.createTreeWalker(d.art, NodeFilter.SHOW_TEXT);
    const nodes = [];
    for (let n = walker.nextNode(); n; n = walker.nextNode()) if (n.nodeValue.toLowerCase().includes(ql)) nodes.push(n);
    const hits = [];
    for (const node of nodes) {
      if (hits.length >= MAX_HITS) break;
      let text = node.nodeValue;
      let cur = node;
      let i = text.toLowerCase().indexOf(ql);
      while (i >= 0 && hits.length < MAX_HITS) {
        const match = cur.splitText(i);
        const rest = match.splitText(q.length);
        const mark = document.createElement('mark');
        mark.className = 'find-hit';
        match.replaceWith(mark);
        mark.append(match);
        hits.push(mark);
        cur = rest;
        text = rest.nodeValue;
        i = text.toLowerCase().indexOf(ql);
      }
    }
    finder.hits = hits;
    // 從目前畫面的位置開始
    const top = d.scroll.scrollTop;
    finder.cur = hits.findIndex((m) => m.offsetTop >= top);
    if (finder.cur < 0) finder.cur = hits.length ? 0 : -1;
    showHit();
  });
}

function showHit() {
  const n = finder.hits.length;
  $('#findCount').textContent = n ? `${finder.cur + 1} / ${n}${n >= MAX_HITS ? '+' : ''}` : (finder.q ? '找不到' : '');
  finder.hits.forEach((m, i) => m.classList.toggle('cur', i === finder.cur));
  const m = finder.hits[finder.cur];
  if (m) m.scrollIntoView({ block: 'center' });
}

function stepFind(dir) {
  if (!finder.hits.length) return;
  finder.cur = (finder.cur + dir + finder.hits.length) % finder.hits.length;
  showHit();
}

async function findToReplace() {
  const d = activeDoc();
  if (!d || d.kind !== 'md') return;
  const q = $('#findInput').value;
  closeFind();
  await d.setMode('split');
  if (d.editor) d.editor.openSearch(q, { replace: true });
}

/* ───────────── 快速開啟 ───────────── */

const qo = { items: [], sel: 0 };

function openQuick() {
  if (!st.book) return;
  $('#quickOpen').hidden = false;
  const input = $('#qoInput');
  input.value = '';
  input.focus();
  filterQuick('');
}

function filterQuick(q) {
  const titles = st.book.titles || {};
  const qt = q.trim();
  let items;
  if (!qt) {
    const open = st.tabs.map((t) => t.doc && t.doc.rel).filter(Boolean);
    const rest = (st.book.summary.order || []).filter((r) => !open.includes(r));
    items = [...open, ...rest].slice(0, 80).map((rel) => ({ rel }));
  } else if (window.SearchCore && window.SearchCore.isPathGlob(qt)) {
    const match = window.SearchCore.compilePathPattern(qt);
    items = match ? st.book.files.filter((rel) => match(rel)).slice(0, 80).map((rel) => ({ rel })) : [];
  } else {
    const scored = [];
    for (const rel of st.book.files) {
      const t = titles[rel] || '';
      const s = Math.max(C.fuzzyScore(rel, q), t ? C.fuzzyScore(t, q) + 5 : -1);
      if (s >= 0) scored.push({ rel, s });
    }
    scored.sort((a, b) => b.s - a.s);
    items = scored.slice(0, 80);
  }
  qo.items = items;
  qo.sel = 0;
  renderQuick();
}

function renderQuick() {
  const titles = st.book.titles || {};
  const icon = { md: '📄', image: '🖼', pdf: '📕', text: '📃' };
  $('#qoList').innerHTML = qo.items.length
    ? qo.items.map((it, i) => `<div class="qi${i === qo.sel ? ' on' : ''}" data-i="${i}"><span class="t">${icon[C.fileKind(it.rel)] || ''} ${esc(titles[it.rel] || C.baseName(it.rel))}</span><span class="p">${esc(it.rel)}</span></div>`).join('')
    : '<div class="none">找不到符合的檔案</div>';
  const on = $('#qoList .qi.on');
  if (on) on.scrollIntoView({ block: 'nearest' });
}

function closeQuick() { $('#quickOpen').hidden = true; }

/* ───────────── 工作階段（重新開啟時還原） ───────────── */

const sessKey = (id) => `mdbook:s:${id}`;
function loadSession() {
  try { return JSON.parse(localStorage.getItem(sessKey(st.bookId)) || '{}') || {}; } catch { return {}; }
}
function saveSession(now) {
  if (!st.bookId) return;
  if (!now) { saveSessionSoon(); return; }
  const data = {
    tabs: st.tabs.filter((t) => t.doc).map((t) => ({ rel: t.doc.rel, mode: t.doc.mode, scroll: t.doc.scrollState() })),
    active: Math.max(0, st.tabs.findIndex((t) => t.id === st.active)),
    expanded: tree ? [...tree.expanded].filter(Boolean) : [],
    side: st.side,
    pane2: p2.open && p2.tab.doc ? { rel: p2.tab.doc.rel, scroll: p2.tab.doc.scrollState() } : null,
  };
  try { localStorage.setItem(sessKey(st.bookId), JSON.stringify(data)); } catch { /* 空間不足時略過 */ }
}
const saveSessionSoon = debounce(() => saveSession(true), 500);

/* ───────────── 設定 ───────────── */

async function loadSettings() {
  try { st.settings = await td.settings.get(); } catch { st.settings = {}; }
  const root = document.documentElement.style;
  root.setProperty('--read-font', `${Number(setting('mdBook.fontSize', 16))}px`);
  root.setProperty('--read-width', `${Number(setting('mdBook.contentWidth', 820))}px`);
  for (const t of st.tabs) {
    const d = t.doc;
    if (d && d.editor) d.editor.setOptions({ lineNumbers: setting('mdBook.editor.lineNumbers', true) !== false, wrap: setting('mdBook.editor.wordWrap', true) !== false, fontSize: Number(setting('mdBook.editor.fontSize', 14)) });
  }
}

/* ───────────── 事件綁定 ───────────── */

function bindUi() {
  tree = new window.FileTree($('#tree'), {
    list: (dir) => td.invoke('tree.list', st.bookId, dir),
    onOpen: (n, { newTab, alt }) => openPath(n.rel, { newTab, pane: alt ? 2 : undefined }),
    onContext: treeContext,
    onExpand: () => saveSessionSoon(),
    onRows: (n) => { $('#treeEmpty').hidden = n > 0; $('#treeEmpty').textContent = '這個資料夾裡沒有 Markdown、圖片或 PDF'; },
    title: (rel) => (st.book && st.book.titles && st.book.titles[rel]) || '',
  });

  $('#bookSel').addEventListener('change', (e) => openBook(e.target.value));
  $('#addBookBtn').onclick = addBook;
  $('#emptyAddBtn').onclick = () => (st.bookId ? openQuick() : addBook());
  $('#bookMenuBtn').onclick = (e) => { e.stopPropagation(); $('#bookMenu').hidden = !$('#bookMenu').hidden; };
  $('#bookMenu').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    $('#bookMenu').hidden = true;
    const id = st.bookId;
    try {
      switch (b.dataset.act) {
        case 'addBook': await addBook(); break;
        case 'renameBook': {
          if (!id) return;
          const v = await ask('書的名稱', st.book.name, { validate: (x) => (x.trim() ? '' : '請輸入名稱') });
          if (v) { await td.invoke('books.rename', id, v.trim()); st.book.name = v.trim(); updateStatusBar(); }
          break;
        }
        case 'revealBook': if (id) await td.invoke('file.reveal', id, ''); break;
        case 'refreshBook': if (id) { await td.invoke('book.refresh', id); await tree.reloadAll(); toast('已重新整理', 'success'); } break;
        case 'rebuildBook': if (id) { busy('正在重建摘要…'); try { applySnapshot(await td.invoke('book.rebuild', id)); renderSummary(); updateStatusBar(); } finally { busy(); } toast('已重建摘要', 'success'); } break;
        case 'writeSummary': await writeSummary(); break;
        case 'checkLinks': await window.MdSearch.checkLinks(); break;
        case 'exportBook': await window.MdExport.exportPdf('book'); break;
        case 'searchBook': window.MdSearch.openBookSearch(''); break;
        case 'removeBook': {
          if (!id) return;
          const r = await confirmBox(`從清單移除「${st.book.name}」？`, '只會移除清單與暫存，不會刪除資料夾裡的檔案。', ['移除', '取消']);
          if (r !== 0) return;
          for (const t of st.tabs) if (t.doc) t.doc.destroy();
          st.tabs = [];
          st.active = null;
          localStorage.removeItem(sessKey(id));
          await td.invoke('books.remove', id);
          st.bookId = null;
          st.book = null;
          const r2 = await td.invoke('books.list');
          st.books = r2.books;
          if (r2.current) await openBook(r2.current);
          else { renderBooks(); await tree.reset([]).catch(() => {}); $('#summaryDoc').innerHTML = ''; syncChrome(); $('#empty').hidden = false; }
          break;
        }
        default:
      }
    } catch (err) { fail(err); }
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('#bookMenu, #bookMenuBtn')) $('#bookMenu').hidden = true;
    if (!e.target.closest('#ctxMenu')) $('#ctxMenu').hidden = true;
  });

  $('#sideTabs').addEventListener('click', (e) => { const b = e.target.closest('[data-side]'); if (b) setSide(b.dataset.side); });
  $('#newFileBtn').onclick = () => { if (st.bookId) newFile(activeDoc() ? C.dirOf(activeDoc().rel) : '').catch(fail); };
  $('#collapseBtn').onclick = () => tree.collapseAll();
  $('#writeSummaryBtn').onclick = () => writeSummary();
  $('#outlineToggle').onclick = () => {
    const o = $('#outline');
    const v = o.parentElement;
    if (v && v.classList.contains('ol-narrow')) o.classList.toggle('peek'); // 窄畫面：暫時打開，不記住
    else {
      o.classList.toggle('collapsed');
      localStorage.setItem('mdbook:outline', o.classList.contains('collapsed') ? '0' : '1');
    }
    syncOutlineSize();
  };
  if (localStorage.getItem('mdbook:outline') === '0') $('#outline').classList.add('collapsed');
  $('#outlineList').addEventListener('click', (e) => {
    const o = e.target.closest('.o');
    const d = activeDoc();
    if (!o || !d || d.kind !== 'md') return;
    const h = outlineItems[Number(o.dataset.i)];
    if (!h) return;
    if (d.mode === 'edit' && d.editor) { d.editor.scrollToLine(h.line, { select: true }); d.editor.focus(); return; }
    d.preview.scrollToAnchor(h.slug);
    if (d.mode === 'split' && d.editor) d.editor.scrollToLine(h.line);
  });

  $('#tabs').addEventListener('click', (e) => {
    const t = e.target.closest('.tab');
    if (!t) return;
    if (e.target.closest('[data-close]')) closeTab(t.dataset.id);
    else activate(t.dataset.id);
  });
  $('#tabs').addEventListener('auxclick', (e) => { const t = e.target.closest('.tab'); if (t && e.button === 1) closeTab(t.dataset.id); });
  $('#backBtn').onclick = () => goHistory(-1);
  $('#navBack').onclick = () => goHistory(-1);
  $('#fullBtn').onclick = () => setFull();
  $('#popBtn').onclick = popOut;
  if (IS_POPOUT) { document.documentElement.classList.add('popout'); $('#popBtn').hidden = true; }
  bindPanes();
  $('#fullExit').onclick = () => setFull(false);
  document.addEventListener('visibilitychange', () => { if (!document.hidden && tree) requestAnimationFrame(() => tree.repaint()); });
  document.addEventListener('fullscreenchange', () => { if (!document.fullscreenElement && document.body.classList.contains('full')) setFull(false); });
  lb.bind();
  $('#crumbs').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-crumb]');
    if (!b) return;
    const rel = b.dataset.crumb;
    if (!rel) { setSide('summary'); return; }
    setSide('files');
    await tree.reveal(rel);
    await tree.toggle(rel, true);
    tree.select(rel);
  });
  // 滑鼠側邊的上一頁／下一頁鍵
  window.addEventListener('mouseup', (e) => {
    if (e.button === 3) { e.preventDefault(); goHistory(-1); } else if (e.button === 4) { e.preventDefault(); goHistory(1); }
  });
  $('#fwdBtn').onclick = () => goHistory(1);
  $('#modeSeg').addEventListener('click', (e) => { const b = e.target.closest('[data-mode]'); const d = activeDoc(); if (b && d && d.setMode) d.setMode(b.dataset.mode); });
  $('#mdTools').addEventListener('mousedown', (e) => { if (e.target.closest('[data-act]')) e.preventDefault(); });
  $('#mdTools').addEventListener('click', (e) => {
    const b = e.target.closest('[data-act]');
    const d = activeDoc();
    if (!b || !d || !d.editor) return;
    if (b.dataset.act === 'save') saveDoc(d);
    else if (b.dataset.act === 'find') d.editor.openSearch(null);
    else d.editor.action(b.dataset.act);
  });
  $('#extBanner').addEventListener('click', (e) => {
    const b = e.target.closest('[data-b]');
    const d = activeDoc();
    if (!b || !d) return;
    if (b.dataset.b === 'reload') reloadDoc(d, true).catch(fail);
    else { d.extChanged = ''; syncChrome(); }
  });

  const findInput = $('#findInput');
  const findSoon = debounce(() => runFind(findInput.value), 150);
  findInput.addEventListener('input', findSoon);
  findInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); findSoon.cancel(); if (finder.q !== findInput.value) runFind(findInput.value); else stepFind(e.shiftKey ? -1 : 1); } else if (e.key === 'Escape') { e.preventDefault(); closeFind(); }
  });
  $('#findBar').addEventListener('click', (e) => {
    const b = e.target.closest('[data-f]');
    if (!b) return;
    if (b.dataset.f === 'next') stepFind(1);
    else if (b.dataset.f === 'prev') stepFind(-1);
    else if (b.dataset.f === 'close') closeFind();
    else if (b.dataset.f === 'replace') findToReplace();
  });

  const qoInput = $('#qoInput');
  const qoSoon = debounce(() => filterQuick(qoInput.value), 60);
  qoInput.addEventListener('input', qoSoon);
  qoInput.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      qo.sel = Math.max(0, Math.min(qo.items.length - 1, qo.sel + (e.key === 'ArrowDown' ? 1 : -1)));
      renderQuick();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      qoSoon.cancel();
      if (qoInput.value && !qo.items.length) filterQuick(qoInput.value);
      const it = qo.items[qo.sel];
      closeQuick();
      if (it) openPath(it.rel, { newTab: e.metaKey || e.ctrlKey, pane: e.altKey ? 2 : undefined });
    } else if (e.key === 'Escape') { e.preventDefault(); closeQuick(); }
  });
  $('#qoList').addEventListener('click', (e) => {
    const r = e.target.closest('.qi');
    if (!r) return;
    const it = qo.items[Number(r.dataset.i)];
    closeQuick();
    if (it) openPath(it.rel, { newTab: e.metaKey || e.ctrlKey });
  });
  $('#quickOpen').addEventListener('mousedown', (e) => { if (e.target.id === 'quickOpen') closeQuick(); });

  // 側欄寬度
  const sw = Number(localStorage.getItem('mdbook:side'));
  if (sw) document.documentElement.style.setProperty('--side-w', `${sw}px`);
  const rz = $('#sideResize');
  rz.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    rz.setPointerCapture(e.pointerId);
    rz.classList.add('drag');
    const move = (ev) => document.documentElement.style.setProperty('--side-w', `${Math.max(180, Math.min(640, ev.clientX))}px`);
    const up = (ev) => {
      rz.classList.remove('drag');
      rz.removeEventListener('pointermove', move);
      rz.removeEventListener('pointerup', up);
      localStorage.setItem('mdbook:side', String(Math.max(180, Math.min(640, ev.clientX))));
      tree.schedule();
    };
    rz.addEventListener('pointermove', move);
    rz.addEventListener('pointerup', up);
  });

  window.addEventListener('keydown', onKey, true);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') saveSession(true);
    else if (st.bookId && !st.watching) td.invoke('book.refresh', st.bookId).catch(() => {});
  });
  window.addEventListener('pagehide', () => saveSession(true));
}

async function writeSummary() {
  if (!st.bookId) return;
  try {
    const r = await td.invoke('book.writeSummary', st.bookId);
    if (r.status === 'written') toast(`已寫入 ${r.file}`, 'success');
    else toast(`${r.file} 是手寫的摘要，沒有覆蓋`, 'warn');
  } catch (err) { fail(err); }
}

function onKey(e) {
  if (lb.isOpen()) { lb.onKey(e); return; }
  const mod = e.metaKey || e.ctrlKey;
  if (mod && e.altKey && (e.code === 'Backslash' || e.key === '\\')) { e.preventDefault(); togglePane2(); return; }
  if (e.key === 'F11' || (e.key.toLowerCase() === 'f' && e.metaKey && e.ctrlKey)) { e.preventDefault(); setFull(); return; }
  const inEditor = !!(e.target.closest && e.target.closest('.cm-editor'));
  if (e.altKey && !mod && !inEditor && (e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !/^(INPUT|TEXTAREA)$/.test(e.target.tagName)) {
    e.preventDefault(); goHistory(e.key === 'ArrowLeft' ? -1 : 1); return;
  }
  const d = activeDoc();
  if (e.key === 'Escape') {
    if (!$('#quickOpen').hidden) { closeQuick(); e.preventDefault(); return; }
    if (!$('#findBar').hidden) { closeFind(); e.preventDefault(); return; }
    $('#ctxMenu').hidden = true;
    $('#bookMenu').hidden = true;
    if (document.body.classList.contains('full') && !inEditor) { e.preventDefault(); setFull(false); }
    return;
  }
  if (!mod || e.altKey) return;
  const k = e.key.toLowerCase();
  if (k === 's') { e.preventDefault(); if (d) saveDoc(d); } else if (k === 'p') { e.preventDefault(); openQuick(); } else if (k === 'e' && !e.shiftKey) {
    e.preventDefault();
    if (d && d.setMode) d.setMode(d.mode === 'read' ? 'edit' : 'read');
  } else if (k === '\\') {
    e.preventDefault();
    if (d && d.setMode) d.setMode(d.mode === 'split' ? 'read' : 'split');
  } else if (k === 'f' && e.shiftKey && !e.altKey) {
    e.preventDefault();
    window.MdSearch.openBookSearch();
  } else if (k === 'f' && !e.shiftKey) {
    if (inEditor) return; // CodeMirror 自己的搜尋面板
    e.preventDefault();
    openFind();
  } else if (k === 'w') {
    e.preventDefault();
    if (st.active) closeTab(st.active);
  } else if ((k === '[' || k === ']') && !inEditor) {
    e.preventDefault();
    goHistory(k === '[' ? -1 : 1);
  }
}

/* ───────────── 後端事件 ───────────── */

function bindEvents() {
  td.on('book:changed', async (data) => {
    if (!data || data.bookId !== st.bookId) return;
    const oldSummary = st.book && st.book.summary && st.book.summary.markdown;
    if (data.snapshot) applySnapshot(data.snapshot);
    if (data.full) await tree.reloadAll();
    else if (data.dirs && data.dirs.length) await tree.reload(data.dirs);
    if (st.book && st.book.summary.markdown !== oldSummary) renderSummary();
    if (data.files && data.files.length) onFilesChanged(data.files);
    // 連結狀態可能改變（新增或刪除檔案）
    if (data.snapshot) for (const t of st.tabs) if (t.doc && t.doc.preview) for (const a of $$('a[data-href]', t.doc.art)) { a.classList.remove('broken'); markLink(a, t.doc.rel); }
    updateStatusBar();
  });
  td.on('books:changed', (data) => { st.books = data.books || []; renderBooks(); });
  td.on('book:switch', (data) => { if (data && data.id) { td.invoke('books.list').then((r) => { st.books = r.books; openBook(data.id); }); } });
  td.on('settings:changed', async (data) => {
    await loadSettings();
    if (data && /showOtherFiles/.test(data.key)) tree.reloadAll();
  });
}

/* ───────────── 啟動 ───────────── */

async function main() {
  bindUi();
  bindEvents();
  window.MdSearch.bindSearchPanel();
  window.MdExport.bindExportShare();
  await loadSettings();
  try {
    const r = await td.invoke('books.list');
    st.books = r.books || [];
    renderBooks();
    // 獨立視窗：開啟網址指定的書與文件
    const q = new URLSearchParams(location.search);
    const want = IS_POPOUT && q.get('book');
    const id = want && st.books.some((b) => b.id === want) ? want
      : r.current && st.books.some((b) => b.id === r.current) ? r.current : (st.books[0] && st.books[0].id);
    if (id) await openBook(id);
    else syncChrome();
    const rel = IS_POPOUT && q.get('rel');
    if (rel && st.fileSet.has(rel) && (!activeDoc() || activeDoc().rel !== rel)) await openPath(rel, { pane: 1, push: false });
    if (IS_POPOUT) history.replaceState(null, '', location.pathname);
  } catch (err) { fail(err); }
}

// 等後面的 script（search-panel.js、pdf-view.js）都載入後再開始
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', main); else main();
