// @ts-check
'use strict';
/**
 * MD Book：後端
 * 書的清單存在 ctx.storage；每本書的暫存（摘要、每篇資訊）存在 ctx.paths.data/books/<id>/。
 * 不常駐：用完由平台回收，重新啟動時讀暫存即可（設計文件〈效能設計〉）。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Book } = require('./book');
const { resolveIn, cleanRel } = require('./safe-path');
const { listDir } = require('./scan');
const files = require('./files');
const assets = require('./assets');
const { planRename } = require('./links');
const exporter = require('./export');
const C = require('../ui/md-core');

const { PopoutServer } = require('./popout');

const MAX_OPEN_BOOKS = 3;

/** @type {import('./popout').PopoutServer | null} */
let popout = null;

/** @typedef {{ id: string, root: string, name: string, lastFile?: string, openedAt?: number }} BookInfo */

/** @param {import('tooldock-types').ExtensionContext} ctx */
/** @type {Map<string, Book>} 已開啟的書（停用時寫入暫存） */
const open = new Map();

exports.activate = (ctx) => {
  /** 畫面可以呼叫的方法（獨立視窗的本機服務也用同一份） */
  const handlers = new Map();
  const handle = (name, fn) => { handlers.set(name, fn); ctx.ui.handle(name, fn); };
  /** 事件同時送給 ToolDock 畫面與獨立視窗 */
  const emit = (event, data) => { ctx.ui.emit(event, data); if (popout) popout.broadcast(event, data); };
  let settingsCache = null;
  const settings = () => {
    if (!settingsCache) {
      settingsCache = {};
      for (const k of ['mdBook.exclude', 'mdBook.useGitignore', 'mdBook.maxFiles', 'mdBook.summary.fileName', 'mdBook.summary.includeHeadings', 'mdBook.showOtherFiles']) {
        settingsCache[k] = ctx.settings.get(k);
      }
    }
    return settingsCache;
  };

  /** @returns {BookInfo[]} */
  const loadBooks = () => ctx.storage.get('books', []);
  /** @param {BookInfo[]} list */
  const saveBooks = (list) => { ctx.storage.set('books', list); emit('books:changed', { books: list, current: ctx.storage.get('current', null) }); };

  const bookId = (root) => crypto.createHash('sha1').update(process.platform === 'win32' ? root.toLowerCase() : root).digest('hex').slice(0, 12);

  /** 取得已開啟的書（沒開過就開啟並載入暫存） */
  async function getBook(id) {
    let b = open.get(id);
    if (b) { open.delete(id); open.set(id, b); return b; }
    const info = loadBooks().find((x) => x.id === id);
    if (!info) throw new Error('找不到這本書，可能已從清單移除');
    if (!fs.existsSync(info.root)) throw new Error(`資料夾不存在：${info.root}`);
    b = new Book(info, {
      dataDir: ctx.paths.data,
      settings,
      emit: (event, data) => emit(event, data),
      log: ctx.log,
    });
    open.set(id, b);
    while (open.size > MAX_OPEN_BOOKS) {
      const [oldId, old] = open.entries().next().value;
      open.delete(oldId);
      old.dispose().catch(() => {});
    }
    return b;
  }

  async function addBook(root) {
    let dir = root;
    if (!dir) {
      const r = await ctx.window.showOpenDialog({ title: '選擇要當成書的資料夾', properties: ['openDirectory'] });
      if (r.canceled || !r.filePaths.length) return null;
      dir = r.filePaths[0];
    }
    let real;
    try { real = fs.realpathSync.native(dir); } catch { throw new Error(`找不到資料夾：${dir}`); }
    if (!fs.statSync(real).isDirectory()) throw new Error('請選擇資料夾');
    const list = loadBooks();
    const id = bookId(real);
    let info = list.find((x) => x.id === id);
    if (!info) {
      info = { id, root: real, name: path.basename(real) || real, openedAt: Date.now() };
      list.push(info);
    }
    ctx.storage.set('current', id);
    saveBooks(list);
    return info;
  }

  const abs = (b, rel, opts) => resolveIn(b.root, rel, opts);
  /** 讀書中的文字檔（LF） */
  const readRel = (b) => async (rel) => {
    const d = await files.readText(abs(b, rel));
    if (d.tooLarge || d.binary) throw new Error('無法讀取');
    return d.text;
  };
  /** 結果中出現的文件標題 */
  const titlesFor = (b, rels) => {
    const out = {};
    for (const rel of rels) if (!(rel in out)) { const m = b.meta.get(rel); out[rel] = (m && m.title) || ''; }
    return out;
  };

  // ── 書的清單 ──
  handle('books.list', () => ({ books: loadBooks(), current: ctx.storage.get('current', null) }));
  handle('books.add', (root) => addBook(root));
  handle('books.remove', async (id) => {
    const b = open.get(id);
    if (b) { open.delete(id); await b.dispose(); await b.clearCache().catch(() => {}); } else {
      await fs.promises.rm(path.join(ctx.paths.data, 'books', String(id).replace(/[^a-f0-9]/g, '')), { recursive: true, force: true });
    }
    const list = loadBooks().filter((x) => x.id !== id);
    if (ctx.storage.get('current', null) === id) ctx.storage.set('current', list[0] ? list[0].id : null);
    saveBooks(list);
    return true;
  });
  handle('books.rename', (id, name) => {
    const n = String(name || '').trim();
    if (!n) throw new Error('名稱不可為空');
    const list = loadBooks();
    const info = list.find((x) => x.id === id);
    if (!info) throw new Error('找不到這本書');
    info.name = n;
    const b = open.get(id);
    if (b) { b.name = n; b.rebuildSummary(); b.scheduleSave(); }
    saveBooks(list);
    return true;
  });

  // ── 開書、摘要 ──
  handle('book.open', async (id) => {
    const b = await getBook(id);
    ctx.storage.set('current', id);
    const list = loadBooks();
    const info = list.find((x) => x.id === id);
    if (info) { info.openedAt = Date.now(); ctx.storage.set('books', list); }
    const snap = await b.open();
    return { ...snap, lastFile: info && info.lastFile, watching: b.watching };
  });
  handle('book.snapshot', async (id) => (await getBook(id)).snapshot());
  handle('book.refresh', async (id) => { const b = await getBook(id); await b.refresh(); return true; });
  handle('book.rebuild', async (id) => {
    const b = await getBook(id);
    await b.clearCache();
    await b.refresh();
    return b.snapshot();
  });
  handle('book.writeSummary', async (id) => (await getBook(id)).writeSummaryToBook());
  handle('book.setLast', (id, rel) => {
    const list = loadBooks();
    const info = list.find((x) => x.id === id);
    if (info && info.lastFile !== rel) { info.lastFile = rel; ctx.storage.set('books', list); }
    return true;
  });

  // ── 整本書搜尋與取代（worker thread） ──
  handle('search.status', async (id) => (await getBook(id)).search.progress);
  handle('search.query', async (id, q, opts) => {
    const b = await getBook(id);
    const r = await b.search.call('query', String(q || ''), opts || {});
    return { ...r, titles: titlesFor(b, [...(r.docs || []).map((x) => x.rel), ...(r.items || []).map((x) => x.rel)]) };
  });
  handle('search.replacePreview', async (id, o) => (await getBook(id)).search.call('replacePreview', o || {}));
  handle('search.replaceApply', async (id, items) => {
    const b = await getBook(id);
    const r = await b.search.call('replaceApply', Array.isArray(items) ? items : []);
    for (const rel of r.changed) await b.touched(rel).catch(() => {});
    emit('file:replaced', { bookId: id, files: r.changed });
    return r;
  });
  handle('search.lastUndo', async (id) => (await getBook(id)).search.call('lastUndo'));
  handle('search.undo', async (id) => {
    const b = await getBook(id);
    const r = await b.search.call('undo');
    for (const rel of r.changed) await b.touched(rel).catch(() => {});
    emit('file:replaced', { bookId: id, files: r.changed });
    return r;
  });

  // ── 反向連結、斷掉的連結 ──
  handle('links.backlinks', async (id, rel) => {
    const b = await getBook(id);
    await b.ready;
    const list = b.links().backlinks(cleanRel(rel)).slice(0, 200);
    // 每一處的那一行文字（讀檔，最多 50 篇）
    await Promise.all(list.slice(0, 50).map(async (g) => {
      try {
        const t = await files.readText(abs(b, g.from));
        const lines = (t.text || '').split('\n');
        g.texts = g.lines.slice(0, 5).map((n) => String(lines[n - 1] || '').trim().slice(0, 200));
      } catch { g.texts = []; }
    }));
    return { items: list, titles: titlesFor(b, list.map((g) => g.from)) };
  });
  handle('links.check', async (id) => {
    const b = await getBook(id);
    await b.ready;
    const t0 = Date.now();
    const r = b.links().check(b.meta, new Set(b.files.keys()));
    return { ...r, ms: Date.now() - t0, titles: titlesFor(b, r.broken.map((x) => x.from)) };
  });

  // ── 匯出 PDF（M3）：先組 HTML（Mermaid 交給畫面畫成 SVG），再交給 ctx.render.pdf ──
  const jobs = new Map();
  handle('export.prepare', async (id, o = {}) => {
    const b = await getBook(id);
    await b.ready;
    const scope = o.scope || 'book';
    const isMd = (rel) => C.fileKind(rel) === 'md';
    let rels;
    let title;
    if (scope === 'doc') {
      rels = [cleanRel(o.rel)];
      const m = b.meta.get(rels[0]);
      title = (m && m.title) || C.titleFromName(C.baseName(rels[0]));
    } else {
      const order = (b.summary.order || []).filter((rel) => b.meta.has(rel));
      const inOrder = new Set(order);
      const rest = [...b.meta.keys()].filter((rel) => !inOrder.has(rel)).sort(C.naturalCompare);
      rels = [...order, ...rest].filter(isMd);
      const summaryName = b.opts.summaryName;
      rels = rels.filter((rel) => rel !== summaryName);
      if (scope === 'dir' && o.rel) {
        const pre = `${cleanRel(o.rel)}/`;
        rels = rels.filter((rel) => rel.startsWith(pre));
        title = C.baseName(cleanRel(o.rel));
      } else title = b.name;
    }
    if (!rels.length) throw new Error('沒有可以匯出的 Markdown 文件');
    const read = readRel(b);
    const reader = scope === 'doc' && typeof o.text === 'string' ? async () => o.text : read;
    const r = await exporter.buildHtml(b, rels, reader, { title, cover: scope !== 'doc' });
    if (r.bytes > exporter.MAX_HTML) throw new Error(`內容太大（${(r.bytes / 1048576).toFixed(1)} MB，上限 10 MB），請改成匯出其中一個資料夾`);
    const job = crypto.randomBytes(8).toString('hex');
    jobs.set(job, { bookId: id, html: r.html, css: r.css, mermaid: r.mermaid, title, name: scope === 'doc' ? C.baseName(rels[0]).replace(/\.[^.]+$/, '') : title });
    while (jobs.size > 3) jobs.delete(jobs.keys().next().value);
    return { job, mermaid: r.mermaid, docs: r.docs, missing: r.missing, bytes: r.bytes, title, canPdf: !!ctx.render };
  });
  handle('export.pdf', async (job, svgs) => {
    const j = jobs.get(job);
    if (!j) throw new Error('匯出的工作已過期，請再試一次');
    if (!ctx.render) throw new Error('匯出 PDF 需要 ToolDock 1.7.0 以上');
    const b = await getBook(j.bookId);
    const safeName = String(j.name || 'book').replace(/[\\/:*?"<>|]/g, '_').slice(0, 100) || 'book';
    const lastDir = ctx.storage.get('exportDir', null);
    const dlg = await ctx.window.showSaveDialog({
      title: '匯出 PDF',
      defaultPath: path.join(lastDir && fs.existsSync(lastDir) ? lastDir : require('os').homedir(), `${safeName}.pdf`),
      filters: [{ name: 'PDF', extensions: ['pdf'] }],
    });
    if (dlg.canceled || !dlg.filePath) return { status: 'cancelled' };
    const output = /\.pdf$/i.test(dlg.filePath) ? dlg.filePath : `${dlg.filePath}.pdf`;
    ctx.storage.set('exportDir', path.dirname(output));
    const html = exporter.fillMermaid(j.html, j.mermaid, svgs);
    if (Buffer.byteLength(html) > exporter.MAX_HTML) throw new Error('加上圖表後內容超過 10 MB，請改成匯出其中一個資料夾');
    const size = ctx.settings.get('mdBook.pdf.pageSize') || 'A4';
    const r = await ctx.render.pdf({
      html,
      output,
      baseDir: b.root,
      title: j.title,
      stylesheet: 'document',
      css: j.css,
      page: { size, margin: 15 },
      footer: '{title}｜｜{page} / {pages}',
      outline: true,
      timeout: 300,
    });
    ctx.log.info(`匯出 PDF：${output}（${r.status}${r.pages ? `，${r.pages} 頁` : ''}${r.blocked.length ? `，擋下 ${r.blocked.length} 個資源` : ''}，${r.duration} ms）`);
    jobs.delete(job);
    return { ...r, file: output };
  });
  handle('export.reveal', (file) => {
    // 只允許剛匯出的 PDF
    if (typeof file !== 'string' || !/\.pdf$/i.test(file) || path.dirname(file) !== ctx.storage.get('exportDir', null)) throw new Error('不能開啟這個檔案');
    return ctx.shell.showItemInFolder(file);
  });
  handle('export.open', (file) => {
    if (typeof file !== 'string' || !/\.pdf$/i.test(file) || path.dirname(file) !== ctx.storage.get('exportDir', null)) throw new Error('不能開啟這個檔案');
    return ctx.shell.openPath(file);
  });

  // ── 分享（資料交換）──
  const shareText = async (b, rel, text) => {
    if (typeof text === 'string') return text;
    return readRel(b)(cleanRel(rel));
  };
  handle('share.info', () => ({ canShare: !!ctx.exchange, canPdf: !!ctx.render }));
  handle('share.text', async (id, rel, text) => {
    if (!ctx.exchange) throw new Error('分享需要 ToolDock 1.4.0 以上');
    const b = await getBook(id);
    const t = await shareText(b, rel, text);
    const m = b.meta.get(cleanRel(rel));
    const title = ((m && m.title) || C.titleFromName(C.baseName(rel))).slice(0, 200);
    const pkg = ctx.exchange.create('tooldock.text', { mime: 'text/markdown', text: t, filename: C.baseName(cleanRel(rel)) }, { title, description: `由 MD Book 分享（${b.name} › ${cleanRel(rel)}）`.slice(0, 2000) });
    return ctx.exchange.share(pkg);
  });
  handle('share.tables', async (id, rel, text) => {
    const b = await getBook(id);
    return exporter.tables(await shareText(b, rel, text)).map((t) => ({ name: t.name, line: t.line, columns: t.columns.length, rows: t.rows.length }));
  });
  handle('share.table', async (id, rel, index, text) => {
    if (!ctx.exchange) throw new Error('分享需要 ToolDock 1.4.0 以上');
    const b = await getBook(id);
    const t = exporter.tables(await shareText(b, rel, text))[index];
    if (!t) throw new Error('找不到這張表格');
    const pkg = ctx.exchange.create('tooldock.table', exporter.toTablePayload(t), { title: t.name.slice(0, 200), description: `由 MD Book 分享，共 ${t.rows.length} 筆、${t.columns.length} 個欄位` });
    return ctx.exchange.share(pkg, { preferReceiver: 'table-report' });
  });

  // ── 檔案樹 ──
  handle('tree.list', async (id, dir) => {
    const b = await getBook(id);
    const rel = cleanRel(dir || '');
    abs(b, rel);
    return listDir(b.root, rel, b.ignorer, { showOther: !!settings()['mdBook.showOtherFiles'] });
  });

  // ── 檔案 ──
  handle('file.read', async (id, rel) => {
    const b = await getBook(id);
    return files.readText(abs(b, rel));
  });
  handle('file.write', async (id, rel, text, opts) => {
    const b = await getBook(id);
    const r = await files.writeText(abs(b, rel, { mustExist: false }), text, opts || {});
    if (!r.conflict) b.touched(cleanRel(rel)).catch(() => {});
    return r;
  });
  handle('file.create', async (id, rel, kind) => {
    const b = await getBook(id);
    const r = cleanRel(rel);
    if (!r) throw new Error('請輸入名稱');
    const a = abs(b, r, { mustExist: false });
    if (kind === 'dir') await files.createDir(a);
    else await files.createFile(a, '');
    await b.touched(r);
    return r;
  });
  /** 重新命名前：會改寫幾個連結（讓畫面詢問） */
  handle('links.renamePlan', async (id, from, to) => {
    const b = await getBook(id);
    await b.ready;
    const plan = await planRename(b, cleanRel(from), cleanRel(to), readRel(b));
    return { links: plan.links, textRefs: plan.textRefs, files: plan.files.map((x) => ({ rel: x.rel, count: x.matches.length })) };
  });
  /**
   * 重新命名／移動。opts.updateLinks：一併改寫其他文件中指向它的連結（寫入前備份，可以用「復原上一次取代」還原連結）；
   * opts.skip：不要改寫的文件（畫面上有未儲存修改的文件）
   */
  handle('file.rename', async (id, from, to, opts = {}) => {
    const b = await getBook(id);
    const f = cleanRel(from);
    const t = cleanRel(to);
    if (!f || !t) throw new Error('名稱不可為空');
    let plan = null;
    if (opts.updateLinks) { await b.ready; plan = await planRename(b, f, t, readRel(b)); }
    await files.rename(abs(b, f), abs(b, t, { mustExist: false }));
    await b.touched(f);
    await b.touched(t);
    if (!plan || !plan.files.length) return { to: t, links: 0, files: 0, skipped: [] };
    const skip = new Set(opts.skip || []);
    const items = plan.files.filter((x) => !skip.has(x.rel)).map((x) => ({ rel: x.newRel, matches: x.matches }));
    const r = await b.search.call('replaceApply', items);
    for (const rel of r.changed) await b.touched(rel).catch(() => {});
    emit('file:replaced', { bookId: id, files: r.changed });
    return { to: t, links: r.replaced, files: r.files, skipped: [...plan.files.filter((x) => skip.has(x.rel)).map((x) => x.newRel), ...r.skipped.map((x) => x.rel)] };
  });
  handle('file.trash', async (id, rel) => {
    const b = await getBook(id);
    const r = cleanRel(rel);
    if (!r) throw new Error('不能刪除書的根目錄');
    await files.trash(abs(b, r));
    await b.touched(r);
    return true;
  });
  handle('file.reveal', async (id, rel) => { const b = await getBook(id); return ctx.shell.showItemInFolder(abs(b, rel)); });
  handle('file.openExternal', async (id, rel) => { const b = await getBook(id); return ctx.shell.openPath(abs(b, rel)); });
  handle('file.absPath', async (id, rel) => { const b = await getBook(id); return abs(b, rel, { mustExist: false }); });

  // ── 圖片、PDF ──
  handle('asset.image', async (id, rel) => { const b = await getBook(id); return assets.imageDataUrl(abs(b, rel)); });
  handle('asset.pdf', async (id, rel) => { const b = await getBook(id); return assets.readPdf(abs(b, rel)); });

  // ── 獨立視窗（瀏覽器） ──
  const SETTING_KEYS = Object.keys(require('../package.json').tooldock.contributes.configuration || {});
  handle('popout.open', async (params = {}) => {
    if (!popout) {
      popout = new PopoutServer({
        root: path.join(__dirname, '..'),
        handlers,
        log: ctx.log,
        extra: {
          // 瀏覽器中沒有平台 SDK：設定、開啟網址改由後端處理
          'popout.settings': () => Object.fromEntries(SETTING_KEYS.map((k) => [k, ctx.settings.get(k)])),
          'popout.openExternal': (url) => {
            if (!/^https?:\/\//i.test(String(url))) throw new Error('只能開啟 http(s) 網址');
            return ctx.shell.openExternal(String(url));
          },
        },
      });
    }
    await popout.start();
    const q = {};
    for (const k of ['book', 'rel']) if (params[k]) q[k] = String(params[k]);
    const url = popout.url(q);
    await ctx.shell.openExternal(url);
    return { port: popout.port };
  });
  // ToolDock 畫面開啟獨立視窗後呼叫並等待：瀏覽器視窗都關閉後才結束。這段期間有進行中的呼叫，平台不會回收這個擴充
  handle('popout.hold', async () => {
    if (!popout) return true;
    const p = popout;
    await p.whenIdle();
    if (popout === p && !p.server) popout = null;
    return true;
  });

  // ── 指令 ──
  const current = () => ctx.storage.get('current', null);
  ctx.subscriptions.push(
    ctx.commands.register('mdBook.open', () => ctx.window.openView('mdBook.main')),
    ctx.commands.register('mdBook.addBook', async () => {
      const info = await addBook();
      if (info) { await ctx.window.openView('mdBook.main'); emit('book:switch', { id: info.id }); }
    }),
    ctx.commands.register('mdBook.rebuild', async () => {
      const id = current();
      if (!id) { await ctx.window.toast('還沒有開啟任何書', 'warn'); return; }
      const b = await getBook(id);
      await b.clearCache();
      await b.refresh();
      await ctx.window.toast(`已重建「${b.name}」的摘要`, 'success');
    }),
    ctx.commands.register('mdBook.writeSummary', async () => {
      const id = current();
      if (!id) { await ctx.window.toast('還沒有開啟任何書', 'warn'); return; }
      const r = await (await getBook(id)).writeSummaryToBook();
      if (r.status === 'written') await ctx.window.toast(`已寫入 ${r.file}`, 'success');
      else await ctx.window.toast(`${r.file} 是手寫的摘要，沒有覆蓋`, 'warn');
    }),
    ctx.commands.register('mdBook.exportPdf', async () => { await ctx.window.openView('mdBook.main'); emit('ui:command', { cmd: 'exportBook' }); }),
    ctx.commands.register('mdBook.search', async () => { await ctx.window.openView('mdBook.main'); emit('ui:command', { cmd: 'search' }); }),
    ctx.commands.register('mdBook.checkLinks', async () => { await ctx.window.openView('mdBook.main'); emit('ui:command', { cmd: 'checkLinks' }); }),
    ctx.settings.onDidChange((key) => {
      if (!String(key).startsWith('mdBook.')) return;
      settingsCache = null;
      for (const b of open.values()) {
        if (/exclude|useGitignore|maxFiles/.test(key)) { b.makeIgnorer(); b.refresh().catch(() => {}); } else if (/summary/.test(key)) {
          if (b.rebuildSummary()) { b.scheduleSave(); emit('book:changed', { bookId: b.id, full: false, dirs: [], files: [], summaryChanged: true, snapshot: b.snapshot() }); }
        }
      }
      emit('settings:changed', { key });
    }),
  );
};

/** 停用（含自動回收）：把尚未寫入的暫存寫完 */
exports.deactivate = async () => {
  if (popout) { popout.close(); popout = null; }
  const list = [...open.values()];
  open.clear();
  await Promise.all(list.map((b) => b.dispose().catch(() => {})));
};
