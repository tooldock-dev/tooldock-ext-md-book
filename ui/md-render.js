/**
 * Markdown 轉換（與 Markdown 編輯器、程式碼編輯器相同的規則）：
 * - markdown-it：CommonMark＋GFM 表格與刪除線；linkify 開啟、typographer 關閉
 * - html: false：文件裡的 HTML 一律當文字，不會執行
 * - 待辦清單、<!-- pagebreak -->、front matter 不顯示（換成空行，行號不變）
 * - 標題加上 id（MdCore.slugger，與摘要、GitHub 相同的錨點）
 * - 連結：本機連結加上 data-href（畫面攔截點擊、標示斷掉的連結）；外部連結加上 data-ext
 * - 本機圖片改成 data-local，進入可視範圍時才請後端讀成 data: URL
 * - 程式碼區塊不在轉換時上色，進入可視範圍時才上色（延遲載入語言）
 *
 * 分段（設計文件〈效能設計〉）：renderChunks 把最上層的區塊分成多段，每段帶 key（原文＋錨點），
 * 畫面只替換 key 改變的段落；每段的 data-line 相對於段落開頭，段落本身記錄開始行號。
 * 畫面以 <script> 載入（window.MdRender），測試用 require 載入。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./md-core'));
  else root.MdRender = factory(root.MdCore);
}(typeof self !== 'undefined' ? self : this, (MdCore) => {
  'use strict';

  const PAGEBREAK = /^<!--\s*pagebreak\s*-->\s*$/i;
  const TASK = /^\[([ xX])\][ \t]+/;
  const CHUNK_MIN = 40; // 每段至少的原始行數
  const CHUNK_MAX = 400; // 每段最多的原始行數
  const CHUNK_MOD = 8; // 區塊雜湊可以被整除時分段：平均每段約 CHUNK_MIN＋8 個區塊

  /** FNV-1a */
  function hash(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193); }
    return h >>> 0;
  }

  /** 第二個雜湊（djb2 變形），和 FNV 一起當作 key，碰撞的機率可以忽略 */
  function hash2(str) {
    let h = 5381;
    for (let i = str.length - 1; i >= 0; i--) h = (Math.imul(h, 33) ^ str.charCodeAt(i)) | 0;
    return h >>> 0;
  }

  /**
   * 大文件的第一屏：只取開頭約 limit 個字元，切在程式碼區塊以外的空行，
   * 先轉換這一段顯示，完整的轉換在閒置時進行。回傳 null 表示文件不大，不必先取一段。
   */
  function firstScreen(text, limit = 48 * 1024) {
    const s = String(text || '');
    if (s.length <= limit * 2) return null;
    let fence = null;
    let cut = -1;
    let pos = 0;
    while (pos < s.length) {
      let end = s.indexOf('\n', pos);
      if (end < 0) end = s.length;
      const line = s.slice(pos, end);
      const f = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      if (fence) { if (f && f[1][0] === fence[0] && f[1].length >= fence.length) fence = null; } else if (f) fence = f[1];
      else if (!line.trim() && pos >= limit) { cut = pos; break; }
      pos = end + 1;
    }
    return cut > 0 ? s.slice(0, cut) : null;
  }

  /** 本機路徑：相對路徑、/ 開頭；有協定（http:、data:…）或 // 開頭的不是 */
  function isLocalSrc(src) {
    if (!src) return false;
    // file:/// 也算本機：在書的資料夾內時由畫面換成書中的路徑
    return /^file:\/\//i.test(src) || !/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(src);
  }

  function pagebreakRule(state, startLine, endLine, silent) {
    if (state.sCount[startLine] - state.blkIndent >= 4) return false;
    const line = state.src.slice(state.bMarks[startLine] + state.tShift[startLine], state.eMarks[startLine]);
    if (!PAGEBREAK.test(line)) return false;
    if (silent) return true;
    const t = state.push('pagebreak', 'div', 0);
    t.map = [startLine, startLine + 1];
    state.line = startLine + 1;
    return true;
  }

  function taskRule(state) {
    const toks = state.tokens;
    for (let i = 2; i < toks.length; i++) {
      const inl = toks[i];
      if (inl.type !== 'inline' || toks[i - 1].type !== 'paragraph_open' || toks[i - 2].type !== 'list_item_open') continue;
      const m = TASK.exec(inl.content);
      const first = inl.children && inl.children[0];
      if (!m || !first || first.type !== 'text' || !TASK.test(first.content)) continue;
      first.content = first.content.replace(TASK, '');
      const box = new state.Token('task_checkbox', 'input', 0);
      box.meta = { checked: m[1] !== ' ' };
      inl.children.unshift(box);
      toks[i - 2].attrJoin('class', 'task-item');
    }
  }

  /** 標題的純文字（與 MdCore.plainInline 對原文的結果相同） */
  function inlineText(tok) {
    let s = '';
    for (const c of tok.children || []) {
      if (c.type === 'text' || c.type === 'code_inline') s += c.content;
      else if (c.type === 'softbreak' || c.type === 'hardbreak') s += ' ';
    }
    return s.replace(/<!--[\s\S]*?-->/g, '').trim();
  }

  /** 標題 id */
  function headingRule(state) {
    const slug = MdCore.slugger();
    const toks = state.tokens;
    for (let i = 0; i < toks.length; i++) {
      if (toks[i].type !== 'heading_open') continue;
      const id = slug(inlineText(toks[i + 1]));
      toks[i].attrSet('id', id);
    }
  }

  /**
   * 行內數學式 $...$（pandoc 規則，避免把金額、變數當成數學式）：
   * 開頭的 $ 後面不能是空白，結尾的 $ 前面不能是空白、後面不能是數字；\$ 是一般的錢字號
   */
  function mathInline(state, silent) {
    const src = state.src;
    const start = state.pos;
    if (src.charCodeAt(start) !== 0x24 || src.charCodeAt(start + 1) === 0x24) return false;
    const first = src.charCodeAt(start + 1);
    if (!first || first === 0x20 || first === 0x09 || first === 0x0a) return false;
    // 下一個沒有跳脫的 $ 一定要是結尾，否則不是數學式（「$5 或 $10」）
    let end = start + 1;
    for (;;) {
      end = src.indexOf('$', end);
      if (end < 0 || end >= state.posMax) return false;
      if (src.charCodeAt(end - 1) === 0x5c) { end++; continue; } // \$
      break;
    }
    const before = src.charCodeAt(end - 1);
    if (before === 0x20 || before === 0x09 || before === 0x0a) return false;
    if (/[A-Za-z0-9]/.test(src[end + 1] || '')) return false; // $HOME、$10
    const body = src.slice(start + 1, end);
    // 中文只能出現在 \text{} 裡（避免「$10，$」這種金額被當成數學式）
    if (/[\u3000-\u303f\u3400-\u9fff\uff00-\uffef]/.test(body.replace(/\\(?:text|mbox|mathrm|textrm)\{[^}]*\}/g, ''))) return false;
    if (!silent) {
      const t = state.push('math_inline', 'span', 0);
      t.content = body;
      t.markup = '$';
    }
    state.pos = end + 1;
    return true;
  }

  /** 區塊數學式：$$ 開頭的行到 $$ 結尾的行（也可以在同一行） */
  function mathBlock(state, startLine, endLine, silent) {
    let pos = state.bMarks[startLine] + state.tShift[startLine];
    let max = state.eMarks[startLine];
    if (state.sCount[startLine] - state.blkIndent >= 4) return false;
    if (pos + 2 > max || state.src.slice(pos, pos + 2) !== '$$') return false;
    if (silent) return true;
    pos += 2;
    let firstLine = state.src.slice(pos, max);
    let lastLine = '';
    let next = startLine;
    let found = false;
    if (firstLine.trim().endsWith('$$')) {
      firstLine = firstLine.trim().slice(0, -2);
      found = true;
    }
    while (!found) {
      next++;
      if (next >= endLine) break;
      pos = state.bMarks[next] + state.tShift[next];
      max = state.eMarks[next];
      if (pos < max && state.sCount[next] < state.blkIndent) break;
      const line = state.src.slice(pos, max).trim();
      if (line.endsWith('$$')) { lastLine = line.slice(0, -2); found = true; }
    }
    if (!found) return false;
    state.line = next + 1;
    const t = state.push('math_block', 'div', 0);
    t.block = true;
    t.content = [firstLine, next > startLine + 1 ? state.getLines(startLine + 1, next, state.tShift[startLine], true) : '', lastLine]
      .filter((x, i) => x.trim() || i === 1).join('\n').trim();
    t.map = [startLine, state.line];
    t.markup = '$$';
    return true;
  }

  const fenceLang = (t) => String(t.info || '').trim().split(/\s+/)[0].toLowerCase();

  /** front matter 換成等量的空行（行號不變、不顯示） */
  function hideFrontMatter(text) {
    const fm = MdCore.frontMatter(text);
    if (!fm.lines) return text;
    let i = 0;
    let n = 0;
    while (n < fm.lines && i >= 0) { i = text.indexOf('\n', i) + 1; n++; if (i === 0) { i = text.length; break; } }
    return '\n'.repeat(fm.lines) + text.slice(i);
  }

  function create(MarkdownIt) {
    const md = new MarkdownIt({ html: false, linkify: true, typographer: false });
    // 允許 file:///（書中的檔案由畫面換成書中的路徑）；其餘照 markdown-it 預設，擋 javascript:、vbscript:、data:（圖片除外）
    const validate = md.validateLink.bind(md);
    md.validateLink = (url) => /^file:\/\//i.test(String(url).trim()) || validate(url);
    // 沒有 http:// 的網址只認常見的網域結尾：預設會把所有兩個字母的國碼當網域，
    // rules.md（摩爾多瓦）、a.pl、b.sh 這類檔名會被當成網址
    md.linkify.tlds('biz|com|edu|gov|net|org|pro|info|name|shop|io|dev|app|ai|co|tw|cn|jp|hk|uk|us|de|fr'.split('|'), false);
    md.block.ruler.before('paragraph', 'pagebreak', pagebreakRule, { alt: ['paragraph', 'reference', 'blockquote', 'list'] });
    md.core.ruler.push('task_list', taskRule);
    // 數學式（KaTeX）與 Mermaid：轉換時只放原文，畫面捲到時才延遲載入函式庫繪製（ui/app.js）
    md.inline.ruler.after('escape', 'math_inline', mathInline);
    md.block.ruler.before('fence', 'math_block', mathBlock, { alt: ['paragraph', 'reference', 'blockquote', 'list'] });
    md.core.ruler.push('heading_ids', headingRule);

    const esc = md.utils.escapeHtml;
    md.renderer.rules.pagebreak = (toks, idx, opts, env, slf) => `<div class="page-break"${slf.renderAttrs(toks[idx])}></div>\n`;
    md.renderer.rules.task_checkbox = (toks, idx) => `<input type="checkbox" disabled${toks[idx].meta.checked ? ' checked' : ''}> `;

    md.renderer.rules.math_inline = (toks, idx) => `<span class="math" data-tex="${esc(toks[idx].content)}">$${esc(toks[idx].content)}$</span>`;
    md.renderer.rules.math_block = (toks, idx, opts, env, slf) => `<div class="math-block"${slf.renderAttrs(toks[idx])} data-tex="${esc(toks[idx].content)}">$$${esc(toks[idx].content)}$$</div>\n`;
    md.renderer.rules.fence = (toks, idx, opts, env, slf) => {
      const t = toks[idx];
      const lang = fenceLang(t);
      if (lang === 'math' || lang === 'latex' || lang === 'katex') {
        return `<div class="math-block"${slf.renderAttrs(t)} data-tex="${esc(t.content)}"><pre><code>${esc(t.content)}</code></pre></div>\n`;
      }
      const cls = lang ? ` class="language-${esc(lang)}"` : '';
      return `<pre${slf.renderAttrs(t)}><code${cls} data-lang="${esc(lang)}">${esc(t.content)}</code></pre>\n`;
    };
    md.renderer.rules.code_block = (toks, idx, opts, env, slf) => `<pre${slf.renderAttrs(toks[idx])}><code>${esc(toks[idx].content)}</code></pre>\n`;

    const linkOpen = md.renderer.rules.link_open || ((toks, idx, opts, env, slf) => slf.renderToken(toks, idx, opts));
    md.renderer.rules.link_open = (toks, idx, opts, env, slf) => {
      const t = toks[idx];
      const href = t.attrGet('href') || '';
      if (/^(https?:|mailto:|tel:|\/\/)/i.test(href)) t.attrSet('data-ext', '1');
      else if (href.startsWith('#')) t.attrSet('data-anchor', '1');
      else if (isLocalSrc(href)) t.attrSet('data-href', href);
      return linkOpen(toks, idx, opts, env, slf);
    };

    const image = md.renderer.rules.image;
    md.renderer.rules.image = (toks, idx, opts, env, slf) => {
      const t = toks[idx];
      const src = t.attrGet('src');
      if (isLocalSrc(src)) {
        t.attrs = t.attrs.filter((a) => a[0] !== 'src');
        t.attrs.unshift(['data-local', src]);
        t.attrSet('loading', 'lazy');
      } else if (/^https?:/i.test(src || '')) {
        t.attrs = t.attrs.filter((a) => a[0] !== 'src');
        t.attrs.unshift(['data-remote', src]);
      }
      return image(toks, idx, opts, env, slf);
    };

    /**
     * 分段轉換：回傳 [{ key, html, line }]，line 是段落第一行（1 起算）。
     * 只在最上層區塊之間切段，引用定義（[x]: url）跨段也有效（共用 env）。
     */
    /**
     * known：畫面上已經有的段落 key；這些段落不必產生 HTML（html 為 null）
     */
    function renderChunks(text, known) {
      const src = hideFrontMatter(String(text || ''));
      const env = {};
      const toks = md.parse(src, env);
      // 每行的開始位置：取區塊原文時直接 slice，不必 split＋join
      const off = [0];
      for (let i = src.indexOf('\n'); i >= 0; i = src.indexOf('\n', i + 1)) off.push(i + 1);
      off.push(src.length + 1);
      const nLines = off.length - 1;
      const sliceLines = (a, b) => src.slice(off[Math.min(a, nLines)], Math.max(off[Math.min(a, nLines)], off[Math.min(b, nLines)] - 1));
      const chunks = [];
      let start = 0; // token index
      let startLine = 0;
      let lastEnd = 0;
      const flush = (endTok, endLine) => {
        if (endTok <= start) return;
        const part = toks.slice(start, endTok);
        const ids = [];
        for (const t of part) {
          if (t.map && t.level === 0 && t.nesting !== -1 && t.type !== 'inline') t.attrSet('data-line', String(t.map[0] - startLine + 1));
          if (t.type === 'heading_open') ids.push(t.attrGet('id'));
        }
        const srcText = sliceLines(startLine, endLine);
        // key：原文的兩個雜湊＋長度＋錨點（不存整段原文，比較快也省記憶體）
        const key = `${hash(srcText)}.${hash2(srcText)}.${srcText.length}\u0000${ids.join('\u0001')}`;
        const html = known && known.has(key) ? null : md.renderer.render(part, md.options, env);
        chunks.push({ key, html, line: startLine + 1 });
        start = endTok;
        startLine = endLine;
      };
      // 依內容決定分段的位置（區塊原文的雜湊），在前面插入或刪除行時，後面的分段位置不變，
      // 只有改到的那一段需要重繪
      let blockStart = 0;
      for (let i = 0; i < toks.length; i++) {
        const t = toks[i];
        if (t.level !== 0) continue;
        if (t.map && t.nesting !== -1) { blockStart = t.map[0]; lastEnd = t.map[1]; }
        if (t.nesting === 1) continue;
        const size = lastEnd - startLine;
        if (size >= CHUNK_MAX || (size >= CHUNK_MIN && hash(sliceLines(blockStart, lastEnd)) % CHUNK_MOD === 0)) flush(i + 1, lastEnd);
      }
      flush(toks.length, Math.max(lastEnd, nLines));
      if (!chunks.length) chunks.push({ key: '', html: '', line: 1 });
      return chunks;
    }

    return {
      md,
      render: (text) => md.render(hideFrontMatter(String(text || ''))),
      renderChunks,
    };
  }

  return { create, isLocalSrc, hideFrontMatter, firstScreen };
}));
