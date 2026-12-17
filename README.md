# 📚 MD Book

ToolDock 擴充：把一個資料夾當成一本書來讀。

- **檔案樹**：延遲展開、虛擬清單（上萬個檔案也流暢），套用排除清單與 `.gitignore`，檔案變動自動更新；右鍵新增、重新命名、移到垃圾桶、複製連結
- **摘要**：由程式產生的一份 Markdown 入口文件，每篇都是連結（標題＋簡介），依資料夾分層；暫存在擴充資料夾，開書時立刻顯示。可以「存到書中」成為 `SUMMARY.md`；書中已有手寫的 `SUMMARY.md`（mdBook 格式）時照它的順序，並列出未列入的文件
- **閱讀**：標題錨點、程式碼上色、表格、待辦清單；文件中的圖片、PDF 卡片；連到其他 Markdown 在工具內開啟並捲到標題，有上一頁／下一頁；找不到的連結標上 ⚠；摘要順序的上一篇／下一篇
- **跳轉與返回**：點文件中的連結在目前分頁跳轉；上方位置列顯示「← 返回「上一篇標題」」與目前位置（書 › 資料夾 › 文件，點資料夾在檔案樹中展開）；返回時捲回原位置並閃一下剛才點的連結，跳到標題時標題也會閃一下
- **圖片彈出檢視**：點文件中的圖片或連到圖片的連結（含自動連結）以彈出視窗顯示，滾輪縮放、拖曳移動、雙擊切換符合視窗／實際大小、← → 切換文件中的其他圖片、Esc 關閉；⌘點擊改在分頁開啟
- **分割畫面**：◫ 按鈕把畫面分成左右兩邊看不同的文件；點哪一邊（頂端藍線），檔案樹、摘要、快速開啟就開到那一邊；⌥點連結或檔案直接開到右側；右側有自己的上一頁、同步捲動、⇄ 對調
- **文字檔**：`.log`、`.xml`、`.json`、`.yaml` 等文字檔在工具內唯讀顯示（行號、上色、自動換行），文件中的這類路徑也會自動連結
- **獨立視窗（雙螢幕）**：工具列的 ⧉ 用預設瀏覽器開啟完整的閱讀器（檔案樹、摘要、閱讀、編輯、分割畫面），可以拖到另一個螢幕並全螢幕（⌃⌘F）。ToolDock 目前不讓擴充開新視窗，所以由後端在本機開一個只有本機能連的服務（127.0.0.1，網址帶隨機金鑰換成 cookie）；檔案變動、存檔兩邊同步。瀏覽器視窗都關閉 60 秒後服務自動停止；ToolDock 關閉時獨立視窗會顯示連線中斷
- **全螢幕查看**：隱藏側欄與工具列，只留位置列與內容
- **自動連結**：開啟文件時掃描文字與行內程式碼，沒用連結格式寫的路徑（`design/design.md`、`evidence/a.png`、只寫檔名 `rules.md`）只要書中確實有這個檔案就變成連結（虛線底線）；只寫後半段時對到書中路徑結尾相同、離目前文件最近的檔案，對到好幾個無法判斷時不連結。`file:///絕對路徑` 的連結在書的資料夾內時直接在工具內開啟。可以在設定關閉
- **編輯**：CodeMirror 6（第一次編輯才載入），閱讀／分割／編輯三種模式、同步捲動、工具列、尋找取代（規則運算式、大小寫、整個字）、存檔時檢查外部修改
- **PDF、圖片**：在分頁中檢視，PDF 可以跳頁（`spec.pdf#page=3`）、縮放、搜尋文字
- **整本書搜尋（⇧⌘F）**：左側「搜尋」分頁。全文索引在後端 worker thread 背景建立（不影響閱讀），中文以二字詞比對可以直接搜尋，英文從字首比對；結果指到「哪一篇 › 哪一節 › 哪一行」並標示關鍵字，點了開啟、捲到那一行並標示。語法：`安裝 proxy`（同一節都要有）、`"安裝步驟"`（片語）、`-草稿`（排除）、`path:guide/`、`tag:api`、`/regex/`；索引建立完成前先逐檔比對
- **整本書取代**：搜尋分頁按 ⇄，列出每一處「原文 → 取代後」，可以逐處或整個檔案取消勾選；寫入時重新確認原文沒變（變了就略過並回報），保留 CRLF 與 BOM，寫入前備份，可以「復原上一次」（保留 10 次）；尚未儲存的文件直接改編輯器內容
- **反向連結**：文件底部列出「連到這裡的文件」與那一行（含文字中的路徑自動連結）
- **檢查整本書的連結**：書的選單或指令，列出找不到的檔案與錨點，點了跳到那一行
- **重新命名時更新連結**：檔案樹重新命名或移動檔案、資料夾時，列出其他文件中指向它的連結並詢問是否一併改寫（保留 `./`、`/`、`%20`、錨點、`file:///` 等原本的寫法；移動的文件自己的相對連結也會更新）；寫入前備份，可以在搜尋分頁「復原上一次」還原
- **Mermaid、數學式**：` ```mermaid ` 畫成圖（雙擊看原始碼）；`$E=mc^2$`、`$$…$$`、` ```math ` 用 KaTeX 排版。函式庫捲到時才載入；行內數學式採 pandoc 規則，`$5 或 $10`、`$HOME` 不會被當成數學式
- **匯出 PDF**：工具列 ⋯ 或書的選單，整本書（依摘要順序，含封面與目錄）、資料夾或一篇；每篇從新的一頁開始，書中文件之間的連結在 PDF 內可以點，PDF 書籤依標題產生；程式碼上色、數學式、Mermaid 圖都會印出（ToolDock 1.7.0 起）
- **分享**：工具列 ⋯ 把目前文件以 Markdown（`tooldock.text`）分享，或把文件中的表格交給報表產生器（`tooldock.table`）
- **大綱、快速開啟（⌘P）、文件中尋找（⌘F）**，重新開啟時還原分頁與位置

