// @ts-check
'use strict';
/**
 * 獨立視窗（瀏覽器）：ToolDock 不讓擴充開新視窗，所以由後端在本機開一個只有本機能連的服務，
 * 用預設瀏覽器開啟完整的閱讀器（檔案樹、摘要、閱讀、分割畫面），可以拖到另一個螢幕全螢幕。
 *
 * 安全：
 * - 只聽 127.0.0.1；檢查 Host（擋 DNS rebinding）
 * - 第一次以網址中的隨機金鑰換成 HttpOnly、SameSite=Strict 的 cookie，之後每個請求都要有
 * - /invoke 必須帶自訂標頭（其他網站的跨來源請求會被 CORS 預檢擋下），而且只能呼叫畫面本來就能呼叫的方法
 * - 靜態檔只提供擴充資料夾中的 ui/ 與 node_modules/
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PREFERRED_PORT = 38517; // 固定的埠讓瀏覽器記得上次開的分頁（localStorage 以來源區分）；被佔用時改用隨機埠
const IDLE_CLOSE_MS = 60 * 1000; // 瀏覽器視窗全部關閉後多久停止服務

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.wasm': 'application/wasm', '.map': 'application/json',
  '.bcmap': 'application/octet-stream', '.pfb': 'application/octet-stream',
};

class PopoutServer {
  /**
   * @param {{ root: string, handlers: Map<string, Function>, extra: Record<string, Function>, log: any }} opts
   */
  constructor(opts) {
    this.root = opts.root;
    this.handlers = opts.handlers;
    this.extra = opts.extra;
    this.log = opts.log;
    this.token = crypto.randomBytes(24).toString('hex');
    /** @type {Set<http.ServerResponse>} */
    this.clients = new Set();
    this.server = null;
    this.port = 0;
    this.idleTimer = null;
    /** @type {Array<() => void>} */
    this.idleWaiters = [];
    this.everConnected = false;
  }

  get cookieName() { return `mdbook_${this.port}`; }

  async start() {
    if (this.server) return;
    const server = http.createServer((req, res) => {
      this.handle(req, res).catch((err) => {
        this.log.warn(`獨立視窗請求失敗：${err && err.message}`);
        if (!res.headersSent) send(res, 500, 'text/plain; charset=utf-8', '伺服器錯誤');
      });
    });
    const listen = (port) => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(undefined); });
    });
    try { await listen(PREFERRED_PORT); } catch { await listen(0); }
    const addr = server.address();
    this.port = typeof addr === 'object' && addr ? addr.port : 0;
    this.server = server;
    this.ping = setInterval(() => { for (const c of this.clients) c.write(': ping\n\n'); }, 25000);
    this.scheduleIdle();
    this.log.info(`獨立視窗服務：http://127.0.0.1:${this.port}`);
  }

  /** 開啟用的網址（含一次性換 cookie 的金鑰） */
  url(params = {}) {
    const q = new URLSearchParams({ k: this.token, ...params });
    return `http://127.0.0.1:${this.port}/open?${q}`;
  }

  /** 後端事件轉給所有瀏覽器視窗 */
  broadcast(event, data) {
    if (!this.clients.size) return;
    let msg;
    try { msg = `data: ${JSON.stringify({ ev: event, data })}\n\n`; } catch { return; }
    for (const c of this.clients) c.write(msg);
  }

  /** 瀏覽器視窗全部關閉（超過 IDLE_CLOSE_MS）時 resolve；ToolDock 畫面以進行中的呼叫等它，期間平台不會回收這個擴充 */
  whenIdle() {
    if (!this.server) return Promise.resolve(true);
    return new Promise((resolve) => this.idleWaiters.push(() => resolve(true)));
  }

  scheduleIdle() {
    clearTimeout(this.idleTimer);
    if (this.clients.size) return;
    this.idleTimer = setTimeout(() => this.close(), IDLE_CLOSE_MS);
  }

  close() {
    clearTimeout(this.idleTimer);
    clearInterval(this.ping);
    for (const c of this.clients) c.end();
    this.clients.clear();
    if (this.server) { this.server.close(); this.server = null; this.log.info('獨立視窗服務已停止'); }
    const w = this.idleWaiters;
    this.idleWaiters = [];
    for (const f of w) f();
  }

  authed(req) {
    const m = new RegExp(`(?:^|;\\s*)${this.cookieName}=([0-9a-f]+)`).exec(req.headers.cookie || '');
    return !!m && safeEqual(m[1], this.token);
  }

  /** @param {http.IncomingMessage} req @param {http.ServerResponse} res */
  async handle(req, res) {
    const host = String(req.headers.host || '');
    if (host !== `127.0.0.1:${this.port}` && host !== `localhost:${this.port}`) { send(res, 403, 'text/plain', 'forbidden'); return; }
    const u = new URL(req.url || '/', `http://${host}`);

    if (u.pathname === '/open' && req.method === 'GET') {
      if (!safeEqual(u.searchParams.get('k') || '', this.token)) { send(res, 403, 'text/plain; charset=utf-8', '連結已失效，請從 ToolDock 的 MD Book 重新開啟獨立視窗'); return; }
      u.searchParams.delete('k');
      res.writeHead(302, {
        'Set-Cookie': `${this.cookieName}=${this.token}; HttpOnly; SameSite=Strict; Path=/`,
        Location: `/ui/index.html?${u.searchParams}`,
        'Cache-Control': 'no-store',
      });
      res.end();
      return;
    }
    if (!this.authed(req)) { send(res, 403, 'text/plain; charset=utf-8', '請從 ToolDock 的 MD Book 開啟獨立視窗'); return; }

    if (u.pathname === '/invoke' && req.method === 'POST') { await this.invoke(req, res); return; }
    if (u.pathname === '/events' && req.method === 'GET') { this.events(req, res); return; }
    if (req.method !== 'GET') { send(res, 405, 'text/plain', 'method not allowed'); return; }

    // 平台 SDK 的替代品
    if (u.pathname === '/sdk/ui-sdk.js') { this.file(res, path.join(this.root, 'ui', 'popout', 'sdk.js')); return; }
    if (u.pathname === '/sdk/ui-base.css') { this.file(res, path.join(this.root, 'ui', 'popout', 'ui-base.css')); return; }
    let rel;
    try { rel = decodeURIComponent(u.pathname).replace(/^\/+/, ''); } catch { send(res, 400, 'text/plain', 'bad path'); return; }
    if (!/^(ui|node_modules)\//.test(rel)) { send(res, 404, 'text/plain', 'not found'); return; }
    const abs = path.resolve(this.root, rel);
    if (!abs.startsWith(path.join(this.root, 'ui') + path.sep) && !abs.startsWith(path.join(this.root, 'node_modules') + path.sep)) { send(res, 404, 'text/plain', 'not found'); return; }
    if (rel === 'ui/index.html') {
      const html = fs.readFileSync(abs, 'utf8').replace(/tooldock:\/\/sdk\//g, '/sdk/');
      send(res, 200, MIME['.html'], html);
      return;
    }
    this.file(res, abs);
  }

  file(res, abs) {
    fs.stat(abs, (err, st) => {
      if (err || !st.isFile()) { send(res, 404, 'text/plain', 'not found'); return; }
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream',
        'Content-Length': st.size,
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
      });
      fs.createReadStream(abs).pipe(res);
    });
  }

  async invoke(req, res) {
    if (req.headers['x-mdbook'] !== '1') { send(res, 403, 'text/plain', 'forbidden'); return; }
    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 64 * 1024 * 1024) { send(res, 413, 'text/plain', 'too large'); return; }
    }
    let msg;
    try { msg = JSON.parse(body); } catch { send(res, 400, 'text/plain', 'bad json'); return; }
    const method = String(msg && msg.method || '');
    const args = Array.isArray(msg && msg.args) ? msg.args : [];
    const fn = (Object.prototype.hasOwnProperty.call(this.extra, method) && this.extra[method]) || (method.startsWith('popout.') ? null : this.handlers.get(method));
    if (!fn) { json(res, { ok: false, e: `未知的方法 ${method}` }); return; }
    try {
      const r = await fn(...args);
      json(res, { ok: true, r: r === undefined ? null : r });
    } catch (err) {
      json(res, { ok: false, e: (err && err.message) || String(err) });
    }
  }

  events(req, res) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    res.write(': hello\n\n');
    this.clients.add(res);
    this.everConnected = true;
    clearTimeout(this.idleTimer);
    req.on('close', () => { this.clients.delete(res); this.scheduleIdle(); });
  }
}

function send(res, code, type, body) {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(body);
}

function json(res, obj) {
  send(res, 200, MIME['.json'], JSON.stringify(obj));
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

module.exports = { PopoutServer };
