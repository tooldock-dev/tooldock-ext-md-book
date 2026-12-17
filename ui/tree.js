/**
 * 檔案樹：延遲展開（只讀展開的那一層）＋虛擬清單（只繪製看得到的列，固定列高）。
 * 2 萬個節點捲動也只有幾十個 DOM 元素（設計文件〈效能設計〉）。
 * 依賴：window.tooldock、window.MdCore
 */
(function () {
  'use strict';

  const ROW_H = 24;
  const OVERSCAN = 8;
  const ICON = { dir: '📁', dirOpen: '📂', md: '📄', image: '🖼', pdf: '📕', text: '📃', other: '·' };

  class FileTree {
    /**
     * @param {HTMLElement} el #tree
     * @param {{ list: (dir: string) => Promise<any[]>, onOpen: Function, onContext: Function, title?: (rel: string) => string }} opts
     */
    constructor(el, opts) {
      this.el = el;
      this.space = el.querySelector('.vspace');
      this.box = el.querySelector('.vrows');
      this.opts = opts;
      this.children = new Map(); // dir → 節點陣列
      this.loading = new Map(); // dir → Promise
      this.expanded = new Set(['']);
      this.rows = [];
      this.selected = null;
      this.focusIdx = -1;
      this.raf = 0;
      el.addEventListener('scroll', () => this.schedule(), { passive: true });
      new ResizeObserver(() => this.schedule()).observe(el);
      el.addEventListener('click', (e) => {
        const row = e.target.closest('.row');
        if (!row) return;
        const n = this.rows[Number(row.dataset.i)];
        if (!n) return;
        this.focusIdx = Number(row.dataset.i);
        if (n.dir) this.toggle(n.rel);
        else this.opts.onOpen(n, { newTab: e.metaKey || e.ctrlKey, alt: e.altKey });
        this.render();
      });
      el.addEventListener('auxclick', (e) => {
        if (e.button !== 1) return;
        const row = e.target.closest('.row');
        const n = row && this.rows[Number(row.dataset.i)];
        if (n && !n.dir) this.opts.onOpen(n, { newTab: true });
      });
      el.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        const row = e.target.closest('.row');
        const n = row ? this.rows[Number(row.dataset.i)] : null;
        this.opts.onContext(n, e);
      });
      el.addEventListener('keydown', (e) => this.onKey(e));
    }

    /** 換一本書：清除所有狀態 */
    reset(expanded) {
      this.children.clear();
      this.loading.clear();
      this.expanded = new Set(['', ...(expanded || [])]);
      this.rows = [];
      this.selected = null;
      this.focusIdx = -1;
      this.el.scrollTop = 0;
      return this.reloadAll();
    }

    /** 重新讀取所有已載入的資料夾（保留展開狀態） */
    async reloadAll() {
      const dirs = [...this.expanded];
      this.children.clear();
      await Promise.all(dirs.map((d) => this.load(d).catch(() => null)));
      this.rebuild();
    }

    /** 重新讀取指定的資料夾（只有已載入的才讀） */
    async reload(dirs) {
      const targets = [...new Set(dirs)].filter((d) => this.children.has(d));
      if (!targets.length) return;
      await Promise.all(targets.map((d) => this.load(d, true).catch(() => { this.children.delete(d); })));
      this.rebuild();
    }

    load(dir, force = false) {
      if (!force && this.children.has(dir)) return Promise.resolve(this.children.get(dir));
      if (!force && this.loading.has(dir)) return this.loading.get(dir);
      const p = this.opts.list(dir).then((list) => {
        this.children.set(dir, list);
        this.loading.delete(dir);
        return list;
      }, (err) => {
        this.loading.delete(dir);
        if (!dir) throw err;
        this.expanded.delete(dir);
        return [];
      });
      this.loading.set(dir, p);
      return p;
    }

    async toggle(dir, open) {
      const willOpen = open === undefined ? !this.expanded.has(dir) : open;
      if (willOpen) {
        this.expanded.add(dir);
        await this.load(dir);
      } else this.expanded.delete(dir);
      this.rebuild();
      if (this.opts.onExpand) this.opts.onExpand([...this.expanded]);
    }

    collapseAll() {
      this.expanded = new Set(['']);
      this.rebuild();
      if (this.opts.onExpand) this.opts.onExpand([]);
    }

    /** 展開到檔案所在的資料夾並選取、捲到看得到的位置 */
    async reveal(rel, { scroll = true } = {}) {
      this.selected = rel;
      const parts = rel.split('/');
      let changed = false;
      for (let i = 1; i < parts.length; i++) {
        const d = parts.slice(0, i).join('/');
        if (!this.expanded.has(d)) { this.expanded.add(d); changed = true; }
        await this.load(d);
      }
      this.rebuild();
      if (changed && this.opts.onExpand) this.opts.onExpand([...this.expanded]);
      const i = this.rows.findIndex((r) => r.rel === rel);
      if (i >= 0) {
        this.focusIdx = i;
        if (scroll) {
          const top = i * ROW_H;
          if (top < this.el.scrollTop || top + ROW_H > this.el.scrollTop + this.el.clientHeight) this.el.scrollTop = Math.max(0, top - this.el.clientHeight / 3);
        }
      }
      this.render();
    }

    select(rel) { this.selected = rel; this.render(); }

    /** 依展開狀態攤平成列 */
    rebuild() {
      const rows = [];
      const walk = (dir, depth) => {
        const list = this.children.get(dir);
        if (!list) return;
        for (const n of list) {
          rows.push({ ...n, depth, open: n.dir && this.expanded.has(n.rel) });
          if (n.dir && this.expanded.has(n.rel)) walk(n.rel, depth + 1);
        }
      };
      walk('', 0);
      this.rows = rows;
      this.space.style.height = `${rows.length * ROW_H}px`;
      this.render();
      if (this.opts.onRows) this.opts.onRows(rows.length);
    }

    /** 從隱藏恢復顯示後：清掉舊的列再依目前的捲動位置重畫（避免殘影） */
    repaint() {
      this.box.innerHTML = '';
      void this.el.offsetHeight;
      this.render();
    }

    schedule() {
      if (this.raf) return;
      this.raf = requestAnimationFrame(() => { this.raf = 0; this.render(); });
    }

    render() {
      const top = this.el.scrollTop;
      const h = this.el.clientHeight || 400;
      const first = Math.max(0, Math.floor(top / ROW_H) - OVERSCAN);
      const last = Math.min(this.rows.length, Math.ceil((top + h) / ROW_H) + OVERSCAN);
      const esc = window.tooldock.escape;
      let html = '';
      for (let i = first; i < last; i++) {
        const n = this.rows[i];
        const icon = n.dir ? (n.open ? ICON.dirOpen : ICON.dir) : ICON[n.kind] || ICON.other;
        const tw = n.dir ? (n.open ? '▾' : '▸') : '';
        const title = !n.dir && n.kind === 'md' && this.opts.title ? this.opts.title(n.rel) : '';
        const cls = `row${n.rel === this.selected ? ' sel' : ''}${i === this.focusIdx ? ' focus' : ''}${n.kind === 'other' ? ' dim' : ''}`;
        html += `<div class="${cls}" data-i="${i}" role="treeitem" style="top:${i * ROW_H}px;padding-left:${6 + n.depth * 14}px" title="${esc(n.rel)}${title ? `\n${esc(title)}` : ''}">`
          + `<span class="tw">${tw}</span><span class="ic">${icon}</span><span class="nm">${esc(n.name)}</span></div>`;
      }
      this.box.innerHTML = html;
    }

    onKey(e) {
      if (!this.rows.length) return;
      let i = this.focusIdx < 0 ? this.rows.findIndex((r) => r.rel === this.selected) : this.focusIdx;
      const n = this.rows[i];
      if (e.key === 'ArrowDown') i = Math.min(this.rows.length - 1, i + 1);
      else if (e.key === 'ArrowUp') i = Math.max(0, i - 1);
      else if (e.key === 'ArrowRight' && n && n.dir) { if (!n.open) this.toggle(n.rel, true); else i += 1; } else if (e.key === 'ArrowLeft' && n) {
        if (n.dir && n.open) this.toggle(n.rel, false);
        else { const parent = MdCore.dirOf(n.rel); const pi = this.rows.findIndex((r) => r.rel === parent); if (pi >= 0) i = pi; }
      } else if (e.key === 'Enter' && n) {
        if (n.dir) this.toggle(n.rel);
        else this.opts.onOpen(n, { newTab: e.metaKey || e.ctrlKey, alt: e.altKey });
      } else return;
      e.preventDefault();
      this.focusIdx = Math.max(0, i);
      const top = this.focusIdx * ROW_H;
      if (top < this.el.scrollTop) this.el.scrollTop = top;
      else if (top + ROW_H > this.el.scrollTop + this.el.clientHeight) this.el.scrollTop = top + ROW_H - this.el.clientHeight;
      this.render();
    }
  }

  window.FileTree = FileTree;
}());
