'use strict';
/**
 * 只用「會打包進 .tbx 的檔案」執行後端：.tbxignore 或 devDependencies 排除了後端需要的檔案時會失敗
 * （v1.0.0 的匯出 PDF 就是因為 highlight.js/lib/languages 被排除而失敗）。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { collect } = require('tooldock-cli/lib/pack');

const ROOT = path.join(__dirname, '..');

test('打包後的後端：載入全部模組、匯出 PDF 的 HTML、搜尋 worker', async () => {
  const dst = fs.mkdtempSync(path.join(os.tmpdir(), 'mdbook-pkg-'));
  for (const f of collect(ROOT)) {
    const to = path.join(dst, f.name);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(f.file, to);
  }
  const book = fs.mkdtempSync(path.join(os.tmpdir(), 'mdbook-pkgbook-'));
  fs.writeFileSync(path.join(book, 'a.md'), '# A\n\n```js\nconst a = 1;\n```\n\n```python\nprint(1)\n```\n\n$x^2$\n\n| a | b |\n|---|---|\n| 1 | 2 |\n');
  // 另一個 node 行程：module 解析只看得到打包的檔案（不會往上找到開發用的 node_modules）
  const script = `
    const path = require('path');
    const fs = require('fs');
    for (const f of fs.readdirSync(path.join(${JSON.stringify(dst)}, 'backend'))) if (f.endsWith('.js') && f !== 'search-worker.js') require(path.join(${JSON.stringify(dst)}, 'backend', f));
    const E = require(path.join(${JSON.stringify(dst)}, 'backend', 'export.js'));
    const { SearchEngine } = require(path.join(${JSON.stringify(dst)}, 'backend', 'search-engine.js'));
    (async () => {
      const root = ${JSON.stringify(book)};
      const r = await E.buildHtml({ root, name: 'b', meta: new Map(), files: new Map() }, ['a.md'], async (rel) => fs.readFileSync(path.join(root, rel), 'utf8'), { title: 't' });
      if (!/hljs language-javascript/.test(r.html) || !/hljs language-python/.test(r.html)) throw new Error('程式碼沒有上色');
      if (!/class="katex"/.test(r.html)) throw new Error('數學式沒有轉換');
      if (!/\\.hljs/.test(r.css)) throw new Error('沒有上色樣式');
      if (E.tables(fs.readFileSync(path.join(root, 'a.md'), 'utf8')).length !== 1) throw new Error('表格');
      const e = new SearchEngine({ root, dir: path.join(root, '.idx') });
      await e.sync([{ rel: 'a.md', mtimeMs: 1, size: 1 }]);
      if (!(await e.query('print')).items.length) throw new Error('搜尋');
      console.log('ok');
    })().catch((err) => { console.error(err); process.exit(1); });`;
  const out = execFileSync(process.execPath, ['-e', script], { cwd: dst, encoding: 'utf8' });
  assert.match(out, /ok/);
  fs.rmSync(dst, { recursive: true, force: true });
});
