'use strict';
/**
 * 摘要：由程式產生的一份 Markdown 入口文件，把書裡所有 .md 組合起來，每篇一個連結（設計文件〈摘要〉）。
 * 全部是純函式：輸入檔案清單與每篇的資訊，輸出 Markdown 文字與閱讀順序（上一篇／下一篇用）。
 * - 自動產生：依資料夾分層；README.md／index.md 是資料夾的入口，排在同層第一個；其餘自然排序
 * - 使用者手寫的 SUMMARY.md（沒有產生標記）：照它的內容與順序，最後附上「未列入摘要的文件」
 */
const C = require('../ui/md-core');

const MARKER = 'md-book:summary';
const MARKER_RE = /^<!--\s*md-book:summary\b[^\n]*-->[ \t]*\r?\n?/;

/** 這份 SUMMARY.md 是不是 MD Book 產生的（產生的才可以覆蓋） */
const isGenerated = (text) => MARKER_RE.test(String(text || '').replace(/^\uFEFF/, ''));
/** 顯示時去掉產生標記（預覽不處理 HTML，註解會變成文字） */
const stripMarker = (text) => String(text || '').replace(/^\uFEFF/, '').replace(MARKER_RE, '');

function fmtWords(n) {
  if (n >= 10000) return `約 ${(n / 10000).toFixed(n >= 100000 ? 0 : 1)} 萬字`;
  return `約 ${n.toLocaleString('en-US')} 字`;
}

