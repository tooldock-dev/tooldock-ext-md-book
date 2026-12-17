/**
 * MD Book 畫面：整本書搜尋與取代、斷掉的連結報告、反向連結（M2）。
 * 在 app.js 之後載入，共用 app.js 的全域（st、td、$、openPath…）。搜尋本身在後端 worker 執行。
 */
/* global st, td, $, $$, esc, C, openPath, toast, fail, debounce, confirmBox, setSide, activeDoc, runFind, renderTabs, updateKeepAlive, titleOf, flash */
'use strict';

const SC = window.SearchCore;

const sq = {
  seq: 0,
  mode: 'search', // search | links
  next: null,
  query: '',
  loading: false,
  count: 0,
  index: { done: 0, total: 0, ready: false },
  preview: null, // 取代預覽
  lastUndo: null,
};

const PAGE_LIMIT = 2000; // 畫面上最多列出幾個區段

/* ───────────── 共用 ───────────── */

/** 片段：marks 標示的位置加上 <mark> */
function markSnippet(s) {
  const t = s.text;
  let out = '';
  let at = 0;
  for (const [a, b] of s.marks || []) {
    if (a < at) continue;
    out += esc(t.slice(at, a)) + '<mark>' + esc(t.slice(a, b)) + '</mark>';
    at = b;
  }
  return out + esc(t.slice(at));
}

const docTitle = (rel, titles) => (titles && titles[rel]) || (st.book && st.book.titles && st.book.titles[rel]) || C.titleFromName(C.baseName(rel));

/** 開啟文件並捲到指定行；term：在閱讀模式中標示的文字 */
async function openAtLine(rel, line, { term = '', pane } = {}) {
  await openPath(rel, { scroll: { line }, pane });
  if (!term) return;
  const d = activeDoc();
  if (!d || d.kind !== 'md' || d.rel !== rel || d.mode !== 'read') return;
  $('#findBar').hidden = false;
  $('#findInput').value = term;
  runFind(term);
}

/* ───────────── 搜尋分頁 ───────────── */

function sqOpts() {
  return {
    caseSensitive: $('#sqCase').classList.contains('on'),
    word: $('#sqWord').classList.contains('on'),
    regex: $('#sqRegex').classList.contains('on'),
  };
}

/** ⇧⌘F：切到搜尋分頁，帶入選取的文字 */
function openBookSearch(prefill) {
  if (!st.bookId) return;
  setSide('search');
  const input = $('#sqInput');
  const sel = prefill != null ? prefill : String(window.getSelection() || '').trim();
  if (sel && sel.length < 200 && !sel.includes('\n')) input.value = sel;
  input.focus();
  input.select();
  if (sq.mode !== 'search' || input.value !== sq.query) runSearch();
}

function renderHelp() {
  $('#sqResults').innerHTML = `<div class="sq-help">
    <div class="h">搜尋語法</div>
    <table>
      <tr><td><code>安裝 proxy</code></td><td>兩個詞都要出現在同一節</td></tr>
      <tr><td><code>"安裝步驟"</code></td><td>片語</td></tr>
      <tr><td><code>-草稿</code></td><td>排除</td></tr>
      <tr><td><code>path:guide/</code></td><td>限定資料夾</td></tr>
      <tr><td><code>tag:api</code></td><td>限定 front matter 標籤</td></tr>
      <tr><td><code>/regex/</code></td><td>規則運算式（或按 <b>.*</b>）</td></tr>
    </table>
    <div class="faint">中文可以直接搜尋；英文從字首比對（conf 找得到 config）。⌥ 點結果在右側分割畫面開啟。</div>
    <div class="sq-actions"><button class="ghost sm" data-sq="checkLinks">🔗 檢查整本書的連結</button></div>
  </div>`;
  updateSqInfo();
}

function queryToSend(q, o) {
  if (o.regex && !/^\/.+\/[imsu]*$/.test(q)) return `/${q}/`;
  return q;
}

/** 第一個要標示的詞（片語或一般詞；規則運算式不標示） */
function highlightTerm(q) {
  const pq = SC.parseQuery(q);
  if (pq.regex || pq.error) return '';
  const t = pq.terms.find((x) => !x.neg);
  return t ? t.text : '';
}

