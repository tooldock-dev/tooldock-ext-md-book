'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const http = require('http');
const { PopoutServer } = require('../backend/popout');

function req(port, p, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path: p, method, headers }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    r.on('error', reject);
    if (body) r.write(body);
    r.end();
  });
}

test('獨立視窗服務：金鑰換 cookie、Host、自訂標頭、方法與路徑限制', async () => {
  const handlers = new Map([['books.list', () => ({ books: [] })]]);
  const s = new PopoutServer({ root: path.join(__dirname, '..'), handlers, extra: { 'popout.settings': () => ({ a: 1 }) }, log: { info() {}, warn() {} } });
  await s.start();
  try {
    const port = s.port;
    const u = new URL(s.url({ book: 'b1', rel: 'a.md' }));
    assert.equal((await req(port, '/ui/index.html')).status, 403, '沒有 cookie');
    assert.equal((await req(port, `${u.pathname}${u.search}`, { headers: { Host: `evil.test:${port}` } })).status, 403, 'Host 不對');
    assert.equal((await req(port, '/open?k=00')).status, 403, '金鑰不對');
    const open = await req(port, `${u.pathname}${u.search}`);
    assert.equal(open.status, 302);
    assert.match(open.headers.location, /^\/ui\/index\.html\?book=b1&rel=a\.md$/);
    const cookie = String(open.headers['set-cookie']).split(';')[0];
    assert.match(String(open.headers['set-cookie']), /HttpOnly; SameSite=Strict/);
    const page = await req(port, '/ui/index.html', { headers: { Cookie: cookie } });
    assert.equal(page.status, 200);
    assert.match(page.body, /src="\/sdk\/ui-sdk\.js"/);
    assert.doesNotMatch(page.body, /tooldock:\/\//);
    const call = (method, extraHeaders = { 'X-MDBook': '1' }) => req(port, '/invoke', { method: 'POST', headers: { Cookie: cookie, ...extraHeaders }, body: JSON.stringify({ method, args: [] }) });
    assert.equal((await call('books.list', {})).status, 403, '沒有自訂標頭');
    assert.deepEqual(JSON.parse((await call('books.list')).body), { ok: true, r: { books: [] } });
    assert.deepEqual(JSON.parse((await call('popout.settings')).body), { ok: true, r: { a: 1 } });
    assert.equal(JSON.parse((await call('constructor')).body).ok, false);
    assert.equal(JSON.parse((await call('popout.open')).body).ok, false, '瀏覽器中不能再開獨立視窗');
    assert.equal((await req(port, '/backend/index.js', { headers: { Cookie: cookie } })).status, 404);
    assert.equal((await req(port, '/ui/%2e%2e/package.json', { headers: { Cookie: cookie } })).status, 404);
    assert.equal((await req(port, '/sdk/ui-sdk.js', { headers: { Cookie: cookie } })).status, 200);
  } finally {
    s.close();
  }
  assert.equal(await s.whenIdle(), true, '停止後 whenIdle 立即結束');
});
