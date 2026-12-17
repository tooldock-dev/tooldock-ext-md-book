/**
 * MD Book 共用核心（純函式，前後端共用）：
 * - 標題錨點（與 GitHub 相同的規則，中文保留原字，重複時加 -1、-2）
 * - front matter、標題、簡介、字數擷取（逐行掃描，不跑完整的 Markdown 解析，見設計文件〈摘要〉）
 * - 連結解析：相對路徑、錨點、外部連結、跳出書以外
 * - 自然排序、檔案種類、模糊比對
 * 畫面以 <script> 載入（window.MdCore），後端與測試用 require 載入。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.MdCore = factory();
}(typeof self !== 'undefined' ? self : this, () => {
  'use strict';

  /* ───────────── 檔案種類 ───────────── */

  const MD_EXTS = ['md', 'markdown', 'mdown', 'mkd'];
  const IMAGE_EXTS = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'svg', 'avif'];
  // 純文字檔：在工具內以唯讀文字顯示（測試 log、JUnit XML、設定檔等常被文件引用）
  const TEXT_EXTS = ['txt', 'log', 'out', 'xml', 'json', 'jsonl', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'properties', 'env',
    'csv', 'tsv', 'sql', 'sh', 'bash', 'zsh', 'bat', 'ps1', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'java', 'kt', 'py', 'rb', 'go', 'rs',
    'c', 'h', 'cpp', 'hpp', 'cs', 'php', 'swift', 'css', 'scss', 'less', 'vue', 'svelte', 'gradle', 'diff', 'patch', 'feature', 'rst', 'adoc'];

  const extOf = (name) => {
    const m = /\.([^./\\]+)$/.exec(String(name || ''));
    return m ? m[1].toLowerCase() : '';
  };

  /** 'md' | 'image' | 'pdf' | 'text' | 'other' */
  function fileKind(name) {
    const e = extOf(name);
    if (MD_EXTS.includes(e)) return 'md';
    if (IMAGE_EXTS.includes(e)) return 'image';
    if (e === 'pdf') return 'pdf';
    if (TEXT_EXTS.includes(e) || /^(dockerfile|makefile|license|changelog)$/i.test(String(name || '').split('/').pop())) return 'text';
    return 'other';
  }

  const isIndexName = (name) => /^(readme|index)\.(md|markdown)$/i.test(String(name || ''));

  /* ───────────── 排序 ───────────── */

  const collator = new Intl.Collator('zh-Hant', { numeric: true, sensitivity: 'base' });
  /** 自然排序：2-xxx 在 10-xxx 前面，不分大小寫 */
  const naturalCompare = (a, b) => collator.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);

  /* ───────────── 標題錨點 ───────────── */

  /** 單一標題文字 → 錨點（不處理重複）；規則同 github-slugger */
  function slugBase(text) {
    return String(text || '').trim().toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '')
      .replace(/ /g, '-');
  }

  /** 產生一份文件的錨點：同一份文件中重複的標題依序加 -1、-2 */
  function slugger() {
    const seen = new Map();
    return (text) => {
      const base = slugBase(text);
      let slug = base;
      let n = seen.get(base) || 0;
      if (seen.has(base)) {
        do { slug = `${base}-${n}`; n++; } while (seen.has(slug));
        seen.set(base, n);
      } else seen.set(base, 1);
      if (slug !== base) seen.set(slug, 1);
      return slug;
    };
  }

  /** 行內 Markdown → 純文字（標題、簡介用；結果要和預覽中標題的文字相同，錨點才會一致） */
  function plainInline(s) {
    return String(s || '')
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .replace(/!\[[^\]]*\]\[[^\]]*\]/g, '')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]*)\]\[[^\]]*\]/g, '$1')
      .replace(/<(https?:[^>\s]+|[^>\s@]+@[^>\s]+)>/g, '$1')
      .replace(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g, (m, ticks, code) => code.replace(/^ (.*) $/, '$1'))
      .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, '$2')
      .replace(/(^|[^\w*])\*(?=\S)([^*]*?\S)\*/g, '$1$2')
      .replace(/(^|\W)_(?=\S)([^_]*?\S)_(?=\W|$)/g, '$1$2')
      .replace(/~~(?=\S)([\s\S]*?\S)~~/g, '$1')
      .replace(/\\([!-/:-@[-`{-~])/g, '$1')
      .replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (m, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", nbsp: ' ' }[e]));
  }

  /* ───────────── front matter ───────────── */

  /**
   * 開頭的 YAML front matter（--- … --- 或 ...）。回傳 { data, lines }：data 只解析簡單的 key: value 與清單，
   * lines 是 front matter 佔的行數（0 表示沒有）。
   */
  function frontMatter(text) {
    const s = String(text || '');
    if (!/^---[ \t]*\r?\n/.test(s)) return { data: {}, lines: 0 };
    const lines = s.split('\n');
    let end = -1;
    for (let i = 1; i < lines.length && i < 400; i++) {
      if (/^(---|\.\.\.)[ \t]*\r?$/.test(lines[i])) { end = i; break; }
    }
    if (end < 0) return { data: {}, lines: 0 };
    const data = {};
    let listKey = null;
    for (let i = 1; i < end; i++) {
      const line = lines[i].replace(/\r$/, '');
      const item = /^\s+-\s+(.*)$/.exec(line) || /^-\s+(.*)$/.exec(line);
      if (item && listKey) { data[listKey].push(unquote(item[1])); continue; }
      const m = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line);
      if (!m) { listKey = null; continue; }
      const key = m[1].toLowerCase();
      const v = m[2].trim();
      if (!v) { data[key] = []; listKey = key; continue; }
      listKey = null;
      if (/^\[.*\]$/.test(v)) data[key] = v.slice(1, -1).split(',').map((x) => unquote(x.trim())).filter(Boolean);
      else data[key] = unquote(v);
    }
    return { data, lines: end + 1 };
  }

  function unquote(v) {
    const s = String(v).trim();
    if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) return s.slice(1, -1);
    return s;
  }

  /* ───────────── 文件資訊 ───────────── */

  const FENCE = /^ {0,3}(`{3,}|~{3,})/;
  const ATX = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
  const SETEXT1 = /^ {0,3}=+[ \t]*$/;
  const SETEXT2 = /^ {0,3}-+[ \t]*$/;
  const NOT_PARA = /^ {0,3}(?:[-*+] |\d+[.)] |>|\||<|!\[|```|~~~|#|[-*_](?:[ \t]*[-*_]){2,}[ \t]*$)/;
  const DESC_MAX = 120;

  const CJK_END = /[\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]$/;
  const CJK_START = /^[\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/;
  /** 段落的多行接成一行：中文字之間不加空白 */
  const joinLines = (arr) => arr.reduce((acc, l) => (!acc ? l : acc + (CJK_END.test(acc) && CJK_START.test(l) ? '' : ' ') + l), '');

  /** 中日韓文字：每個字算一個字；其他以連續英數字算一個字 */
  function wordCount(text) {
    const s = String(text || '');
    const cjk = (s.match(/[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g) || []).length;
    const words = (s.match(/[A-Za-z0-9_]+/g) || []).length;
    return cjk + words;
  }

  /**
   * 擷取一份 Markdown 的資訊：{ title, desc, headings: [{ level, text, slug, line }], words, tags }
   * line 從 1 起算；略過程式碼區塊與 front matter。
   */
  /** light：只要標題（建立索引用），不算字數、不擷取簡介 */
  function extractMeta(text, { maxLevel = 6, light = false } = {}) {
    const src = String(text || '').replace(/^\uFEFF/, '');
    const fm = frontMatter(src);
    const lines = src.split('\n');
    const slug = slugger();
    const headings = [];
    let fence = null;
    let firstH1 = null;
    let desc = '';
    let para = [];
    let paraLine = 0;
    const flushPara = () => {
      if (!light && !desc && para.length) {
        const t = plainInline(joinLines(para)).replace(/\s+/g, ' ').trim();
        if (t) desc = t.length > DESC_MAX ? `${t.slice(0, DESC_MAX)}…` : t;
      }
      para = [];
    };
    const addHeading = (level, raw, line) => {
      const t = plainInline(raw).trim();
      const s = slug(t);
      if (level <= maxLevel) headings.push({ level, text: t, slug: s, line });
      if (level === 1 && firstH1 === null) firstH1 = t;
    };
    const hasCR = src.includes('\r');
    for (let i = fm.lines; i < lines.length; i++) {
      const line = hasCR ? lines[i].replace(/\r$/, '') : lines[i];
      // 第一個非空白字元（最多 3 個空白）：只有 # ` ~ = - 開頭的行才需要比對標題、程式碼區塊（大檔案時省下大部分的規則運算式）
      let k = 0;
      while (k < 3 && line.charCodeAt(k) === 32) k++;
      const c0 = line[k];
      const maybe = c0 === '#' || c0 === '`' || c0 === '~' || c0 === '=' || c0 === '-';
      if (fence) {
        if (c0 !== '`' && c0 !== '~') continue;
        const m = FENCE.exec(line);
        if (m && m[1][0] === fence[0] && m[1].length >= fence.length && !line.slice(m[0].length).trim()) fence = null;
        continue;
      }
      if (maybe) {
        // Setext 標題：段落後面緊接一行 === 或 ---
        if (para.length && (SETEXT1.test(line) || SETEXT2.test(line))) {
          addHeading(SETEXT1.test(line) ? 1 : 2, para.join(' '), paraLine);
          para = [];
          continue;
        }
        const f = FENCE.exec(line);
        if (f) { flushPara(); fence = f[1]; continue; }
        const h = ATX.exec(line);
        if (h) { flushPara(); addHeading(h[1].length, h[2] || '', i + 1); continue; }
      }
      if (!line.trim()) { flushPara(); continue; }
      if (!para.length) {
        if (NOT_PARA.test(line) || /^( {4}|\t)/.test(line)) continue;
        paraLine = i + 1;
      }
      para.push(line.trim());
    }
    flushPara();
    const d = fm.data;
    const title = (typeof d.title === 'string' && d.title) || firstH1 || null;
    const fmDesc = (typeof d.description === 'string' && d.description) || (typeof d.summary === 'string' && d.summary) || '';
    const tags = Array.isArray(d.tags) ? d.tags.map(String) : (typeof d.tags === 'string' && d.tags ? d.tags.split(/[,\s]+/).filter(Boolean) : []);
    return { title, desc: fmDesc || desc, headings, words: light ? 0 : wordCount(src), tags, frontMatterLines: fm.lines };
  }

  /** 沒有標題時用檔名：去掉副檔名與數字前綴（01-、1_、01.） */
  function titleFromName(name) {
    const base = String(name || '').replace(/\.[^.]+$/, '');
    const t = base.replace(/^\d+[-_. ]+(?=\S)/, '').replace(/[-_]+/g, ' ').trim();
    return t || base;
  }

  /* ───────────── 路徑與連結 ───────────── */

  /** 正規化相對路徑（posix）；跳出根目錄時回傳 null */
  function normRel(p) {
    const out = [];
    for (const seg of String(p || '').replace(/\\/g, '/').split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') { if (!out.length) return null; out.pop(); } else out.push(seg);
    }
    return out.join('/');
  }

  const dirOf = (rel) => (rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '');
  const baseName = (rel) => rel.slice(rel.lastIndexOf('/') + 1);

  function safeDecode(s) {
    try { return decodeURIComponent(s); } catch { return s; }
  }

  /**
   * 解析文件中的連結。fromRel：連結所在的文件（相對於書的根目錄，'' 表示根目錄的虛擬文件）。
   * 回傳 { type: 'external' | 'anchor' | 'local' | 'outside' | 'invalid', path, hash, url }
   * - local：path 是相對於書根目錄的路徑（已解碼），hash 是錨點（已解碼、不含 #）
   * - 以 / 開頭的路徑視為從書的根目錄算起（mdBook、GitHub 相同）
   */
  function resolveLink(fromRel, href, bookRoot) {
    let h = String(href || '').trim();
    if (!h) return { type: 'invalid' };
    // file:///絕對路徑：在書的資料夾內時當成書中的路徑（AI 工具產生的文件常用這種連結）
    if (/^file:\/\//i.test(h)) {
      const abs = fileUrlPath(h);
      const rootN = String(bookRoot || '').replace(/\\/g, '/').replace(/\/+$/, '');
      if (!abs || !rootN) return { type: 'outside', path: abs || h };
      const absN = abs.replace(/\\/g, '/');
      const win = /^[a-z]:\//i.test(rootN);
      const inBook = win ? absN.toLowerCase().startsWith(`${rootN.toLowerCase()}/`) : absN.startsWith(`${rootN}/`);
      if (!inBook) return { type: 'outside', path: abs };
      h = `/${absN.slice(rootN.length + 1)}`.replace(/[%?]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`) + fileUrlHash(h);
    }
    if (h[0] === '#') return { type: 'anchor', hash: safeDecode(h.slice(1)) };
    if (/^(https?:|mailto:|tel:)/i.test(h)) return { type: 'external', url: h };
    if (/^[a-z][a-z0-9+.-]*:/i.test(h) && !/^[a-z]:[\\/]/i.test(h)) return { type: 'invalid', url: h };
    if (h.startsWith('//')) return { type: 'external', url: `https:${h}` };
    const hashAt = h.indexOf('#');
    let p = hashAt >= 0 ? h.slice(0, hashAt) : h;
    const hash = hashAt >= 0 ? safeDecode(h.slice(hashAt + 1)) : '';
    const q = p.indexOf('?');
    if (q >= 0) p = p.slice(0, q);
    p = safeDecode(p);
    if (/^[a-z]:[\\/]/i.test(p)) return { type: 'outside', path: p };
    const joined = p.startsWith('/') ? p : `${dirOf(fromRel || '')}/${p}`;
    const rel = normRel(joined);
    if (rel === null) return { type: 'outside', path: p };
    return { type: 'local', path: rel, hash, dir: /\/$/.test(p) };
  }

  /** file:///Users/a/b.md#x → /Users/a/b.md；file:///C:/a.md → C:/a.md */
  function fileUrlPath(url) {
    const m = /^file:\/\/([^/]*)(\/[^#?]*)/i.exec(url);
    if (!m || (m[1] && m[1] !== 'localhost')) return '';
    let p = safeDecode(m[2]);
    if (/^\/[a-z]:\//i.test(p)) p = p.slice(1);
    return p;
  }
  const fileUrlHash = (url) => { const i = url.indexOf('#'); return i >= 0 ? url.slice(i) : ''; };

  /* ───────────── 純文字中的路徑（自動連結） ───────────── */

  // 能開啟的檔案種類；路徑字元可以有中文，不含空白與標點
  const LINKABLE_EXT = [...MD_EXTS, ...IMAGE_EXTS, 'pdf', ...TEXT_EXTS].sort((a, b) => b.length - a.length).join('|');
  const PATH_RE = new RegExp(
    `(?<![\\w./\\\\:~%@-])((?:\\.{1,2}/)*(?:[\\w\\u00C0-\\u024F\\u3400-\\u9FFF\\uF900-\\uFAFF@+-][\\w\\u00C0-\\u024F\\u3400-\\u9FFF\\uF900-\\uFAFF.@+-]*/)*[\\w\\u00C0-\\u024F\\u3400-\\u9FFF\\uF900-\\uFAFF@+-][\\w\\u00C0-\\u024F\\u3400-\\u9FFF\\uF900-\\uFAFF.@+-]*?\\.(?:${LINKABLE_EXT}))(#[\\w\\u3400-\\u9FFF-]+)?(?![\\w/\\\\-]|\\.\\w)`,
    'giu');
  const QUICK_RE = new RegExp(`\\.(?:${LINKABLE_EXT})(?![\\w])`, 'i');
  const CJK = /[\u3400-\u9FFF\uF900-\uFAFF]/;

  /** 文字中看起來像檔案路徑的片段：[{ start, end, path, hash }] */
  function findPathRefs(text) {
    const t = String(text || '');
    if (!QUICK_RE.test(t)) return [];
    const out = [];
    PATH_RE.lastIndex = 0;
    let m;
    while ((m = PATH_RE.exec(t))) out.push({ start: m.index, end: m.index + m[0].length, path: m[1], hash: m[2] ? m[2].slice(1) : '' });
    return out;
  }

  /** 檔名（小寫）→ 書中所有同名檔案；自動連結時用來找「只寫了後半段」的路徑 */
  function buildNameIndex(files) {
    const idx = new Map();
    for (const rel of files) {
      const k = baseName(rel).toLowerCase();
      if (!idx.has(k)) idx.set(k, []);
      idx.get(k).push(rel);
    }
    return idx;
  }

  const commonDirs = (a, b) => {
    const x = dirOf(a).split('/');
    const y = dirOf(b).split('/');
    let n = 0;
    while (n < x.length && n < y.length && x[n] && x[n] === y[n]) n++;
    return n;
  };

  /**
   * 純文字路徑 → 書中真的存在的檔案（找不到或無法判斷時回傳 null，不產生斷掉的連結）：
   * 1. 相對於目前文件的資料夾（./ ../ 也可以）
   * 2. 書中路徑以它結尾的檔案（例如 design/design.md 對到 modules/x/design/design.md）；
   *    有好幾個時取和目前文件共同資料夾最多的那一個，仍然一樣多就不連結
   * 3. 前面黏著中文（「見design.md」）時去掉前面的中文再試一次
   */
  function resolvePathRef(fromRel, ref, fileSet, nameIndex) {
    const tryOne = (p) => {
      const direct = normRel(p.startsWith('/') ? p : `${dirOf(fromRel || '')}/${p}`);
      if (direct !== null && fileSet.has(direct)) return direct;
      if (/(^|\/)\.\.?\//.test(p)) return null;
      const tail = p.replace(/^\/+/, '');
      const lower = tail.toLowerCase();
      const cands = (nameIndex.get(baseName(tail).toLowerCase()) || []).filter((rel) => {
        const r = rel.toLowerCase();
        return r === lower || r.endsWith(`/${lower}`);
      });
      if (!cands.length) return null;
      if (cands.length === 1) return cands[0];
      let best = null;
      let bestScore = -1;
      let tie = false;
      for (const c of cands) {
        const sc = commonDirs(fromRel || '', c) * 1000 - c.split('/').length;
        if (sc > bestScore) { best = c; bestScore = sc; tie = false; } else if (sc === bestScore) tie = true;
      }
      return tie ? null : best;
    };
    const p = String(ref || '');
    const hit = tryOne(p);
    if (hit) return { rel: hit, trim: 0 };
    // 前面黏著的中文：只在第一段
    const first = p.split('/')[0];
    for (let i = 1; i < first.length; i++) {
      if (CJK.test(first[i - 1]) && !CJK.test(first[i])) {
        const r = tryOne(p.slice(i));
        if (r) return { rel: r, trim: i };
      }
    }
    return null;
  }

  /** 摘要中的連結路徑：保留中文，只編碼會打斷 Markdown 連結或 URL 的字元 */
  function linkPath(rel) {
    return String(rel).split('/').map((seg) => seg.replace(/[%\s()<>#?[\]]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`)).join('/');
  }

  /** 連結文字的跳脫 */
  const escLinkText = (s) => String(s).replace(/([\\[\]`*_<>])/g, '\\$1');
  /** 一般文字（簡介）的跳脫 */
  const escText = (s) => String(s).replace(/([\\`*_[\]<>|])/g, '\\$1');

  /* ───────────── 模糊比對（快速開啟） ───────────── */

  /**
   * query 的字元依序出現在 text 中時回傳分數（越高越好），否則 -1。
   * 連續、在字首（/、-、_、空白之後）、在檔名部分的字元加分；越短的路徑越前面。
   */
  function fuzzyScore(text, query) {
    const t = String(text).toLowerCase();
    const q = String(query).toLowerCase().replace(/\s+/g, '');
    if (!q) return 0;
    const nameAt = t.lastIndexOf('/') + 1;
    let score = 0;
    let ti = 0;
    let prev = -2;
    for (let qi = 0; qi < q.length; qi++) {
      const c = q[qi];
      const at = t.indexOf(c, ti);
      if (at < 0) return -1;
      let s = 1;
      if (at === prev + 1) s += 4;
      if (at === 0 || '/-_ .'.includes(t[at - 1])) s += 3;
      if (at >= nameAt) s += 2;
      score += s;
      prev = at;
      ti = at + 1;
    }
    const sub = t.indexOf(q);
    if (sub >= 0) score += 10 + (sub >= nameAt ? 10 : 0);
    return score - t.length * 0.01;
  }

  return {
    MD_EXTS, IMAGE_EXTS, TEXT_EXTS, extOf, fileKind, isIndexName, naturalCompare,
    slugBase, slugger, plainInline, frontMatter, wordCount, extractMeta, titleFromName,
    normRel, dirOf, baseName, resolveLink, linkPath, fileUrlPath, findPathRefs, buildNameIndex, resolvePathRef, escLinkText, escText, fuzzyScore,
  };
}));
