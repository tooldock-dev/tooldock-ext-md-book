// @ts-check
'use strict';
/**
 * 搜尋 worker：一本書一個。訊息 { id, op, args } → { id, ok, result | error }；進度 { ev: 'progress', data }。
 * 索引存檔在每次更新後 2 秒內寫入，結束前也會寫入。
 */
const { parentPort, workerData } = require('worker_threads');
const { SearchEngine } = require('./search-engine');

const engine = new SearchEngine({
  root: workerData.root,
  dir: workerData.dir,
  progress: (data) => parentPort.postMessage({ ev: 'progress', data }),
});

let saveTimer = null;
const scheduleSave = () => {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => engine.save().catch(() => {}), 2000);
};

const loaded = engine.load();
let queue = Promise.resolve();

parentPort.on('message', (msg) => {
  // 依序處理（更新與查詢不交錯）
  queue = queue.then(async () => {
    await loaded;
    try {
      let result;
      if (msg.op === 'save') { clearTimeout(saveTimer); await engine.save(); result = true; } else {
        const fn = engine[msg.op];
        if (typeof fn !== 'function' || !['sync', 'query', 'replacePreview', 'replaceApply', 'undo', 'lastUndo'].includes(msg.op)) throw new Error(`未知的操作 ${msg.op}`);
        result = await fn.apply(engine, msg.args || []);
        if (msg.op === 'sync' || msg.op === 'replaceApply' || msg.op === 'undo') scheduleSave();
      }
      parentPort.postMessage({ id: msg.id, ok: true, result });
    } catch (err) {
      parentPort.postMessage({ id: msg.id, ok: false, error: (err && err.message) || String(err) });
    }
  });
});