async function runSearch(more = false) {
  if (!st.bookId) return;
  const input = $('#sqInput');
  const q = input.value.trim();
  const o = sqOpts();
  if (!more) {
    sq.mode = 'search';
    sq.preview = null;
    sq.seq++;
    sq.query = input.value;
    sq.next = null;
    sq.count = 0;
    $('#sqApply').disabled = true;
    if (!q) { renderHelp(); return; }
  }
  const seq = sq.seq;
  sq.loading = true;
  updateSqInfo();
  let r;
  try {
    r = await td.invoke('search.query', st.bookId, queryToSend(q, o), { caseSensitive: o.caseSensitive, word: o.word, cursor: more ? sq.next : 0 });
  } catch (err) {
    if (seq === sq.seq) { sq.loading = false; $('#sqResults').innerHTML = `<div class="sq-empty err">${esc(err.message || String(err))}</div>`; updateSqInfo(); }
    return;
  }
  if (seq !== sq.seq) return;
  sq.loading = false;
  if (r.error) { $('#sqResults').innerHTML = `<div class="sq-empty err">${esc(r.error)}</div>`; sq.next = null; updateSqInfo(); return; }
  sq.next = r.next;
  sq.last = r;
  const box = $('#sqResults');
  if (!more) {
    box.innerHTML = '';
    box.scrollTop = 0;
    if (r.docs && r.docs.length) {
      const g = document.createElement('div');
      g.className = 'sr-group';
      g.innerHTML = `<div class="sr-ghead">文件 <span class="faint">${r.docs.length}${r.docs.length >= 30 ? '+' : ''}</span></div>`
        + r.docs.map((d) => `<div class="sr-doc" data-rel="${esc(d.rel)}" title="${esc(d.rel)}"><span class="t">${esc(docTitle(d.rel, r.titles))}</span><span class="p faint">${esc(d.rel)}</span></div>`).join('');
      box.append(g);
    }
    const g = document.createElement('div');
    g.className = 'sr-group sr-content';
    g.innerHTML = '<div class="sr-ghead">內容 <span class="faint sr-count"></span></div>';
    box.append(g);
  }
  const group = $('.sr-content', box);
  const html = r.items.map((it) => {
    const title = docTitle(it.rel, r.titles);
    const sec = it.path && it.path !== title ? ` › ${esc(it.path)}` : '';
    const snips = it.snippets.map((s) => `<div class="sr-snip" data-line="${s.line}"><span class="ln">${s.line}</span><span class="tx">${markSnippet(s)}</span></div>`).join('');
    return `<div class="sr-item" data-rel="${esc(it.rel)}" data-line="${it.line}"><div class="sr-head" title="${esc(it.rel)}"><span class="t">${esc(title)}</span><span class="p faint">${sec}</span></div>${snips}</div>`;
  }).join('');
  group.insertAdjacentHTML('beforeend', html);
  sq.count += r.items.length;
  if (!sq.count && sq.next == null) group.insertAdjacentHTML('beforeend', '<div class="sq-empty faint">沒有符合的內容</div>');
  updateSqInfo();
  // 這一批因為時間預算提早回傳、畫面還沒填滿時繼續
  if (sq.next != null && sq.count < PAGE_LIMIT && box.scrollHeight <= box.clientHeight + 200) runSearch(true);
}

function updateSqInfo() {
  const info = $('#sqInfo');
  if (!info) return;
  const ix = sq.index;
  const parts = [];
  if (sq.mode === 'search' && sq.preview) {
    const p = sq.preview;
    const n = p.files.reduce((a, f) => a + f.matches.filter((m) => m.on).length, 0);
    parts.push(`${p.total.toLocaleString()} 處、${p.files.length} 個檔案${p.truncated ? '（只列出前 5,000 處）' : ''} · 已勾選 ${n.toLocaleString()} 處`);
  } else if (sq.mode === 'search' && sq.query.trim()) {
    const r = sq.last;
    if (sq.loading && !sq.count) parts.push('搜尋中…');
    else if (r) {
      parts.push(`${sq.count.toLocaleString()}${sq.next != null ? '+' : ''} 個段落${r.total ? `（候選 ${r.total.toLocaleString()}）` : ''}`);
      if (r.regex) parts.push('規則運算式：逐檔比對');
      else if (r.ready === false) parts.push('索引建立中，先逐檔比對');
      parts.push(`${r.ms} ms`);
    }
  }
  if (!ix.ready && ix.total) parts.push(`索引 ${ix.done.toLocaleString()} / ${ix.total.toLocaleString()}`);
  info.textContent = parts.join(' · ');
  const c = $('.sr-count');
  if (c) c.textContent = sq.count ? `${sq.count.toLocaleString()}${sq.next != null ? '+' : ''}` : '';
}

