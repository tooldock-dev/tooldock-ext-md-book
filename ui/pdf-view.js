'use strict';
/**
 * PDF 分頁：擴充內附的 pdf.js（pdfjs-dist）逐頁顯示。
 * - 後端讀成 base64（上限 50 MB），這裡轉成 Uint8Array 交給 pdf.js；worker 與字型、CMap 從自己的 tbx-ext:// 載入
 * - 只畫出捲動到的頁面附近，離目前頁面太遠的頁面釋放掉
 * - 文字層可以選取、複製；工具列的搜尋框跨頁搜尋文字
 * - PDF 裡的連結只開 http(s)，用瀏覽器開啟；不執行 PDF 裡的 JavaScript（pdf.js 6 不支援）
 * 取自 tooldock-ext-code-editor 的 ui/pdf-view.js；改成從書中讀取（asset.pdf），可以指定開啟的頁碼（連結的 #page=3）。
 * 依賴 app.js 的全域：$、$$、td、st、ask、fail、fmtSize、updateStatusBar
 */


/* PDF 縮放與搜尋的純函式（同程式碼編輯器的 code-core.js） */
const P = (() => {
  const PDF_ZOOMS = [0.1, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4, 6, 8];
  const clampZoom = (s) => Math.max(0.1, Math.min(8, s));
  function pdfScale(mode, pageW, pageH, boxW, boxH) {
    if (typeof mode === 'number') return clampZoom(mode);
    if (!(pageW > 0) || !(pageH > 0)) return 1;
    return clampZoom(mode === 'page' ? Math.min(boxW / pageW, boxH / pageH) : boxW / pageW);
  }
  function pdfZoomStep(cur, dir) {
    const eps = 1e-6;
    const next = dir > 0 ? PDF_ZOOMS.find((z) => z > cur + eps) : [...PDF_ZOOMS].reverse().find((z) => z < cur - eps);
    return next === undefined ? cur : next;
  }
  function findInPages(pages, query, from, dir = 1) {
    const q = String(query || '').toLowerCase();
    if (!q) return null;
    const hits = [];
    pages.forEach((text, page) => {
      const s = String(text || '').toLowerCase();
      for (let i = s.indexOf(q); i >= 0; i = s.indexOf(q, i + 1)) hits.push({ page, index: i });
    });
    if (!hits.length) return null;
    const after = (h) => h.page > from.page || (h.page === from.page && h.index > from.index);
    const before = (h) => h.page < from.page || (h.page === from.page && h.index < from.index);
    const hit = dir > 0 ? hits.find(after) || hits[0] : [...hits].reverse().find(before) || hits[hits.length - 1];
    return { ...hit, count: hits.length };
  }
  return { PDF_ZOOMS, pdfScale, pdfZoomStep, findInPages };
})();

let pdfLib = null;
const pdfAsset = (p) => new URL(`../node_modules/pdfjs-dist/${p}`, location.href).href;

function loadPdfLib() {
  if (!pdfLib) {
    pdfLib = import('../node_modules/pdfjs-dist/build/pdf.min.mjs').then((m) => {
      m.GlobalWorkerOptions.workerSrc = pdfAsset('build/pdf.worker.min.mjs');
      return m;
    }).catch((err) => {
      pdfLib = null;
      throw new Error(`無法載入 PDF 檢視器（pdf.js）：${err.message}`);
    });
  }
  return pdfLib;
}

