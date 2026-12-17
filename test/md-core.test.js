'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../ui/md-core');
const MarkdownIt = require('markdown-it');
const R = require('../ui/md-render');

test('錨點：與 GitHub 相同，中文保留、重複加序號', () => {
  const s = C.slugger();
  assert.equal(s('安裝 `npm` 步驟'), '安裝-npm-步驟');
  assert.equal(s('Hello, World!'), 'hello-world');
  assert.equal(s('Hello World'), 'hello-world-1');
  assert.equal(s('Hello World'), 'hello-world-2');
  assert.equal(s('snake_case 與 C++'), 'snake_case-與-c');
});

test('預覽中標題的 id 與 extractMeta 的錨點一致', () => {
  const r = R.create(MarkdownIt);
  const text = '# 安裝 **重要** `npm`\n\n## [連結](x.md) 與 _強調_\n\n## 安裝 **重要** `npm`\n\nSetext 標題\n---\n';
  const ids = [...r.render(text).matchAll(/ id="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(ids, C.extractMeta(text).headings.map((h) => h.slug));
});

test('extractMeta：front matter、標題、簡介、略過程式碼區塊', () => {
  const m = C.extractMeta('---\ntitle: 前言\ndescription: 說明\ntags:\n  - a\n  - b\n---\n# 標題\n\n```\n# 不是標題\n```\n\n## 小節\n');
  assert.equal(m.title, '前言');
  assert.equal(m.desc, '說明');
  assert.deepEqual(m.tags, ['a', 'b']);
  assert.deepEqual(m.headings.map((h) => [h.level, h.text, h.line]), [[1, '標題', 8], [2, '小節', 14]]);
  const m2 = C.extractMeta('# 安裝\n\n![圖](a.png)\n\n這是**第一段**，\n第二行。\n\n第二段');
  assert.equal(m2.title, '安裝');
  assert.equal(m2.desc, '這是第一段，第二行。');
  assert.equal(C.extractMeta('沒有標題的文件').title, null);
});

test('resolveLink：相對路徑、錨點、跳出書、外部連結', () => {
  assert.deepEqual(C.resolveLink('guide/a.md', '../b/c%20d.md#系統'), { type: 'local', path: 'b/c d.md', hash: '系統', dir: false });
  assert.equal(C.resolveLink('a.md', '../x.md').type, 'outside');
  assert.equal(C.resolveLink('a/b.md', '/x/y.md').path, 'x/y.md');
  assert.equal(C.resolveLink('a.md', 'https://x.com').type, 'external');
  assert.equal(C.resolveLink('a.md', '#h').type, 'anchor');
  assert.equal(C.resolveLink('a.md', 'javascript:alert(1)').type, 'invalid');
  assert.equal(C.resolveLink('a.md', 'guide/').dir, true);
});

test('linkPath：保留中文，只編碼會打斷連結的字元', () => {
  assert.equal(C.linkPath('指南/my file (1).md'), '指南/my%20file%20%281%29.md');
  assert.equal(C.resolveLink('', C.linkPath('指南/my file (1).md')).path, '指南/my file (1).md');
});

test('自然排序與模糊比對', () => {
  assert.deepEqual(['10-b.md', '2-a.md', '1-c.md'].sort(C.naturalCompare), ['1-c.md', '2-a.md', '10-b.md']);
  assert.ok(C.fuzzyScore('guide/install.md', 'inst') > C.fuzzyScore('guide/intro-setup.md', 'inst'));
  assert.equal(C.fuzzyScore('abc.md', 'xyz'), -1);
});

test('分段轉換：只修改一段時其他段落的 key 不變', () => {
  const r = R.create(MarkdownIt);
  const lines = Array.from({ length: 600 }, (_, i) => `段落 ${i}\n`).join('\n');
  const a = r.renderChunks(lines);
  const b = r.renderChunks(lines.replace('段落 300', '段落 三百'));
  assert.ok(a.length > 3);
  assert.equal(a.length, b.length);
  const diff = a.filter((c, i) => c.key !== b[i].key).length;
  assert.equal(diff, 1);
  // 在開頭插入一行：只有第一段改變（其餘段落的 key 不含行號）
  const c = r.renderChunks(`新的一行\n\n${lines}`);
  assert.ok(c.filter((x) => !a.some((y) => y.key === x.key)).length <= 2);
});

test('預覽：HTML 當文字、本機圖片與連結標記、front matter 不顯示', () => {
  const r = R.create(MarkdownIt);
  const html = r.render('---\ntitle: x\n---\n<script>alert(1)</script>\n\n![a](img/a.png) [b](b.md) [c](https://c.com) [j](javascript:alert(1))');
  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('data-local="img/a.png"'));
  assert.ok(html.includes('data-href="b.md"'));
  assert.ok(html.includes('data-ext="1"'));
  assert.ok(!html.includes('title: x'));
  assert.ok(!html.includes('href="javascript:'));
});

test('標題中的 HTML 註解不算進標題與錨點', () => {
  const text = '# markdown-it <!-- omit in toc -->\n';
  assert.equal(C.extractMeta(text).title, 'markdown-it');
  const r = R.create(MarkdownIt);
  assert.match(r.render(text), /id="markdown-it"/);
});

test('純文字路徑：找出片段並對到書中的檔案', () => {
  const refs = C.findPathRefs('見 design/design.md、`rules.md`、http://x.com/a.md、file:///a/b.md、v1.2.md、a.md#標題、manifest.yaml');
  assert.deepEqual(refs.map((r) => r.path), ['design/design.md', 'rules.md', 'v1.2.md', 'a.md', 'manifest.yaml']); // yaml 是文字檔，也會連結
  assert.equal(refs[3].hash, '標題');
  const files = ['m/design/design.md', 'm/spec/rules.md', 'a/legacy.md', 'm/analysis/legacy.md', 'm/v/ev/1.png', 'm/v/report.md'];
  const set = new Set(files);
  const idx = C.buildNameIndex(files);
  const r = (from, p) => { const h = C.resolvePathRef(from, p, set, idx); return h && h.rel; };
  assert.equal(r('m/v/accept.md', 'design/design.md'), 'm/design/design.md');
  assert.equal(r('m/spec.md', 'rules.md'), 'm/spec/rules.md');
  assert.equal(r('m/spec.md', 'legacy.md'), 'm/analysis/legacy.md'); // 共同資料夾較多
  assert.equal(r('x.md', 'legacy.md'), null); // 無法判斷時不連結
  assert.equal(r('m/v/report.md', 'v/ev/1.png'), 'm/v/ev/1.png');
  assert.equal(r('m/v/report.md', '../spec/rules.md'), 'm/spec/rules.md');
  assert.equal(r('m/v/report.md', '../nope/rules.md'), null);
  assert.equal(r('a.md', 'SKILL.md'), null);
  assert.deepEqual(C.resolvePathRef('m/x.md', '見design.md', set, idx), { rel: 'm/design/design.md', trim: 1 });
});

test('file:/// 連結：在書中時換成書中的路徑，書外的不能開', () => {
  assert.deepEqual(C.resolveLink('m/a.md', 'file:///Users/u/book/m/spec/rules.md#x', '/Users/u/book'), { type: 'local', path: 'm/spec/rules.md', hash: 'x', dir: false });
  assert.equal(C.resolveLink('m/a.md', 'file:///Users/u/book/%E8%B3%87%E6%96%99/a.md', '/Users/u/book').path, '資料/a.md');
  assert.equal(C.resolveLink('m/a.md', 'file:///etc/passwd', '/Users/u/book').type, 'outside');
  assert.equal(C.resolveLink('m/a.md', 'file:///Users/u/book2/a.md', '/Users/u/book').type, 'outside');
  assert.equal(C.resolveLink('m/a.md', 'file:///Users/u/book/../x.md', '/Users/u/book').type, 'outside');
});

test('轉換：file:/// 連結保留、檔名不會被當成網址', () => {
  const r = R.create(MarkdownIt);
  const html = r.render('見 [rules.md](file:///Users/u/b/spec/rules.md)、rules.md、www.example.com、[x](javascript:alert(1))');
  assert.match(html, /<a href="file:\/\/\/Users\/u\/b\/spec\/rules.md" data-href=/);
  assert.doesNotMatch(html, /href="http:\/\/rules\.md"/);
  assert.match(html, /href="http:\/\/www\.example\.com"/);
  assert.doesNotMatch(html, /javascript:/i.test(html) ? /href="javascript/ : /$^/);
});

test('文字檔：種類與自動連結', () => {
  assert.equal(C.fileKind('a/e2e.log'), 'text');
  assert.equal(C.fileKind('junit/TEST-com.example.X.xml'), 'text');
  assert.equal(C.fileKind('Dockerfile'), 'text');
  assert.equal(C.fileKind('x.html'), 'other');
  const refs = C.findPathRefs('verification/evidence/WI-001/e2e.log、verification/evidence/WI-001/junit/TEST-com.example.survey.publicsurvey.PublicSurveyApiTest.xml、com.example.survey.config');
  assert.deepEqual(refs.map((r) => r.path), ['verification/evidence/WI-001/e2e.log', 'verification/evidence/WI-001/junit/TEST-com.example.survey.publicsurvey.PublicSurveyApiTest.xml']);
});