設計文件：[docs/design/2026-12-17-md-book.md](docs/design/2026-12-17-md-book.md)

| 快捷鍵 | 動作 |
|---|---|
| ⌘P | 快速開啟（檔名、標題模糊比對） |
| ⌘E | 切換閱讀／編輯 |
| ⌘\ | 分割模式 |
| ⌘F | 尋找（編輯時為 CodeMirror 的尋找取代） |
| ⇧⌘F | 搜尋與取代整本書 |
| ⌘S | 儲存 |
| ⌘[ ⌘]、⌥← ⌥→、滑鼠側鍵 | 上一頁／下一頁 |
| ⌘W | 關閉分頁 |
| ⌃⌘F、F11 | 全螢幕查看（Esc 離開） |
| ⌘⌥\ | 分割畫面（左右兩邊看不同文件） |
| ⌘B ⌘I ⌘K | 粗體、斜體、連結（編輯時） |

這個專案用 `create-tooldock-extension` 的 `view` 範本建立。

## 開發

需要先安裝 ToolDock 和 Node.js 18 以上。

| 指令 | 說明 |
|---|---|
| `npm run dev` | 以開發模式啟動 ToolDock 並載入這個擴充。存檔後會自動重新載入後端和畫面 |
| `npm run debug` | 同上，並開啟後端偵錯埠 `127.0.0.1:9229` |
| `npm run validate` | 檢查 manifest、檔案和相依套件 |
| `npm run pack` | 打包成 `dist/md-book-<版本>.tbx`，只含正式相依 |
| `npm run install-local` | 打包並安裝到本機的 ToolDock |
| `npm test` | 單元測試（摘要、錨點、連結解析、路徑安全、存檔、增量更新） |
| `npm run bench` | 效能量測（預設產生 3000 篇合成文件；`npm run bench -- <資料夾>` 量測指定的書） |
| `npm run vendor` | 升級 markdown-it 或 CodeMirror 後重新產生 `ui/vendor/`（需要提交） |

開發模式使用獨立的資料目錄（`ToolDock-ExtDev`），可以和平常使用的 ToolDock 同時開啟，互不干擾。如果想從乾淨的狀態開始，執行 `npm run dev -- --fresh`。

找不到 ToolDock 時，可以用 `--app` 參數或 `TOOLDOCK_PATH` 環境變數指定位置：

```bash
TOOLDOCK_PATH=/Applications/ToolDock.app npm run dev
```

## 偵錯

**後端**

- **VS Code**：按 F5 選「ToolDock：啟動並偵錯擴充」，就能在 `backend/` 設中斷點。擴充重新載入後，除錯器會自動重新連線。
- **其他工具**：執行 `npm run debug`，再到 Chrome 開啟 `chrome://inspect` 附加。
- **偵錯啟動流程**：要偵錯 `activate()` 本身時，執行 `npm run dev -- --inspect-brk`，擴充會停在第一行等待除錯器。

**畫面**：在 ToolDock 的分頁上按右鍵，選「檢查此畫面」，開發者工具會直接定位到這個擴充的畫面。

**日誌**：`ctx.log.*` 和 `console.log` 會顯示在 ToolDock 的輸出面板（`⇧⌘U`），也會顯示在執行 `npm run dev` 的終端機。