function b64ToBytes(b64) {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

const PDF_KEEP = 6; // 目前頁面前後各保留幾頁的畫面
const PDF_MAX_CANVAS = 16 * 1024 * 1024; // 單頁 canvas 的像素上限，放大時改用較低的解析度

class PdfView {
  constructor(tab, host) {
    this.tab = tab;
    this.lib = null;
    this.doc = null;
    this.task = null;
    this.pages = []; // { num, div, w, h（倍率 1、已旋轉，pt）, state, renderTask }
    this.mode = 'width'; // 'width' | 'page' | 數字
    this.scale = 1;
    this.rotation = 0;
    this.texts = null; // 各頁文字（搜尋用）
    this.hit = null; // 目前搜尋到的位置 { page, index }
    this.seq = 0;
    this.cur = 1;
    this.el = document.createElement('div');
    this.el.className = 'view pdf-view';
    const zooms = P.PDF_ZOOMS.map((z) => `<option value="${z}">${Math.round(z * 100)}%</option>`).join('');
    this.el.innerHTML = '<div class="img-bar pdf-bar">'
      + '<button class="ib sm" data-a="prev" title="上一頁">↑</button><input class="pdf-page" title="頁碼（Enter 前往）"><span class="pdf-total"></span>'
      + '<button class="ib sm" data-a="next" title="下一頁">↓</button><span class="pdf-gap"></span>'
      + '<button class="ib sm" data-a="out" title="縮小（⌘／Ctrl＋滾輪）">−</button>'
      + `<select class="pdf-zoom" title="縮放"><option value="width">符合寬度</option><option value="page">符合頁面</option>${zooms}<option value="custom" hidden></option></select>`
      + '<button class="ib sm" data-a="in" title="放大（⌘／Ctrl＋滾輪）">＋</button>'
      + '<button class="ib sm" data-a="rotate" title="順時針旋轉 90°">⟳</button><span class="sp"></span>'
      + '<input class="pdf-find" placeholder="搜尋文字" title="Enter 下一個、Shift+Enter 上一個"><span class="pdf-count"></span>'
      + '<button class="ib sm" data-a="findPrev" title="上一個">↑</button><button class="ib sm" data-a="findNext" title="下一個">↓</button></div>'
      + '<div class="pdf-scroll" tabindex="-1"><div class="pdf-pages"></div></div>'
      + '<div class="img-msg" hidden><div class="t"></div><button class="secondary sm">用預設應用程式開啟</button></div>';
    this.scroll = $('.pdf-scroll', this.el);
    this.box = $('.pdf-pages', this.el);
    this.msg = $('.img-msg', this.el);
    this.pageInput = $('.pdf-page', this.el);
    this.zoomSel = $('.pdf-zoom', this.el);
    this.findInput = $('.pdf-find', this.el);
    $('button', this.msg).onclick = () => td.invoke('file.openExternal', this.tab.bookId, this.tab.rel);
    $('.pdf-bar', this.el).addEventListener('click', (e) => {
      const b = e.target.closest('[data-a]');
      if (!b) return;
      const a = b.dataset.a;
      if (a === 'prev') this.goto(this.cur - 1);
      else if (a === 'next') this.goto(this.cur + 1);
      else if (a === 'in' || a === 'out') this.setZoom(P.pdfZoomStep(this.scale, a === 'in' ? 1 : -1));
      else if (a === 'rotate') this.rotate();
      else if (a === 'findNext' || a === 'findPrev') this.find(a === 'findNext' ? 1 : -1).catch(fail);
    });
    this.pageInput.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      const n = parseInt(this.pageInput.value, 10);
      if (n) this.goto(n);
      this.scroll.focus({ preventScroll: true });
    });
    this.pageInput.addEventListener('blur', () => this.showPage());
    this.zoomSel.addEventListener('change', () => {
      const v = this.zoomSel.value;
      this.setZoom(v === 'width' || v === 'page' ? v : Number(v));
      this.scroll.focus({ preventScroll: true });
    });
    this.findInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); this.find(e.shiftKey ? -1 : 1).catch(fail); }
      else if (e.key === 'Escape') { e.preventDefault(); this.clearFind(); this.scroll.focus({ preventScroll: true }); }
    });
    this.findInput.addEventListener('input', () => { this.hit = null; $('.pdf-count', this.el).textContent = ''; this.markHits(); });
    this.scroll.addEventListener('wheel', (e) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      this.setZoom(P.pdfZoomStep(this.scale, e.deltaY < 0 ? 1 : -1));
    }, { passive: false });
    this.scroll.addEventListener('scroll', () => {
      if (this.raf) return;
      this.raf = requestAnimationFrame(() => { this.raf = 0; this.trackPage(); });
    });
    this.box.addEventListener('click', (e) => {
      const a = e.target.closest('a.pdf-link');
      if (!a) return;
      e.preventDefault();
      const href = a.getAttribute('href') || '';
      if (/^https?:/i.test(href)) td.shell.openExternal(href);
    });
    this.io = new IntersectionObserver((entries) => {
      for (const en of entries) if (en.isIntersecting) this.renderPage(this.pages[Number(en.target.dataset.i)]).catch((err) => console.warn('PDF 頁面繪製失敗', err));
    }, { root: this.scroll, rootMargin: '100% 0px' });
    new ResizeObserver(() => { if (this.doc && typeof this.mode === 'string') this.relayout(); }).observe(this.scroll);
    host.append(this.el);
  }

  /** 讀取並開啟 PDF；重新載入時保留頁碼、縮放與旋轉 */
  async load() {
    const t = this.tab;
    const seq = ++this.seq;
    let r;
    try { r = await td.invoke('asset.pdf', t.bookId, t.rel); } catch (err) { this.message(`無法開啟：${err.message}`); return; }
    if (seq !== this.seq) return;
    t.mtime = r.mtime;
    t.size = r.size;
    if (r.tooLarge) { this.message(`PDF 超過 ${Math.round(r.max / 1024 / 1024)} MB（${fmtSize(r.size)}），無法預覽`); return; }
    try { this.lib = await loadPdfLib(); } catch (err) { this.message(err.message); return; }
    const keepPage = this.doc ? this.cur : (t.pdfPage || 1);
    this.close();
    const lib = this.lib;
    const task = lib.getDocument({
      data: b64ToBytes(r.base64),
      cMapUrl: pdfAsset('cmaps/'),
      cMapPacked: true,
      standardFontDataUrl: pdfAsset('standard_fonts/'),
      wasmUrl: pdfAsset('wasm/'),
      iccUrl: pdfAsset('iccs/'),
      enableXfa: false,
    });
    this.task = task;
    task.onPassword = (update, reason) => {
      const wrong = reason === lib.PasswordResponses.INCORRECT_PASSWORD;
      ask(wrong ? '密碼不正確，請重新輸入' : `「${t.name}」有密碼保護，請輸入密碼`, '', { secret: true })
        .then((pw) => { if (pw === null) task.destroy(); else update(pw); });
    };
    let doc;
    try { doc = await task.promise; } catch (err) {
      if (seq !== this.seq) return;
      this.message(err && err.name === 'PasswordException' ? '這個 PDF 需要密碼才能開啟' : `無法顯示這個 PDF：${(err && err.message) || err}`);
      return;
    }
    if (seq !== this.seq) { doc.destroy(); return; }
    this.doc = doc;
    this.msg.hidden = true;
    this.scroll.hidden = false;
    await this.build();
    this.goto(Math.min(keepPage, doc.numPages), false);
    if (t.id === st.active) updateStatusBar();
  }

  /** 建立每一頁的佔位（尺寸先用第一頁估計，畫出來時再更正） */
  async build() {
    const first = await this.doc.getPage(1);
    const v = first.getViewport({ scale: 1, rotation: (first.rotate + this.rotation) % 360 });
    this.io.disconnect();
    this.box.replaceChildren();
    this.pages = [];
    for (let i = 0; i < this.doc.numPages; i++) {
      const div = document.createElement('div');
      div.className = 'pdf-pg';
      div.dataset.i = String(i);
      this.box.append(div);
      this.pages.push({ num: i + 1, div, w: v.width, h: v.height, known: i === 0, state: null, renderTask: null });
    }
    $('.pdf-total', this.el).textContent = `/ ${this.doc.numPages.toLocaleString()}`;
    this.relayout();
  }

  /** 依縮放模式計算倍率並更新所有頁面的尺寸；已畫好的頁面倍率不同時重畫 */
  relayout() {
    if (!this.pages.length) return;
    const keep = this.anchor();
    const p0 = this.pages[0];
    const next = P.pdfScale(this.mode, p0.w, p0.h, this.scroll.clientWidth - 40, this.scroll.clientHeight - 24);
    const changed = Math.abs(next - this.scale) > 1e-3;
    this.scale = next;
    for (const p of this.pages) {
      p.div.style.width = `${Math.round(p.w * this.scale)}px`;
      p.div.style.height = `${Math.round(p.h * this.scale)}px`;
      if (changed) this.release(p);
    }
    this.syncZoomUi();
    this.restore(keep);
    this.io.disconnect();
    for (const p of this.pages) this.io.observe(p.div);
  }

  /** 目前捲動位置：在哪一頁、頁內的比例 */
  anchor() {
    const p = this.pages[this.cur - 1];
    if (!p || !p.div.offsetHeight) return null;
    return { i: this.cur - 1, f: (this.scroll.scrollTop - p.div.offsetTop) / p.div.offsetHeight };
  }

  restore(a) {
    if (!a) return;
    const p = this.pages[a.i];
    if (p) this.scroll.scrollTop = p.div.offsetTop + a.f * p.div.offsetHeight;
  }

  setZoom(mode) {
    this.mode = mode;
    this.relayout();
  }

  syncZoomUi() {
    const sel = this.zoomSel;
    const custom = $('option[value="custom"]', sel);
    if (typeof this.mode === 'string') { sel.value = this.mode; custom.hidden = true; }
    else if (P.PDF_ZOOMS.includes(this.mode)) { sel.value = String(this.mode); custom.hidden = true; }
    else { custom.textContent = `${Math.round(this.scale * 100)}%`; custom.hidden = false; sel.value = 'custom'; }
    $('option[value="width"]', sel).textContent = this.mode === 'width' ? `符合寬度（${Math.round(this.scale * 100)}%）` : '符合寬度';
    $('option[value="page"]', sel).textContent = this.mode === 'page' ? `符合頁面（${Math.round(this.scale * 100)}%）` : '符合頁面';
  }

  rotate() {
    this.rotation = (this.rotation + 90) % 360;
    for (const p of this.pages) { [p.w, p.h] = [p.h, p.w]; this.release(p); }
    this.scale = 0; // 強制重畫
    this.relayout();
  }

  /** 畫出一頁（canvas＋文字層＋連結） */
  async renderPage(p) {
    if (!p || !this.doc || p.state) return;
    p.state = 'rendering';
    const doc = this.doc;
    const page = await doc.getPage(p.num);
    if (doc !== this.doc || p.state !== 'rendering') return;
    const vp = page.getViewport({ scale: this.scale, rotation: (page.rotate + this.rotation) % 360 });
    if (!p.known) {
      // 這一頁的實際尺寸和估計的不同（混合尺寸的 PDF）
      const keep = this.anchor();
      p.w = vp.width / this.scale;
      p.h = vp.height / this.scale;
      p.known = true;
      p.div.style.width = `${Math.round(vp.width)}px`;
      p.div.style.height = `${Math.round(vp.height)}px`;
      this.restore(keep);
    }
    let ratio = window.devicePixelRatio || 1;
    if (vp.width * vp.height * ratio * ratio > PDF_MAX_CANVAS) ratio = Math.sqrt(PDF_MAX_CANVAS / (vp.width * vp.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(vp.width * ratio);
    canvas.height = Math.floor(vp.height * ratio);
    canvas.style.width = `${Math.floor(vp.width)}px`;
    canvas.style.height = `${Math.floor(vp.height)}px`;
    p.renderTask = page.render({ canvasContext: canvas.getContext('2d'), viewport: vp, transform: ratio !== 1 ? [ratio, 0, 0, ratio, 0, 0] : null });
    try { await p.renderTask.promise; } catch (err) {
      if (err && err.name === 'RenderingCancelledException') return;
      p.state = null;
      throw err;
    }
    if (doc !== this.doc || p.state !== 'rendering') return;
    p.renderTask = null;
    const text = document.createElement('div');
    text.className = 'textLayer';
    p.div.style.setProperty('--total-scale-factor', String(vp.scale));
    p.div.style.setProperty('--scale-factor', String(vp.scale));
    p.div.style.setProperty('--user-unit', '1');
    p.div.replaceChildren(canvas, text);
    try {
      await new this.lib.TextLayer({ textContentSource: page.streamTextContent(), container: text, viewport: vp }).render();
    } catch { /* 沒有文字層只是不能選取 */ }
    try {
      const links = document.createElement('div');
      links.className = 'pdf-links';
      for (const a of await page.getAnnotations({ intent: 'display' })) {
        if (a.subtype !== 'Link' || !a.url || !/^https?:/i.test(a.url)) continue;
        const [x1, y1, x2, y2] = vp.convertToViewportRectangle(a.rect);
        const el = document.createElement('a');
        el.className = 'pdf-link';
        el.href = a.url;
        el.title = a.url;
        Object.assign(el.style, { left: `${Math.min(x1, x2)}px`, top: `${Math.min(y1, y2)}px`, width: `${Math.abs(x2 - x1)}px`, height: `${Math.abs(y2 - y1)}px` });
        links.append(el);
      }
      if (links.childElementCount) p.div.append(links);
    } catch { /* 讀不到連結不影響顯示 */ }
    p.state = 'done';
    this.markHits(p);
    this.evict();
  }

  release(p) {
    if (p.renderTask) { try { p.renderTask.cancel(); } catch { /* 忽略 */ } p.renderTask = null; }
    p.state = null;
    p.div.replaceChildren();
  }

  /** 離目前頁面太遠的頁面釋放掉，避免大型 PDF 佔用太多記憶體 */
  evict() {
    for (const p of this.pages) if (p.state && Math.abs(p.num - this.cur) > PDF_KEEP) this.release(p);
    for (const p of this.pages) if (!p.state && Math.abs(p.num - this.cur) <= 1) { this.io.unobserve(p.div); this.io.observe(p.div); }
  }

  trackPage() {
    const top = this.scroll.scrollTop + this.scroll.clientHeight * 0.3;
    let n = 1;
    for (const p of this.pages) { if (p.div.offsetTop <= top) n = p.num; else break; }
    if (n !== this.cur) {
      this.cur = n;
      this.showPage();
      if (this.tab.id === st.active) updateStatusBar();
    }
  }

  showPage() { if (document.activeElement !== this.pageInput) this.pageInput.value = this.doc ? String(this.cur) : ''; }

  goto(n, smooth = true) {
    if (!this.doc) return;
    const num = Math.max(1, Math.min(this.doc.numPages, n));
    const p = this.pages[num - 1];
    this.scroll.scrollTo({ top: p.div.offsetTop - 8, behavior: smooth ? 'smooth' : 'auto' });
    this.cur = num;
    this.showPage();
    if (this.tab.id === st.active) updateStatusBar();
  }

  /* ───── 搜尋 ───── */

  focusFind() { this.findInput.focus(); this.findInput.select(); }

  async pageTexts() {
    if (this.texts) return this.texts;
    const doc = this.doc;
    const out = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const tc = await page.getTextContent();
      out.push(tc.items.map((it) => (it.str || '') + (it.hasEOL ? '\n' : '')).join(''));
      if (doc !== this.doc) return [];
    }
    this.texts = out;
    return out;
  }

  async find(dir) {
    const q = this.findInput.value;
    if (!this.doc || !q) return;
    const cnt = $('.pdf-count', this.el);
    if (!this.texts) cnt.textContent = '搜尋中…';
    const texts = await this.pageTexts();
    const from = this.hit || { page: this.cur - 1, index: -1 };
    const r = P.findInPages(texts, q, from, dir);
    if (!r) { this.hit = null; cnt.textContent = '找不到'; this.markHits(); return; }
    this.hit = { page: r.page, index: r.index };
    const ql = q.toLowerCase();
    let nth = 0;
    for (let i = 0; i < r.page; i++) for (let j = texts[i].toLowerCase().indexOf(ql); j >= 0; j = texts[i].toLowerCase().indexOf(ql, j + 1)) nth++;
    for (let j = texts[r.page].toLowerCase().indexOf(ql); j >= 0 && j < r.index; j = texts[r.page].toLowerCase().indexOf(ql, j + 1)) nth++;
    cnt.textContent = `${nth + 1} / ${r.count}`;
    const p = this.pages[r.page];
    if (r.page + 1 !== this.cur || p.state !== 'done') this.goto(r.page + 1, false);
    if (p.state !== 'done') await this.renderPage(p).catch(() => {});
    this.markHits();
    const cur = $('.pdf-hit.cur', this.box);
    if (cur) cur.scrollIntoView({ block: 'center', inline: 'nearest' });
  }

  /** 文字層中包含搜尋字的區塊加上標示；目前這個（依頁內順序）加上 .cur */
  markHits(only) {
    const q = this.findInput.value.toLowerCase();
    for (const p of only ? [only] : this.pages) {
      if (p.state !== 'done') continue;
      const spans = $$('.textLayer span', p.div).filter((s) => !s.classList.contains('markedContent'));
      let k = 0;
      let curK = -1;
      if (q && this.hit && this.hit.page === p.num - 1 && this.texts) {
        const t = this.texts[p.num - 1].toLowerCase();
        curK = 0;
        for (let j = t.indexOf(q); j >= 0 && j < this.hit.index; j = t.indexOf(q, j + 1)) curK++;
      }
      for (const s of spans) {
        const hit = !!q && s.textContent.toLowerCase().includes(q);
        s.classList.toggle('pdf-hit', hit);
        s.classList.toggle('cur', hit && k === curK);
        if (hit) k++;
      }
    }
  }

  clearFind() {
    this.findInput.value = '';
    this.hit = null;
    $('.pdf-count', this.el).textContent = '';
    this.markHits();
  }

  message(text) {
    this.close();
    $('.t', this.msg).textContent = text;
    this.msg.hidden = false;
    this.scroll.hidden = true;
    if (this.tab.id === st.active) updateStatusBar();
  }

  /** 狀態列：頁碼與檔案大小 */
  info() {
    const size = this.tab.size ? fmtSize(this.tab.size) : '';
    if (!this.doc) return size;
    return `第 ${this.cur.toLocaleString()} / ${this.doc.numPages.toLocaleString()} 頁${size ? `，${size}` : ''}`;
  }

  close() {
    for (const p of this.pages) this.release(p);
    this.io.disconnect();
    this.pages = [];
    this.box.replaceChildren();
    this.texts = null;
    this.hit = null;
    if (this.doc) { this.doc.destroy(); this.doc = null; }
    if (this.task) { this.task.destroy(); this.task = null; }
  }

  destroy() {
    this.seq++;
    this.close();
    this.el.remove();
  }
}