function onIndexProgress(p) {
  if (!p || p.bookId !== st.bookId) return;
  sq.index = p;
  const el = $('#stIndex');
  if (el) {
    el.textContent = !p.ready && p.total ? `索引 ${Math.floor((p.done / p.total) * 100)}%` : '';
    el.title = !p.ready && p.total ? `全文索引建立中：${p.done} / ${p.total} 篇（背景進行，不影響閱讀）` : '';
  }
  updateSqInfo();
  // 索引建立完成：重新搜尋（逐檔比對的結果換成排序後的結果）
  if (p.ready && sq.last && sq.last.ready === false && sq.mode === 'search' && !sq.preview && sq.query.trim()) runSearch();
}

/* ───────────── 取代 ───────────── */

function toggleReplace(on) {
  const box = $('#sqRep');
  const show = on != null ? on : box.hidden;
  box.hidden = !show;
  $('#sqRepToggle').classList.toggle('on', show);
  if (show) { $('#sqRepInput').focus(); refreshUndo(); } else if (sq.preview) runSearch();
}

async function refreshUndo() {
  if (!st.bookId) return;
  try { sq.lastUndo = await td.invoke('search.lastUndo', st.bookId); } catch { sq.lastUndo = null; }
  const b = $('#sqUndo');
  b.hidden = !sq.lastUndo;
  if (sq.lastUndo) b.title = `復原 ${new Date(sq.lastUndo.time).toLocaleString()} 的取代（${sq.lastUndo.files} 個檔案）`;
}

async function previewReplace() {
  const find = $('#sqInput').value;
  if (!find) { $('#sqInput').focus(); return; }
  const o = sqOpts();
  sq.seq++;
  const seq = sq.seq;
  sq.mode = 'search';
  sq.loading = true;
  $('#sqInfo').textContent = '列出每一處…';
  let r;
  try {
    r = await td.invoke('search.replacePreview', st.bookId, {
      find, replace: $('#sqRepInput').value, regex: o.regex, caseSensitive: o.caseSensitive, word: o.word,
      include: $('#sqInc').value, exclude: $('#sqExc').value,
    });
  } catch (err) { sq.loading = false; fail(err); return; }
  if (seq !== sq.seq) return;
  sq.loading = false;
  if (r.error) { $('#sqResults').innerHTML = `<div class="sq-empty err">${esc(r.error)}</div>`; return; }
  for (const f of r.files) for (const m of f.matches) m.on = true;
  sq.preview = r;
  renderPreview();
}

function renderPreview() {
  const p = sq.preview;
  const box = $('#sqResults');
  if (!p.files.length) { box.innerHTML = '<div class="sq-empty faint">沒有符合的地方</div>'; $('#sqApply').disabled = true; updateSqInfo(); return; }
  const dirty = new Set(st.tabs.filter((t) => t.doc && t.doc.dirty).map((t) => t.doc.rel));
  box.innerHTML = p.files.map((f, fi) => {
    const allOn = f.matches.every((m) => m.on);
    const rows = f.matches.slice(0, 500).map((m, mi) => {
      const before = m.lineText.slice(0, m.col);
      const after = m.lineText.slice(m.col + m.text.length);
      const pre = before.length > 40 ? `…${before.slice(-40)}` : before;
      return `<label class="rp-row${m.on ? '' : ' off'}" data-f="${fi}" data-m="${mi}"><input type="checkbox" ${m.on ? 'checked' : ''}><span class="ln">${m.line}</span><span class="tx">${esc(pre)}<del>${esc(m.text)}</del><ins>${esc(m.rep)}</ins>${esc(after.slice(0, 80))}</span></label>`;
    }).join('');
    const more = f.matches.length > 500 ? `<div class="faint rp-more">還有 ${f.matches.length - 500} 處（一併取代）</div>` : '';
    return `<div class="rp-file" data-f="${fi}"><label class="rp-head"><input type="checkbox" ${allOn ? 'checked' : ''}><span class="t">${esc(docTitle(f.rel))}</span><span class="p faint">${esc(f.rel)}</span><span class="n faint">${f.matches.length}</span>${dirty.has(f.rel) ? '<span class="dirty" title="這個檔案有尚未儲存的修改：會套用到編輯器內容，不直接寫檔">未儲存</span>' : ''}</label>${rows}${more}</div>`;
  }).join('');
  $('#sqApply').disabled = false;
  updateSqInfo();
}

