// @ts-check
'use strict';
/**
 * 整本書搜尋的後端入口：每本書一個 worker thread（search-worker.js），擴充主執行緒只轉送，
 * 建立索引不會延遲其他請求（讀檔、圖片）。worker 閒置 60 秒結束（結束前存檔），下次用到再啟動並載入存檔。
 * 環境不支援 worker_threads 時直接在這裡執行 SearchEngine。
 */
const path = require('path');

const IDLE_MS = 60 * 1000;

let Worker = null;
try { ({ Worker } = require('worker_threads')); } catch { Worker = null; }

class SearchService {
  /**
   * @param {{ bookId: string, root: string, dir: string, list: () => any[], onProgress: (p: object) => void, log: any }} o
   */
  constructor(o) {
    this.o = o;
    this.worker = null;
    this.inline = null;
    this.seq = 0;
    /** @type {Map<number, { resolve: Function, reject: Function }>} */
    this.pending = new Map();
    this.idle = null;
    this.needSync = true;
    this.syncTimer = null;
    this.progress = { done: 0, total: 0, ready: false };
    this.disposed = false;
  }

  start() {
    if (this.worker || this.inline) return;
    const data = { root: this.o.root, dir: this.o.dir };
    if (Worker) {
      try {
        const w = new Worker(path.join(__dirname, 'search-worker.js'), { workerData: data });
        w.on('message', (m) => this.onMessage(m));
        w.on('error', (err) => { this.o.log.warn(`搜尋 worker 錯誤：${err.message}`); this.failAll(err); this.worker = null; });
        w.on('exit', () => { if (this.worker === w) { this.worker = null; this.needSync = true; } this.failAll(new Error('搜尋已停止')); });
        w.unref();
        this.worker = w;
        this.needSync = true;
        return;
      } catch (err) {
        this.o.log.warn(`無法啟動搜尋 worker，改在後端直接執行：${err.message}`);
        Worker = null;
      }
    }
    const { SearchEngine } = require('./search-engine');
    this.inline = new SearchEngine({ ...data, progress: (p) => this.onProgress(p) });
    this.inlineLoaded = this.inline.load();
    this.needSync = true;
  }

  onMessage(m) {
    if (m.ev === 'progress') { this.onProgress(m.data); return; }
    const p = this.pending.get(m.id);
    if (!p) return;
    this.pending.delete(m.id);
    if (m.ok) p.resolve(m.result); else p.reject(new Error(m.error));
  }

  onProgress(p) {
    this.progress = p;
    this.o.onProgress(p);
  }

  failAll(err) {
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
  }

  /** @returns {Promise<any>} */
  async call(op, ...args) {
    if (this.disposed) throw new Error('這本書已關閉');
    this.start();
    clearTimeout(this.idle);
    try {
      if (this.needSync && op !== 'sync') { this.needSync = false; await this.raw('sync', this.o.list()); }
      return await this.raw(op, ...args);
    } finally {
      this.armIdle();
    }
  }

  raw(op, ...args) {
    if (this.inline) {
      const e = this.inline;
      return this.inlineLoaded.then(() => e[op](...args)).then(async (r) => { if (['sync', 'replaceApply', 'undo'].includes(op)) await e.save(); return r; });
    }
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      /** @type {any} */ (this.worker).postMessage({ id, op, args });
    });
  }

  armIdle() {
    clearTimeout(this.idle);
    if (this.pending.size) return;
    this.idle = setTimeout(() => this.stop().catch(() => {}), IDLE_MS);
  }

  /** 檔案有變動：稍後同步（worker 沒在執行時只記下，下次用到時同步） */
  touch() {
    if (!this.worker && !this.inline) { this.needSync = true; return; }
    clearTimeout(this.syncTimer);
    this.syncTimer = setTimeout(() => { this.needSync = false; this.call('sync', this.o.list()).catch(() => {}); }, 500);
  }

  /** 開書後在背景建立或更新索引 */
  build() {
    this.needSync = false;
    return this.call('sync', this.o.list());
  }

  async stop() {
    clearTimeout(this.idle);
    clearTimeout(this.syncTimer);
    if (this.worker) {
      const w = this.worker;
      try { await Promise.race([this.raw('save'), new Promise((r) => setTimeout(r, 5000))]); } catch { /* 忽略 */ }
      this.worker = null;
      this.needSync = true;
      await w.terminate();
    } else if (this.inline) {
      await this.inline.save().catch(() => {});
    }
  }

  async dispose() {
    this.disposed = true;
    await this.stop();
  }
}

module.exports = { SearchService };
