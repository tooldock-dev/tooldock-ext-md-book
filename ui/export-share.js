/**
 * MD Book 畫面：匯出 PDF（整本書、資料夾、單篇）與分享（M3）。
 * 在 app.js 之後載入，共用 app.js 的全域。HTML 在後端組成、由平台轉成 PDF；Mermaid 在這裡畫成 SVG 後交給後端。
 */
/* global st, td, $, C, toast, fail, busy, activeDoc, showMenu, ensureMermaid, isDark, errMsg */
'use strict';

function shareMessage(r) {
  if (r.status === 'delivered') return [r.result && r.result.message ? r.result.message : `已交給 ${r.receiver.name}`, 'success'];
  if (r.status === 'exported') return [`已存成交換檔 ${C.baseName(String(r.filePath || '').replace(/\\/g, '/'))}`, 'success'];
  if (r.status === 'no-receiver') return ['目前沒有可以接收的工具', 'warn'];
  if (r.status === 'cancelled') return ['已取消分享', 'info'];
  return [`分享失敗：${r.message || r.status}`, 'error'];
}

/** 目前文件尚未儲存時用編輯器的內容 */
const unsavedText = (d) => (d && d.kind === 'md' && d.dirty && d.editor ? d.editor.getText() : undefined);

/** Mermaid 原始碼 → SVG（列印用淺色主題；畫不出來的回傳 null，後端改放原始碼） */
async function mermaidSvgs(sources) {
  if (!sources.length) return [];
  const m = await ensureMermaid();
  const base = { startOnLoad: false, securityLevel: 'strict', fontFamily: 'sans-serif' };
  m.initialize({ ...base, theme: 'default' });
  const out = [];
  try {
    for (let i = 0; i < sources.length; i++) {
      const id = `mdbook-exp-${Date.now()}-${i}`;
      try { out.push((await m.render(id, sources[i])).svg); } catch {
        out.push(null);
        for (const x of [document.getElementById(id), document.getElementById(`d${id}`)]) if (x && !x.closest('#app')) x.remove();
      }
    }
  } finally {
    m.initialize({ ...base, fontFamily: 'inherit', theme: isDark() ? 'dark' : 'default' });
  }
  return out;
}

/**
 * 匯出 PDF。scope：book（依摘要順序的整本書）、dir（資料夾）、doc（一篇）
 */
async function exportPdf(scope, rel) {
  if (!st.bookId) return;
  const d = activeDoc();
  if (scope === 'doc' && !rel) { if (!d || d.kind !== 'md') { toast('請先開啟一篇 Markdown 文件', 'warn'); return; } rel = d.rel; }
  busy(scope === 'book' ? '正在組合整本書…' : '正在準備 PDF…');
  let prep;
  let svgs = [];
  try {
    prep = await td.invoke('export.prepare', st.bookId, { scope, rel, text: scope === 'doc' && d && d.rel === rel ? unsavedText(d) : undefined });
    if (!prep.canPdf) { toast('匯出 PDF 需要 ToolDock 1.7.0 以上', 'warn'); return; }
    if (prep.mermaid.length) { busy(`正在繪製 ${prep.mermaid.length} 張圖表…`); svgs = await mermaidSvgs(prep.mermaid); }
  } catch (err) { fail(err); return; } finally { busy(); }
  if (td.view && td.view.keepAlive) td.view.keepAlive(true);
  let r;
  try {
    r = await td.invoke('export.pdf', prep.job, svgs);
  } catch (err) { fail(err); return; } finally {
    if (td.view && td.view.keepAlive) td.view.keepAlive(st.tabs.some((t) => t.doc && t.doc.dirty));
  }
  if (r.status === 'cancelled' && !r.file) return;
  if (r.status !== 'done') { toast(`PDF 沒有產生：${r.message || r.status}`, 'error'); return; }
  const notes = [];
  if (prep.missing.length) notes.push(`${prep.missing.length} 篇無法讀取，已略過。`);
  if (r.blocked && r.blocked.length) notes.push(`${r.blocked.length} 個資源被擋下（例如網路圖片或書以外的圖片）。`);
  if (svgs.some((x) => x === null)) notes.push('有圖表畫不出來，改放原始碼。');
  const res = await td.dialog.message({
    type: notes.length ? 'warning' : 'info',
    message: `已匯出 PDF：${prep.docs} 篇、${r.pages || '?'} 頁`,
    detail: `${r.file}${notes.length ? `\n\n${notes.join('\n')}` : ''}`,
    buttons: ['開啟', '在資料夾中顯示', '關閉'],
    defaultId: 0,
    cancelId: 2,
  });
  if (res.response === 0) td.invoke('export.open', r.file).catch(fail);
  else if (res.response === 1) td.invoke('export.reveal', r.file).catch(fail);
}

async function shareDoc() {
  const d = activeDoc();
  if (!d || d.kind !== 'md') { toast('請先開啟一篇 Markdown 文件', 'warn'); return; }
  try { toast(...shareMessage(await td.invoke('share.text', st.bookId, d.rel, unsavedText(d)))); } catch (err) { fail(err); }
}

async function shareTable() {
  const d = activeDoc();
  if (!d || d.kind !== 'md') { toast('請先開啟一篇 Markdown 文件', 'warn'); return; }
  const text = unsavedText(d);
  let list;
  try { list = await td.invoke('share.tables', st.bookId, d.rel, text); } catch (err) { fail(err); return; }
  if (!list.length) { toast('這份文件沒有表格', 'warn'); return; }
  let index = 0;
  if (list.length > 1) {
    const shown = list.slice(0, 8);
    const r = await td.dialog.message({
      type: 'question',
      message: '要分享哪一張表格？',
      detail: list.length > 8 ? `文件中有 ${list.length} 張表格，這裡列出前 8 張。` : `文件中有 ${list.length} 張表格。`,
      buttons: [...shown.map((t) => `${t.name}（${t.rows} 筆）`), '取消'],
      cancelId: shown.length,
    });
    if (r.response >= shown.length) return;
    index = r.response;
  }
  try { toast(...shareMessage(await td.invoke('share.table', st.bookId, d.rel, index, text))); } catch (err) { fail(err); }
}

/** 工具列的 ⋯：匯出與分享 */
function showDocMenu(e) {
  const d = activeDoc();
  const md = !!d && d.kind === 'md';
  const dir = d ? C.dirOf(d.rel) : '';
  const items = [];
  if (md) items.push(['匯出這篇為 PDF…', () => exportPdf('doc', d.rel)]);
  if (dir) items.push([`匯出資料夾「${C.baseName(dir)}」為 PDF…`, () => exportPdf('dir', dir)]);
  items.push(['匯出整本書為 PDF…', () => exportPdf('book')]);
  if (md) items.push('-', ['分享這篇（Markdown）…', shareDoc], ['分享表格…', shareTable]);
  const r = e.currentTarget.getBoundingClientRect();
  showMenu(items, r.right - 220, r.bottom + 2);
  e.stopPropagation();
}

function bindExportShare() {
  $('#docMenuBtn').addEventListener('click', showDocMenu);
  td.on('ui:command', (data) => { if (data && data.cmd === 'exportBook') exportPdf('book'); });
}

window.MdExport = { bindExportShare, exportPdf, shareDoc, shareTable };
void errMsg;