function onPreviewToggle(e) {
  const cb = e.target.closest('input[type=checkbox]');
  if (!cb || !sq.preview) return;
  const fileEl = cb.closest('.rp-file');
  const f = sq.preview.files[Number(fileEl.dataset.f)];
  const row = cb.closest('.rp-row');
  if (row) {
    f.matches[Number(row.dataset.m)].on = cb.checked;
    row.classList.toggle('off', !cb.checked);
    $('.rp-head input', fileEl).checked = f.matches.every((m) => m.on);
  } else {
    for (const m of f.matches) m.on = cb.checked;
    for (const r of $$('.rp-row', fileEl)) { $('input', r).checked = cb.checked; r.classList.toggle('off', !cb.checked); }
  }
  updateSqInfo();
}

async function applyReplace() {
  const p = sq.preview;
  if (!p) return;
  const items = p.files.map((f) => ({ rel: f.rel, matches: f.matches.filter((m) => m.on).map(({ offset, text, rep }) => ({ offset, text, rep })) })).filter((x) => x.matches.length);
  const n = items.reduce((a, x) => a + x.matches.length, 0);
  if (!n) { toast('沒有勾選任何一處', 'warn'); return; }
  const r0 = await confirmBox(`取代 ${n.toLocaleString()} 處（${items.length} 個檔案）？`, '寫入前會備份原檔，可以用「復原上一次」還原。尚未儲存的文件會套用到編輯器內容。', ['取代', '取消']);
  if (r0 !== 0) return;
  // 尚未儲存的文件：直接改編輯器內容（不寫檔）
  const dirtyDocs = new Map();
  for (const t of [...st.tabs]) if (t.doc && t.doc.kind === 'md' && t.doc.dirty && t.doc.editor) dirtyDocs.set(t.doc.rel, t.doc);
  let inEditor = 0;
  let skipped = 0;
  for (const it of items.filter((x) => dirtyDocs.has(x.rel))) {
    const d = dirtyDocs.get(it.rel);
    let text = d.editor.getText();
    let prev = Infinity;
    for (const m of [...it.matches].sort((a, b) => b.offset - a.offset)) {
      if (m.offset + m.text.length > prev || text.slice(m.offset, m.offset + m.text.length) !== m.text) { skipped++; continue; }
      text = text.slice(0, m.offset) + m.rep + text.slice(m.offset + m.text.length);
      prev = m.offset;
      inEditor++;
    }
    d.editor.replaceAll(text);
    d.onEdit();
  }
  const toDisk = items.filter((x) => !dirtyDocs.has(x.rel));
  let r = { replaced: 0, files: 0, skipped: [] };
  if (toDisk.length) {
    if (td.view && td.view.keepAlive) td.view.keepAlive(true);
    $('#sqInfo').textContent = '寫入中…';
    try { r = await td.invoke('search.replaceApply', st.bookId, toDisk); } catch (err) { fail(err); return; } finally {
      if (td.view && td.view.keepAlive) td.view.keepAlive(st.tabs.some((t) => t.doc && t.doc.dirty));
      updateKeepAlive();
    }
  }
  skipped += r.skipped.length;
  const msg = [`已取代 ${(r.replaced + inEditor).toLocaleString()} 處`];
  if (r.files) msg.push(`寫入 ${r.files} 個檔案`);
  if (inEditor) msg.push(`${inEditor} 處在未儲存的文件中`);
  if (skipped) msg.push(`略過 ${skipped} 處（原文已變更）`);
  toast(msg.join('，'), skipped ? 'warn' : 'success');
  sq.preview = null;
  $('#sqApply').disabled = true;
  $('#sqResults').innerHTML = `<div class="sq-empty">${esc(msg.join('，'))}。${r.files ? '<br><span class="faint">可以用「復原上一次」還原寫入的檔案。</span>' : ''}</div>`;
  updateSqInfo();
  refreshUndo();
}

async function undoReplace() {
  const u = sq.lastUndo;
  if (!u) return;
  const r0 = await confirmBox('復原上一次取代？', `${new Date(u.time).toLocaleString()}，${u.files} 個檔案還原成取代前的內容。取代後又被修改過的檔案會略過。`, ['復原', '取消']);
  if (r0 !== 0) return;
  try {
    const r = await td.invoke('search.undo', st.bookId);
    toast(`已還原 ${r.restored} 個檔案${r.skipped.length ? `；略過 ${r.skipped.length} 個（${r.skipped[0].reason}）` : ''}`, r.skipped.length ? 'warn' : 'success');
  } catch (err) { fail(err); }
  refreshUndo();
  if (sq.query.trim()) runSearch();
}

