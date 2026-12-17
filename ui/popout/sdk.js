/**
 * 獨立視窗（瀏覽器）中的 window.tooldock：平台 SDK 的替代品。
 * 方法呼叫走本機服務的 /invoke，後端事件走 /events（Server-Sent Events），
 * 對話框、提示訊息在頁面中自己畫。由 backend/popout.js 以 /sdk/ui-sdk.js 提供。
 */
(function () {
  'use strict';
  const listeners = new Map();
  let lost = false;

  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  async function invoke(method, ...args) {
    let res;
    try {
      res = await fetch('/invoke', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-MDBook': '1' }, body: JSON.stringify({ method, args }) });
    } catch {
      showLost(true);
      throw new Error('與 ToolDock 的連線中斷');
    }
    if (res.status === 403) { showLost(true); throw new Error('連線已失效，請從 ToolDock 的 MD Book 重新開啟獨立視窗'); }
    const r = await res.json();
    if (!r.ok) throw new Error(r.e);
    return r.r;
  }

  /* ── 後端事件 ── */
  function connect() {
    const es = new EventSource('/events');
    es.onopen = () => showLost(false);
    es.onmessage = (m) => {
      let msg;
      try { msg = JSON.parse(m.data); } catch { return; }
      for (const f of listeners.get(msg.ev) || []) { try { f(msg.data); } catch (err) { console.error(err); } }
    };
    es.onerror = () => { if (es.readyState === EventSource.CLOSED) { showLost(true); setTimeout(connect, 3000); } else showLost(true); };
  }

  /* ── 連線中斷提示 ── */
  function showLost(on) {
    if (on === lost) return;
    lost = on;
    let el = document.getElementById('popoutLost');
    if (!el) {
      el = document.createElement('div');
      el.id = 'popoutLost';
      el.style.cssText = 'position:fixed;left:50%;top:10px;transform:translateX(-50%);z-index:400;padding:6px 14px;border-radius:6px;font:12px var(--font);background:var(--err,#c33);color:#fff;box-shadow:0 2px 10px rgba(0,0,0,.4)';
      el.textContent = '與 ToolDock 的連線中斷，重新連線中…（ToolDock 關閉時請從 MD Book 重新開啟獨立視窗）';
      document.body.append(el);
    }
    el.hidden = !on;
  }

  /* ── 提示訊息 ── */
  function toast(message, type = 'info') {
    let box = document.getElementById('popoutToasts');
    if (!box) {
      box = document.createElement('div');
      box.id = 'popoutToasts';
      box.style.cssText = 'position:fixed;right:14px;bottom:34px;z-index:400;display:flex;flex-direction:column;gap:6px;align-items:flex-end;pointer-events:none';
      document.body.append(box);
    }
    const colors = { success: 'var(--ok)', warn: 'var(--warn)', error: 'var(--err)', info: 'var(--accent)' };
    const t = document.createElement('div');
    t.style.cssText = `max-width:420px;padding:8px 12px;border-radius:6px;font:12.5px var(--font);color:var(--fg);background:var(--bg-elevated);border:1px solid var(--border);border-left:3px solid ${colors[type] || colors.info};box-shadow:0 4px 14px rgba(0,0,0,.35)`;
    t.textContent = String(message);
    box.append(t);
    setTimeout(() => t.remove(), type === 'error' ? 6000 : 3500);
    return Promise.resolve(true);
  }

  /* ── 對話框（回傳按下的按鈕序號，與 Electron 的 showMessageBox 相同） ── */
  function message(opts = {}) {
    return new Promise((resolve) => {
      const buttons = opts.buttons && opts.buttons.length ? opts.buttons : ['確定'];
      const cancelId = opts.cancelId != null ? opts.cancelId : buttons.length - 1;
      const wrap = document.createElement('div');
      wrap.style.cssText = 'position:fixed;inset:0;z-index:500;display:flex;align-items:flex-start;justify-content:center;padding-top:16vh;background:rgba(0,0,0,.35)';
      wrap.innerHTML = `<div role="dialog" aria-modal="true" style="min-width:320px;max-width:480px;padding:16px 18px;border-radius:8px;background:var(--bg-elevated);border:1px solid var(--border);box-shadow:0 10px 40px rgba(0,0,0,.5);font:13px var(--font);color:var(--fg)">
        <div style="font-weight:600;color:var(--fg-strong);margin-bottom:6px">${esc(opts.message)}</div>
        ${opts.detail ? `<div style="color:var(--fg-muted);white-space:pre-wrap;margin-bottom:12px">${esc(opts.detail)}</div>` : ''}
        <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:12px">${buttons.map((b, i) => `<button data-i="${i}" class="${i === (opts.defaultId || 0) ? '' : 'secondary'}">${esc(b)}</button>`).join('')}</div></div>`;
      const done = (i) => { wrap.remove(); document.removeEventListener('keydown', onKey, true); resolve({ response: i, checkboxChecked: false }); };
      const onKey = (e) => {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(cancelId); } else if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); done(opts.defaultId || 0); }
      };
      wrap.addEventListener('click', (e) => { const b = e.target.closest('[data-i]'); if (b) done(Number(b.dataset.i)); });
      document.addEventListener('keydown', onKey, true);
      document.body.append(wrap);
      const def = wrap.querySelector(`[data-i="${opts.defaultId || 0}"]`);
      if (def) def.focus();
    });
  }

  window.tooldock = {
    viewId: 'mdBook.main',
    extensionId: 'md-book',
    /** 在獨立視窗（瀏覽器）中執行 */
    popout: true,
    invoke,
    on(ev, f) {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(f);
      return () => { const a = listeners.get(ev) || []; const i = a.indexOf(f); if (i >= 0) a.splice(i, 1); };
    },
    dialog: {
      open: async () => ({ canceled: true, filePaths: [] }),
      save: async () => ({ canceled: true }),
      message,
    },
    toast,
    notify: async () => false,
    openView: async () => false,
    executeCommand: async () => null,
    shell: {
      openPath: async () => '',
      openExternal: (url) => invoke('popout.openExternal', url),
      showItemInFolder: async () => false,
    },
    settings: {
      get: () => invoke('popout.settings'),
      update: async () => ({}),
    },
    view: { restored: false, getState: async () => null, setState: async () => {}, keepAlive: async () => {} },
    escape: esc,
  };

  connect();
}());
