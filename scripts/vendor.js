'use strict';
// 準備畫面要載入的第三方檔案（npm run vendor；升級套件後重新執行並提交 ui/vendor）：
// 1. markdown-it：tooldock-cli 打包時會排除任何一層的 dist/，所以複製一份到 ui/vendor
// 2. CodeMirror 6：以 esbuild 打包成 ES module（splitting：程式碼區塊的語言各自一個檔案，用到才載入）
// highlight.js、pdf.js 直接從 node_modules 載入（是 dependencies，會一起打包）
const fs = require('fs');
const path = require('path');

const out = path.join(__dirname, '..', 'ui', 'vendor');
fs.mkdirSync(out, { recursive: true });
for (const [from, to] of [
  ['markdown-it/dist/markdown-it.min.js', 'markdown-it.min.js'],
  ['markdown-it/LICENSE', 'markdown-it.LICENSE'],
]) {
  fs.copyFileSync(require.resolve(from), path.join(out, to));
  console.log(`${from} → ui/vendor/${to}`);
}

// Mermaid、KaTeX（M3，用到時才載入）：KaTeX 只複製 woff2 字型（現代 Chromium 只會用到 woff2）
for (const [from, to] of [
  ['mermaid/dist/mermaid.min.js', 'mermaid/mermaid.min.js'],
  ['mermaid/LICENSE', 'mermaid/LICENSE'],
  ['katex/dist/katex.min.js', 'katex/katex.min.js'],
  ['katex/dist/katex.min.css', 'katex/katex.min.css'],
  ['katex/LICENSE', 'katex/LICENSE'],
]) {
  const dst = path.join(out, to);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(path.join(__dirname, '..', 'node_modules', from), dst); // 套件的 exports 不一定開放這些路徑
  console.log(`${from} → ui/vendor/${to}`);
}
const kFonts = path.join(__dirname, '..', 'node_modules', 'katex', 'dist', 'fonts');
fs.mkdirSync(path.join(out, 'katex', 'fonts'), { recursive: true });
for (const f of fs.readdirSync(kFonts).filter((n) => n.endsWith('.woff2'))) fs.copyFileSync(path.join(kFonts, f), path.join(out, 'katex', 'fonts', f));

// highlight.js（後端匯出 PDF 用）：lib/common 打包成一個 CommonJS 檔，上色樣式複製一份
// （.tbxignore 排除了 highlight.js 的 lib/languages 與 styles，畫面只用 es/languages）
require('esbuild').buildSync({
  entryPoints: [path.join(__dirname, '..', 'node_modules', 'highlight.js', 'lib', 'common.js')],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  minify: true,
  outfile: path.join(out, 'hljs-common.js'),
  legalComments: 'none',
});
fs.copyFileSync(path.join(__dirname, '..', 'node_modules', 'highlight.js', 'styles', 'github.css'), path.join(out, 'hljs-github.css'));
console.log(`highlight.js/lib/common → ui/vendor/hljs-common.js ${(fs.statSync(path.join(out, 'hljs-common.js')).size / 1024).toFixed(0)} KB`);

const cmOut = path.join(out, 'cm');
fs.rmSync(cmOut, { recursive: true, force: true });
require('esbuild').buildSync({
  entryPoints: { codemirror: path.join(__dirname, 'cm-entry.js') },
  bundle: true,
  format: 'esm',
  splitting: true,
  minify: true,
  target: 'chrome120',
  outdir: cmOut,
  chunkNames: 'chunks/[name]-[hash]',
  legalComments: 'none',
});
fs.copyFileSync(path.join(path.dirname(require.resolve('@codemirror/view')), '..', 'LICENSE'), path.join(cmOut, 'LICENSE'));
const size = (d) => fs.readdirSync(d, { withFileTypes: true }).reduce((n, e) => n + (e.isDirectory() ? size(path.join(d, e.name)) : fs.statSync(path.join(d, e.name)).size), 0);
console.log(`CodeMirror → ui/vendor/cm/codemirror.js ${(fs.statSync(path.join(cmOut, 'codemirror.js')).size / 1024).toFixed(0)} KB（全部 ${(size(cmOut) / 1024).toFixed(0)} KB，含延遲載入的語言）`);