/* ───────────── 斷掉的連結 ───────────── */

async function checkLinks() {
  if (!st.bookId) return;
  setSide('search');
  sq.mode = 'links';
  sq.seq++;
  const seq = sq.seq;
  const box = $('#sqResults');
  box.innerHTML = '<div class="sq-empty faint">檢查中…</div>';
  $('#sqInfo').textContent = '';
  let r;
  try { r = await td.invoke('links.check', st.bookId); } catch (err) { fail(err); return; }
  if (seq !== sq.seq) return;
  const byFile = new Map();
  for (const b of r.broken) { if (!byFile.has(b.from)) byFile.set(b.from, []); byFile.get(b.from).push(b); }
  const head = `<div class="lk-head"><b>斷掉的連結</b> <span class="faint">${r.broken.length ? `${r.broken.length} 處、${byFile.size} 篇` : '沒有'} · 檢查 ${r.checked.toLocaleString()} 個連結 · ${r.ms} ms</span><span class="sp"></span><button class="ghost sm" data-sq="checkLinks">重新檢查</button><button class="ghost sm" data-sq="back">返回搜尋</button></div>`;
  if (!r.broken.length) { box.innerHTML = `${head}<div class="sq-empty">✓ 所有連結都找得到檔案與錨點</div>`; return; }
  box.innerHTML = head + [...byFile].map(([from, list]) => `<div class="sr-item lk-file" data-rel="${esc(from)}"><div class="sr-head" title="${esc(from)}"><span class="t">${esc(docTitle(from, r.titles))}</span><span class="p faint">${esc(from)}</span></div>${
    list.map((b) => `<div class="sr-snip" data-line="${b.line}"><span class="ln">${b.line}</span><span class="tx"><code>${esc(b.href)}</code> <span class="lk-why ${b.reason}">${b.reason === 'file' ? '找不到檔案' : '找不到錨點'}</span></span></div>`).join('')}</div>`).join('');
}

/* ───────────── 反向連結（文件底部） ───────────── */

/** 載入並顯示「連到這裡的文件」 */
async function loadBacklinks(doc) {
  if (!doc || doc.kind !== 'md' || !st.bookId) return;
  let box = $('.backlinks', doc.el);
  if (!box) {
    box = document.createElement('section');
    box.className = 'backlinks';
    box.hidden = true;
    $('.md-scroll', doc.el).append(box);
    box.addEventListener('click', (e) => {
      const a = e.target.closest('[data-rel]');
      if (!a) return;
      e.preventDefault();
      openAtLine(a.dataset.rel, Number(a.dataset.line) || 1, { pane: e.altKey ? 2 : undefined }).catch(fail);
    });
    box.addEventListener('toggle', () => { localStorage.setItem('mdbook:backlinks', box.firstElementChild && box.firstElementChild.open ? '1' : '0'); }, true);
  }
  const rel = doc.rel;
  let r;
  try { r = await td.invoke('links.backlinks', st.bookId, rel); } catch { return; }
  if (doc.rel !== rel) return;
  if (!r.items.length) { box.hidden = true; box.innerHTML = ''; return; }
  const open = localStorage.getItem('mdbook:backlinks') !== '0';
  box.innerHTML = `<details${open ? ' open' : ''}><summary>連到這裡的文件 <span class="faint">${r.items.length}</span></summary><ul>${
    r.items.map((g) => {
      const lines = g.lines.slice(0, 5).map((ln, i) => `<a class="bl-line" data-rel="${esc(g.from)}" data-line="${ln}"><span class="ln">${ln}</span>${esc((g.texts && g.texts[i]) || '')}</a>`).join('');
      return `<li><a class="bl-doc" data-rel="${esc(g.from)}" data-line="${g.lines[0]}">${esc(docTitle(g.from, r.titles))}</a> <span class="faint">${esc(g.from)}${g.auto ? ' · 文字中的路徑' : ''}</span>${lines}</li>`;
    }).join('')}</ul></details>`;
  box.hidden = false;
}

/** 書有變動：重新載入開啟中文件的反向連結（只有目前看得到的） */
const refreshBacklinks = debounce(() => {
  for (const t of [...st.tabs, typeof p2 !== 'undefined' ? p2.tab : null]) {
    const d = t && t.doc;
    if (d && d.kind === 'md' && !d.el.hidden) loadBacklinks(d);
  }
}, 800);