## 發佈

專案已附上 GitHub Actions 流程 `.github/workflows/release.yml`：推送 `v*` tag 後，會自動驗證、打包、簽章，並建立 GitHub Release。ToolDock 商店會從 Release 下載並驗證簽章。

**第一次設定（只需做一次）**

1. 產生簽章金鑰：

   ```bash
   npx tooldock-ext keygen
   ```

   私鑰會存到 `~/.tooldock/keys/tooldock-signing-key.pem`（權限 600），終端機會印出公鑰字串。請另外備份私鑰，**不要提交到 git**。

2. 把私鑰加入 GitHub repo 的 secret `TOOLDOCK_SIGNING_KEY`：

   ```bash
   gh secret set TOOLDOCK_SIGNING_KEY < ~/.tooldock/keys/tooldock-signing-key.pem
   ```

   也可以到 GitHub repo →「Settings → Secrets and variables → Actions」新增，內容貼上私鑰檔的全部文字（包含 `-----BEGIN PRIVATE KEY-----` 那兩行）。

3. 把公鑰字串提交到 ToolDock 商店索引。
4. 選用：把公鑰設為 repo variable `TOOLDOCK_PUBLIC_KEY`，CI 發佈前會再驗證一次，可以及早發現 secret 設錯：

   ```bash
   gh variable set TOOLDOCK_PUBLIC_KEY --body "<公鑰字串>"
   ```

**每次發佈**

```bash
npm version patch        # 或 minor / major；會更新 package.json 並建立 v<版本> tag
git push --follow-tags
```

tag 必須是 `v` 加上 `package.json` 的版本（例如 `v0.2.0`），不一致時 CI 會失敗。`package-lock.json` 必須提交，CI 使用 `npm ci` 安裝。

Release 會附上三個檔案：

| 檔案 | 內容 |
|---|---|
| `md-book-<版本>.tbx` | 擴充套件 |
| `md-book-<版本>.tbx.sha256` | `.tbx` 的 SHA-256 |
| `md-book-<版本>.tbx.sig` | Ed25519 簽章 |

沒有設定 `TOOLDOCK_SIGNING_KEY` 時，CI 仍會發佈 `.tbx` 和 `.sha256`，但會顯示「未簽章，商店不會收錄」的警告。

**在本機簽章與驗證**

```bash
npx tooldock-ext pack --sign --key ~/.tooldock/keys/tooldock-signing-key.pem
npx tooldock-ext verify dist/md-book-<版本>.tbx --public-key <公鑰字串>
```

## 專案結構

```
backend/index.js      ctx.ui.handle 與指令
backend/book.js       一本書：走訪、暫存、增量更新、檔案監看、摘要
backend/summary.js    摘要 Markdown 的產生（純函式）
backend/scan.js       走訪資料夾、檔案樹的一層
backend/safe-path.js  所有路徑都經過這裡：必須在書的資料夾內
backend/files.js      讀寫（保留換行與 BOM、衝突檢查）、垃圾桶
backend/assets.js     圖片 data: URL、PDF
backend/search.js     全文索引的 worker 管理（閒置 60 秒結束）；search-worker.js 在 worker 中執行
backend/search-engine.js  倒排索引（區段為單位）、查詢、整本書取代與復原
backend/links.js      連結圖：反向連結、斷掉的連結
backend/popout.js     獨立視窗（瀏覽器）的本機服務
backend/export.js     匯出 PDF 的 HTML 組成、分享用的表格擷取
ui/md-core.js         前後端共用：錨點、標題與簡介擷取、連結解析
ui/search-core.js     前後端共用：斷詞、查詢語法、區段切分、連結擷取、取代比對
ui/search-panel.js    搜尋分頁、取代預覽、斷掉的連結、反向連結
ui/export-share.js    匯出 PDF、分享（工具列 ⋯）
ui/md-render.js       Markdown 轉換（分段、增量）
ui/app.js             畫面主程式；tree.js 檔案樹；editor.js CodeMirror；pdf-view.js PDF
ui/vendor/            markdown-it、CodeMirror 打包、Mermaid、KaTeX（npm run vendor 產生）
scripts/              vendor.js、bench.js、cm-entry.js
```

## 加入函式庫

```bash
npm install <套件>
```

用 `npm install` 安裝的套件會列在 `dependencies`，打包時一起帶走，ToolDock 平台不需要更新。`devDependencies` 不會被打包。

API 型別定義在 `node_modules/tooldock-types/index.d.ts`。編輯器裡的自動完成和型別檢查已經透過 `jsconfig.json` 設定好了。
