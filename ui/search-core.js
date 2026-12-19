/**
 * MD Book 搜尋核心（純函式，前後端共用；設計文件〈索引〉）：
 * - 斷詞：英數字以字詞（NFKC、轉小寫）；中日韓文字以二字詞（bigram）＋單字，不需要詞典
 * - 查詢語法：詞（AND）、"片語"、-排除、path:資料夾、tag:標籤、/規則運算式/
 * - 區段：依標題把文件切成區段（搜尋結果指到「哪一篇、哪一節、哪一行」）
 * - 連結擷取：[文字](連結)、![圖](連結)、參照式連結定義（反向連結、斷掉的連結報告）
 * - 尋找與取代的比對：大小寫、整個字、規則運算式（$1、$<名稱> 參照群組）
 * 畫面以 <script> 載入（window.SearchCore，需要先載入 MdCore），後端與測試用 require 載入。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./md-core'));
  else root.SearchCore = factory(root.MdCore);
}(typeof self !== 'undefined' ? self : this, (C) => {
  'use strict';

  /* ───────────── 斷詞 ───────────── */

  const CJK = '\\u3040-\\u30ff\\u3400-\\u9fff\\uf900-\\ufaff\\uac00-\\ud7af';
  const TOKEN_RE = new RegExp(`[a-z0-9_]+|[${CJK}]+`, 'g');
  const IS_CJK = new RegExp(`^[${CJK}]`);
  const MAX_WORD = 40;

  const norm = (s) => String(s || '').normalize('NFKC').toLowerCase();

  /**
   * 文字 → 詞項。英數字整個字；中日韓文字每個字一個詞項，相鄰兩個字再一個詞項。
   * add(term) 每個出現都呼叫一次（計算詞頻用）。
   */
  function eachToken(text, add) {
    eachTokenNorm(norm(text), add);
  }

  /** 同 eachToken，但 s 已經 norm 過（建立索引時整個檔案先 norm 一次） */
  function eachTokenNorm(s, add) {
    TOKEN_RE.lastIndex = 0;
    let m;
    while ((m = TOKEN_RE.exec(s))) {
      const w = m[0];
      if (IS_CJK.test(w)) {
        for (let i = 0; i < w.length; i++) {
          add(w[i]);
          if (i + 1 < w.length) add(w[i] + w[i + 1]);
        }
      } else if (w.length <= MAX_WORD) add(w);
    }
  }

  function tokenize(text) {
    const out = [];
    eachToken(text, (t) => out.push(t));
    return out;
  }

  /**
   * 查詢詞 → 用來找候選區段的詞項（全部都要出現）。
   * 中文兩個字以上只用二字詞（「安裝步驟」→ 安裝、裝步、步驟），一個字用單字；
   * 英數字標成 prefix，可以找到以它開頭的字（conf → config）。
   * @returns {{ t: string, prefix: boolean }[]}
   */
  function queryTokens(text) {
    const s = norm(text);
    const out = [];
    const seen = new Set();
    const push = (t, prefix) => { const k = `${t}${prefix ? '*' : ''}`; if (!seen.has(k)) { seen.add(k); out.push({ t, prefix }); } };
    TOKEN_RE.lastIndex = 0;
    let m;
    while ((m = TOKEN_RE.exec(s))) {
      const w = m[0];
      if (IS_CJK.test(w)) {
        if (w.length === 1) push(w, false);
        else for (let i = 0; i + 1 < w.length; i++) push(w[i] + w[i + 1], false);
      } else if (w.length <= MAX_WORD) push(w, true);
    }
    return out;
  }

  /* ───────────── 路徑 glob 比對 ───────────── */

  const escRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  /** glob 樣式 → 正規表示式原始字串（不含 ^/$ 錨點；* 不跨資料夾，** 可跨多層） */
  function globToRegexSource(glob) {
    const p = String(glob || '');
    let s = '';
    for (let i = 0; i < p.length; i++) {
      const c = p[i];
      if (c === '*') {
        if (p[i + 1] === '*') {
          const atStart = i === 0 || p[i - 1] === '/';
          if (atStart && p[i + 2] === '/') { s += '(?:.*/)?'; i += 2; continue; }
          if (atStart && i + 2 === p.length) { s += '.*'; i += 1; continue; }
          s += '.*';
          i += 1;
          continue;
        }
        s += '[^/]*';
      } else if (c === '?') {
        s += '[^/]';
      } else if (c === '{') {
        let j = i + 1;
        while (j < p.length) {
          if (p[j] === '\\' && j + 1 < p.length) { j += 2; continue; }
          if (p[j] === '}') break;
          j++;
        }
        const inner = j < p.length ? p.slice(i + 1, j) : '';
        if (j < p.length && inner.includes(',')) {
          const parts = inner.split(',');
          s += `(?:${parts.map(globToRegexSource).join('|')})`;
          i = j;
        } else {
          s += '\\{';
        }
      } else if (c === '[') {
        const j = p.indexOf(']', i + 2);
        if (j < 0) { s += '\\['; continue; }
        let cls = p.slice(i + 1, j);
        if (cls[0] === '!') cls = `^${cls.slice(1)}`;
        s += `[${cls.replace(/\\/g, '\\\\')}]`;
        i = j;
      } else if (c === '\\' && i + 1 < p.length) {
        s += escRe(p[++i]);
      } else {
        s += escRe(c);
      }
    }
    return s;
  }

  // 編譯單一路徑樣式 → (rel) => boolean（預設不分大小寫）。
  // - /md/*：單層；/md/*/*：剛好兩層；/md/** 或 /md/：多層遞迴；/md/**/xx.md：多層含 0 層
  // - 無 / 且無 glob：任何一層的同名資料夾或檔案（保留 / 邊界）
  function compilePathPattern(raw, { caseSensitive = false } = {}) {
    const s = String(raw || '').trim().replace(/\\/g, '/');
    if (!s) return null;
    const hadLeadingSlash = /^\.?\/+/.test(s);
    const trailingSlash = /\/+$/.test(s);
    let pat = s.replace(/^\.?\/+/, '').replace(/\/{2,}/g, '/');
    if (!pat) return () => true;
    const hasGlob = /[*?{\[]/.test(pat);
    const anchored = hadLeadingSlash || pat.includes('/');
    let src;
    if (trailingSlash) {
      pat = `${pat.replace(/\/+$/, '')}/**`;
      src = `^${globToRegexSource(pat)}$`;
    } else if (!hasGlob) {
      src = anchored ? `^${escRe(pat)}(?:/.*)?$` : `(?:^|/)${escRe(pat)}(?:/.*)?$`;
    } else {
      src = anchored || pat.startsWith('**') ? `^${globToRegexSource(pat)}$` : `(?:^|/)${globToRegexSource(pat)}$`;
    }
    const re = new RegExp(src, caseSensitive ? '' : 'i');
    return (rel) => re.test(String(rel || '').replace(/\\/g, '/'));
  }

  /** 逗號／換行分隔（或陣列）的路徑清單 */
  function splitPathList(spec) {
    if (Array.isArray(spec)) return spec.flatMap((x) => splitPathList(x));
    return String(spec || '').split(/[,\n]/).map((x) => x.trim()).filter(Boolean);
  }

  /**
   * 組合包含／排除路徑條件：
   * - 包含之間為 OR，排除之間為 AND NOT
   * - include 中以 `!` 開頭（長度 > 1）的項目會自動移到排除
   */
  function compilePathFilter({ include = [], exclude = [], caseSensitive = false } = {}) {
    const incRaw = [];
    const excRaw = [];
    for (const p of splitPathList(include)) {
      if (p.startsWith('!') && p.length > 1) excRaw.push(p.slice(1));
      else incRaw.push(p);
    }
    for (const p of splitPathList(exclude)) {
      excRaw.push(p.startsWith('!') && p.length > 1 ? p.slice(1) : p);
    }
    const inc = incRaw.map((p) => compilePathPattern(p, { caseSensitive })).filter(Boolean);
    const exc = excRaw.map((p) => compilePathPattern(p, { caseSensitive })).filter(Boolean);
    return {
      active: inc.length > 0 || exc.length > 0,
      hasInclude: inc.length > 0,
      test: (rel) => (!inc.length || inc.some((fn) => fn(rel))) && !exc.some((fn) => fn(rel)),
    };
  }

  /** 是否為路徑或 glob 樣式（快速開啟與查詢語法共用；排除 URL） */
  function isPathGlob(s) {
    const t = String(s || '').trim();
    if (!t || /^[a-z][a-z0-9+.-]*:\/\//i.test(t)) return false;
    if (t.length > 1 && (t.startsWith('/') || t.startsWith('./'))) return true;
    if (t.includes('/') && /[*?]/.test(t)) return true;
    if (/^\*[^/]*\.[a-z0-9{,}]+$/i.test(t)) return true;
    if (/^[^/]*\*\*[^/]*$/.test(t)) return true;
    return false;
  }

  /* ───────────── 查詢語法 ───────────── */

  // 查詢語法：安裝 proxy  "安裝步驟"  -草稿  path:guide/  -path:/draft/**  /md/*  /md/*/*  /md/**/xx.md  tag:api  /re(gex)?/i
  /**
   * @param {string} q @param {{ regex?: boolean }} [opts]
   * @returns {{ terms: { text: string, neg: boolean, phrase: boolean }[], paths: string[], excludePaths: string[], tags: string[], regex: { source: string, flags: string } | null, error?: string }}
   */
  function parseQuery(q, opts = {}) {
    const src = String(q || '').trim();
    const out = { terms: [], paths: [], excludePaths: [], tags: [], regex: null };
    if (opts && opts.regex) {
      if (!src) return out;
      try { new RegExp(src, ''); out.regex = { source: src, flags: '' }; } catch (err) { out.error = `規則運算式錯誤：${err.message}`; }
      return out;
    }
    const re = /^\/(.+)\/([imsu]*)$/.exec(src);
    if (re && !/\*\*|\/\*|\*\//.test(re[1])) {
      try { new RegExp(re[1], re[2]); out.regex = { source: re[1], flags: re[2] }; } catch (err) { out.error = `規則運算式錯誤：${err.message}`; }
      return out;
    }
    const TOK = /(-?)(?:(path|tag):)?(?:"([^"]*)"|(\S+))/gi;
    let m;
    while ((m = TOK.exec(src))) {
      const neg = m[1] === '-';
      const key = (m[2] || '').toLowerCase();
      const phrase = m[3] != null;
      const text = phrase ? m[3] : m[4];
      if (!text) continue;
      if (key === 'path') {
        const p = text.replace(/^\.\//, '');
        if (neg) out.excludePaths.push(p); else out.paths.push(p);
        continue;
      }
      if (key === 'tag') { out.tags.push(text.toLowerCase()); continue; }
      if (!phrase && isPathGlob(text)) {
        const p = text.replace(/^\.\//, '');
        if (neg) out.excludePaths.push(p); else out.paths.push(p);
        continue;
      }
      out.terms.push({ text, neg, phrase });
    }
    return out;
  }

  /* ───────────── 比對（尋找、取代、確認候選） ───────────── */

  const WB_L = '(?<![\\p{L}\\p{N}_])';
  const WB_R = '(?![\\p{L}\\p{N}_])';

  /**
   * 尋找用的規則運算式（全域）。literal 時跳脫；word 時前後不能是字母、數字（中文也算字）。
   * @param {string} find @param {{ regex?: boolean, caseSensitive?: boolean, word?: boolean, flags?: string }} o
   */
  function makeMatcher(find, o = {}) {
    let src = o.regex ? find : escRe(find);
    if (o.word) src = `${WB_L}(?:${src})${WB_R}`;
    let flags = 'gu';
    if (!o.caseSensitive) flags += 'i';
    for (const f of o.flags || '') if ('ms'.includes(f) && !flags.includes(f)) flags += f;
    if (o.flags && o.flags.includes('i') && !flags.includes('i')) flags += 'i';
    return new RegExp(src, flags);
  }

  /** 取代文字展開：$& 整段、$1..$99 群組、$<名稱> 具名群組、$$ 錢字號（literal 模式不展開） */
  function expandReplace(rep, m, regex) {
    if (!regex) return rep;
    return String(rep).replace(/\$(\$|&|\d{1,2}|<([^>]+)>)/g, (all, k, name) => {
      if (k === '$') return '$';
      if (k === '&') return m[0];
      if (name != null) return (m.groups && m.groups[name]) != null ? m.groups[name] : '';
      const n = Number(k);
      if (n > 0 && n < m.length) return m[n] == null ? '' : m[n];
      return all;
    });
  }

  /** 每一處符合：[{ index, end, text, groups }]；零長度的符合略過，避免無窮迴圈 */
  function findAll(text, re, max = 1e6) {
    const out = [];
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) && out.length < max) {
      if (m[0] === '') { re.lastIndex = m.index + 1; continue; }
      out.push(m);
    }
    return out;
  }

  /**
   * 查詢詞的確認用比對（不分大小寫、NFKC；可指定大小寫、整個字）。
   * 英數字開頭的詞要從字首開始（conf 找得到 config，找不到 reconf），和索引的前綴比對一致。
   */
  function termMatcher(term, o = {}) {
    const t = o.caseSensitive ? term : term.normalize('NFKC');
    const re = makeMatcher(t, { caseSensitive: o.caseSensitive, word: o.word });
    if (o.word || !/^[A-Za-z0-9_]/.test(t)) return re;
    return new RegExp(`(?<![A-Za-z0-9_])${re.source}`, re.flags);
  }

  /* ───────────── 區段 ───────────── */

  /**
   * 依標題切成區段：[{ slug, title, path, line, end }]（行號從 1 起，end 不含）
   * 第一個標題之前的內容是 slug 為空字串的區段。
   */
  function splitSections(text, { maxLevel = 4 } = {}) {
    const meta = C.extractMeta(text, { maxLevel: 6, light: true });
    meta.headings = meta.headings.filter((h) => h.level <= maxLevel);
    const nLines = String(text || '').split('\n').length;
    const out = [];
    const stack = [];
    let prev = { slug: '', title: '', path: [], line: 1 };
    for (const h of meta.headings) {
      // 標題之前有內容才成一個區段（文件第一行就是標題時沒有前言區段）
      if (h.line > prev.line) out.push({ ...prev, end: h.line });
      while (stack.length && stack[stack.length - 1].level >= h.level) stack.pop();
      stack.push(h);
      prev = { slug: h.slug, title: h.text, path: stack.map((x) => x.text), line: h.line };
    }
    out.push({ ...prev, end: nLines + 1 });
    return { sections: out, meta };
  }

  /**
   * 依檔案種類切區段：Markdown 依標題；其他純文字／log 檔每 200 行一段（避免 `#` 註解被當標題）。
   */
  function splitFileSections(rel, text, opts) {
    if (C.fileKind(rel) === 'md') return splitSections(text, opts);
    const nLines = String(text || '').split('\n').length;
    const CHUNK = 200;
    const sections = [];
    for (let line = 1; line <= nLines; line += CHUNK) {
      sections.push({ slug: '', title: '', path: [], line, end: Math.min(nLines + 1, line + CHUNK) });
    }
    return { sections, meta: null };
  }

  /* ───────────── 連結擷取 ───────────── */

  const LINK_RE = /(!?)\[(?:[^\]\\]|\\.)*\]\(\s*<?([^)\s>]+)>?(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g;
  const REFDEF_RE = /^ {0,3}\[[^\]]+\]:\s*<?(\S+?)>?(?:\s+.*)?$/;
  const FENCE = /^ {0,3}(`{3,}|~{3,})/;

  /**
   * 文件中的連結：[{ href, line, image }]（略過程式碼區塊與行內程式碼）＋純文字中的檔案路徑 [{ path, hash, line }]
   * max：最多各取幾個
   */
  function extractLinks(text, { max = 2000 } = {}) {
    const lines = String(text || '').split('\n');
    const links = [];
    const refs = [];
    let fence = null;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (fence) {
        const f = FENCE.exec(line);
        if (f && f[1][0] === fence[0] && f[1].length >= fence.length) fence = null;
        continue;
      }
      const f = FENCE.exec(line);
      if (f) { fence = f[1]; continue; }
      if (/^( {4}|\t)/.test(line) && !line.trim().startsWith('-')) continue;
      const rd = REFDEF_RE.exec(line);
      if (rd) { if (links.length < max) links.push({ href: rd[1], line: i + 1, image: false }); continue; }
      // 行內程式碼中的連結語法不算連結，但裡面的檔案路徑算（自動連結也會連）
      const noCode = line.replace(/`+[^`]*`+/g, (s) => ' '.repeat(s.length));
      LINK_RE.lastIndex = 0;
      let m;
      while ((m = LINK_RE.exec(noCode)) && links.length < max) links.push({ href: m[2], line: i + 1, image: m[1] === '!' });
      if (refs.length < max) {
        const masked = line.replace(LINK_RE, (s) => ' '.repeat(s.length));
        for (const r of C.findPathRefs(masked)) { if (refs.length < max) refs.push({ path: r.path, hash: r.hash, line: i + 1 }); }
      }
    }
    return { links, refs };
  }

  /**
   * 文件中每個連結網址的位置（重新命名時改寫連結用）：[{ href, offset, line }]，offset 是 href 在全文中的位置。
   * 範圍和 extractLinks 相同：[文字](網址)、![圖](網址)、參照式定義；略過程式碼區塊與行內程式碼。
   */
  function findLinkHrefs(text) {
    const src = String(text || '');
    const lines = src.split('\n');
    const out = [];
    let fence = null;
    let off = 0;
    for (let i = 0; i < lines.length; off += lines[i].length + 1, i++) {
      const line = lines[i];
      if (fence) {
        const f = FENCE.exec(line);
        if (f && f[1][0] === fence[0] && f[1].length >= fence.length) fence = null;
        continue;
      }
      const f = FENCE.exec(line);
      if (f) { fence = f[1]; continue; }
      if (/^( {4}|\t)/.test(line) && !line.trim().startsWith('-')) continue;
      const rd = REFDEF_RE.exec(line);
      if (rd) {
        const at = line.indexOf(rd[1], line.indexOf(']:') + 2);
        if (at >= 0) out.push({ href: rd[1], offset: off + at, line: i + 1 });
        continue;
      }
      const noCode = line.replace(/`+[^`]*`+/g, (x) => ' '.repeat(x.length));
      LINK_RE.lastIndex = 0;
      let m;
      while ((m = LINK_RE.exec(noCode))) {
        let at = m.index + m[0].indexOf('](') + 2;
        while (line[at] === ' ' || line[at] === '\t' || line[at] === '<') at++;
        if (line.startsWith(m[2], at)) out.push({ href: m[2], offset: off + at, line: i + 1 });
      }
    }
    return out;
  }

  /* ───────────── 前後文 ───────────── */

  /** 一行中符合的位置做成片段：{ text, marks: [[start, end]] }；太長時取符合處前後 */
  function snippet(line, re, width = 160) {
    const s = String(line);
    const marks = [];
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(s)) && marks.length < 20) {
      if (m[0] === '') { re.lastIndex = m.index + 1; continue; }
      marks.push([m.index, m.index + m[0].length]);
    }
    let start = 0;
    if (s.length > width && marks.length) start = Math.max(0, Math.min(marks[0][0] - 40, s.length - width));
    const end = Math.min(s.length, start + width);
    const text = (start > 0 ? '…' : '') + s.slice(start, end) + (end < s.length ? '…' : '');
    const shift = start > 0 ? start - 1 : 0;
    return { text, marks: marks.filter(([a, b]) => a >= start && b <= end).map(([a, b]) => [a - shift, b - shift]) };
  }

  return {
    norm, eachToken, eachTokenNorm, tokenize, queryTokens,
    globToRegexSource, compilePathPattern, splitPathList, compilePathFilter, isPathGlob,
    parseQuery, escRe, makeMatcher, expandReplace, findAll, termMatcher,
    splitSections, splitFileSections, extractLinks, findLinkHrefs, snippet,
  };
}));