function fmtDate(ms) {
  const d = new Date(ms);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 一篇的連結行（不含縮排與清單符號） */
function entryLink(rel, meta, label) {
  const title = label || (meta && meta.title) || C.titleFromName(C.baseName(rel));
  const desc = meta && meta.desc ? ` — ${C.escText(meta.desc)}` : '';
  return `[${C.escLinkText(title)}](${C.linkPath(rel)})${desc}`;
}

function headingsLine(rel, meta) {
  const hs = (meta && meta.h2) || [];
  if (!hs.length) return '';
  return hs.map((h) => `[${C.escLinkText(h.t)}](${C.linkPath(rel)}#${h.s})`).join(' · ');
}

/** 路徑清單 → 資料夾樹 */
function buildTree(rels) {
  const root = { name: '', rel: '', dirs: new Map(), files: [] };
  for (const rel of rels) {
    const parts = rel.split('/');
    let node = root;
    for (let i = 0; i < parts.length - 1; i++) {
      let child = node.dirs.get(parts[i]);
      if (!child) {
        child = { name: parts[i], rel: parts.slice(0, i + 1).join('/'), dirs: new Map(), files: [] };
        node.dirs.set(parts[i], child);
      }
      node = child;
    }
    node.files.push(rel);
  }
  return root;
}

/** 資料夾的入口文件（README 優先於 index） */
function indexOf(node) {
  const cands = node.files.filter((f) => C.isIndexName(C.baseName(f)));
  cands.sort((a, b) => (/^readme\./i.test(C.baseName(a)) ? -1 : 1) - (/^readme\./i.test(C.baseName(b)) ? -1 : 1));
  return cands[0] || null;
}

/** 把資料夾樹寫成清單；order 依閱讀順序收集檔案 */
function renderTree(root, entries, { includeHeadings, order, out }) {
  const walk = (node, depth) => {
    const pad = '  '.repeat(depth);
    const idx = indexOf(node);
    const files = node.files.filter((f) => f !== idx).sort((a, b) => C.naturalCompare(C.baseName(a), C.baseName(b)));
    if (depth === 0 && idx) files.unshift(idx);
    for (const f of files) {
      order.push(f);
      out.push(`${pad}- ${entryLink(f, entries.get(f))}`);
      if (includeHeadings) {
        const hl = headingsLine(f, entries.get(f));
        if (hl) out.push(`${pad}  - ${hl}`);
      }
    }
    const dirs = [...node.dirs.values()].sort((a, b) => C.naturalCompare(a.name, b.name));
    for (const d of dirs) {
      const di = indexOf(d);
      if (di) {
        order.push(di);
        const meta = entries.get(di);
        const desc = meta && meta.desc ? ` — ${C.escText(meta.desc)}` : '';
        out.push(`${pad}- **[${C.escLinkText(`${d.name}/`)}](${C.linkPath(di)})**${desc}`);
      } else {
        out.push(`${pad}- **${C.escLinkText(`${d.name}/`)}**`);
      }
      walk(d, depth + 1);
    }
  };
  walk(root, 0);
}

/**
 * 自動產生摘要。
 * entries：Map<rel, { title, desc, words, mtimeMs, h2: [{ t, s }] }>（只含 Markdown）
 * 回傳 { markdown（含產生標記）, order }
 */
function buildSummary({ bookName, entries, includeHeadings = false, exclude = [], now = Date.now() }) {
  const rels = [...entries.keys()].filter((r) => !exclude.includes(r));
  const order = [];
  const body = [];
  renderTree(buildTree(rels), entries, { includeHeadings, order, out: body });
  let words = 0;
  let latest = 0;
  for (const r of rels) {
    const m = entries.get(r);
    if (!m) continue;
    words += m.words || 0;
    if (m.mtimeMs > latest) latest = m.mtimeMs;
  }
  const head = [
    `<!-- ${MARKER} v1 · 由 MD Book 依資料夾內容產生，${fmtDate(now)} 更新 · 有這行標記時 MD Book 會自動覆蓋本檔 -->`,
    `# ${C.escText(bookName || '摘要')}`,
    '',
    `> ${rels.length.toLocaleString('en-US')} 篇 · ${fmtWords(words)}${latest ? ` · 最後更新 ${fmtDate(latest)}` : ''}`,
    '',
  ];
  if (!rels.length) body.push('_這個資料夾裡還沒有 Markdown 文件。_');
  return { markdown: `${head.join('\n')}\n${body.join('\n')}\n`, order };
}

/**
 * 手寫的 SUMMARY.md：依序收集清單中連到書內 Markdown 的連結（只取路徑，忽略錨點）。
 * 也接受 mdBook 的前言／後記（清單以外的連結）與草稿項目（[標題]()，沒有路徑，略過）。
 */
function parseHandwritten(text, summaryRel = 'SUMMARY.md') {
  const out = [];
  const seen = new Set();
  const src = stripMarker(text);
  let fence = false;
  for (const line of src.split('\n')) {
    if (/^ {0,3}(```|~~~)/.test(line)) { fence = !fence; continue; }
    if (fence) continue;
    const re = /\[(?:[^\]\\]|\\.)*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g;
    let m;
    while ((m = re.exec(line))) {
      const r = C.resolveLink(summaryRel, m[1]);
      if (r.type !== 'local' || C.fileKind(r.path) !== 'md' || seen.has(r.path)) continue;
      seen.add(r.path);
      out.push(r.path);
    }
  }
  return out;
}

/**
 * 手寫摘要＋未列入的文件。回傳 { markdown（不含產生標記）, order }
 */
function composeHandwritten({ text, entries, summaryRel = 'SUMMARY.md' }) {
  const listed = parseHandwritten(text, summaryRel).filter((r) => entries.has(r));
  const listedSet = new Set(listed);
  const missing = [...entries.keys()].filter((r) => r !== summaryRel && !listedSet.has(r));
  let md = stripMarker(text).replace(/\s+$/, '');
  const order = [...listed];
  if (missing.length) {
    const body = [];
    renderTree(buildTree(missing), entries, { includeHeadings: false, order, out: body });
    md += `\n\n---\n\n## 未列入摘要的文件\n\n> ${missing.length} 篇不在 ${C.escText(summaryRel)} 中\n\n${body.join('\n')}`;
  }
  return { markdown: `${md}\n`, order };
}

module.exports = { MARKER, isGenerated, stripMarker, buildSummary, parseHandwritten, composeHandwritten, buildTree };