/* ───────────── 綁定 ───────────── */

function bindSearchPanel() {
  const input = $('#sqInput');
  const soon = debounce(() => { if (!sq.preview) runSearch(); }, 220);
  input.addEventListener('input', () => { if (sq.preview) { sq.preview = null; $('#sqApply').disabled = true; } soon(); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); soon.cancel(); if (!$('#sqRep').hidden && (e.metaKey || e.ctrlKey)) previewReplace(); else runSearch(); }
    if (e.key === 'Escape') { e.preventDefault(); input.value = ''; runSearch(); }
    if (e.key === 'ArrowDown') { e.preventDefault(); const f = $('#sqResults .sr-doc, #sqResults .sr-snip'); if (f) { f.classList.add('kb'); f.scrollIntoView({ block: 'nearest' }); } }
  });
  for (const id of ['sqCase', 'sqWord', 'sqRegex']) {
    $(`#${id}`).addEventListener('click', (e) => { e.currentTarget.classList.toggle('on'); if (sq.preview) previewReplace(); else runSearch(); });
  }
  $('#sqRepToggle').addEventListener('click', () => toggleReplace());
  $('#sqPreview').addEventListener('click', () => previewReplace());
  $('#sqRepInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); previewReplace(); } });
  for (const id of ['sqInc', 'sqExc']) $(`#${id}`).addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); previewReplace(); } });
  $('#sqApply').addEventListener('click', () => applyReplace().catch(fail));
  $('#sqUndo').addEventListener('click', () => undoReplace().catch(fail));
  const box = $('#sqResults');
  box.addEventListener('change', onPreviewToggle);
  box.addEventListener('click', (e) => {
    const act = e.target.closest('[data-sq]');
    if (act) {
      if (act.dataset.sq === 'checkLinks') checkLinks();
      else if (act.dataset.sq === 'back') { sq.mode = 'search'; runSearch(); }
      return;
    }
    if (e.target.closest('.rp-file')) return;
    const pane = e.altKey ? 2 : undefined;
    const docEl = e.target.closest('.sr-doc');
    if (docEl) { openPath(docEl.dataset.rel, { pane }).catch(fail); return; }
    const item = e.target.closest('.sr-item');
    if (!item) return;
    const snip = e.target.closest('.sr-snip');
    const line = Number((snip || item).dataset.line) || 1;
    const term = sq.mode === 'search' ? highlightTerm(sq.query) : '';
    for (const x of $$('.sr-snip.cur, .sr-item.cur', box)) x.classList.remove('cur');
    (snip || item).classList.add('cur');
    openAtLine(item.dataset.rel, line, { term, pane }).catch(fail);
  });
  box.addEventListener('scroll', () => {
    if (sq.mode !== 'search' || sq.preview || sq.loading || sq.next == null || sq.count >= PAGE_LIMIT) return;
    if (box.scrollTop + box.clientHeight > box.scrollHeight - 300) runSearch(true);
  }, { passive: true });
  td.on('index:progress', onIndexProgress);
  td.on('ui:command', (data) => {
    if (!data) return;
    if (data.cmd === 'search') openBookSearch('');
    else if (data.cmd === 'checkLinks') checkLinks();
  });
  td.on('book:changed', (data) => { if (data && data.bookId === st.bookId) refreshBacklinks(); });
  td.on('file:replaced', (data) => { if (data && data.bookId === st.bookId) refreshBacklinks(); });
  renderHelp();
}

/** 換書時重設 */
function resetSearchPanel() {
  sq.seq++;
  sq.mode = 'search';
  sq.preview = null;
  sq.last = null;
  sq.next = null;
  sq.count = 0;
  sq.query = '';
  sq.index = { done: 0, total: 0, ready: false };
  const el = $('#stIndex');
  if (el) el.textContent = '';
  if ($('#sqInput')) { $('#sqInput').value = ''; renderHelp(); }
  if (st.bookId) {
    td.invoke('search.status', st.bookId).then((p) => onIndexProgress({ bookId: st.bookId, ...p })).catch(() => {});
    if (!$('#sqRep').hidden) refreshUndo();
  }
}

window.MdSearch = { bindSearchPanel, resetSearchPanel, openBookSearch, checkLinks, loadBacklinks };
void titleOf; void flash; void renderTabs;
