# Phase 0-b spike：分頁音訊 → offscreen → 本機 STT

目的：用最少步驟驗證最高風險的一條線。這裡沒有另外的 spike 程式 —— 直接用 `src/background`、`src/offscreen` 的膠水層，狀態與辨識結果會印在 console。

```
點圖示開 popup → 按「開始」（popup 取 stream ID）→ background → offscreen getUserMedia → AudioWorklet
      → 重取樣 16kHz → 100ms 幀 → WebSocket（s16le）→ 本機伺服器 → console
                                   └→ 同時接回 destination，分頁聲音照常聽見
```

自動化測試已涵蓋：重取樣、切幀、背壓、狀態機、`TabAudioSource`（假 Web Audio）、WebSocket 協定（假 server、真 socket）、offscreen/background 膠水邏輯。**自動化測試無法驗證的是下面這份清單，必須在真實 Chrome 手動做。**

## 步驟

```powershell
cd realtime-note-agent
npm install
npm run build          # 產生 dist/
```

1. **先不用 GPU，驗證音訊這一段**：開一個終端機執行 `npm run fake-server`
   （假 server：不辨識，只回報「聽到幾秒、音量是 audible 還是 SILENT」）。
   確認音訊鏈通了之後，再關掉它改跑真的 `tools\whisper-server\start.ps1`（同樣是 8000 埠）。
2. Chrome 開 `chrome://extensions` → 右上角開「開發人員模式」→「載入未封裝項目」→ 選 `realtime-note-agent\dist`。
3. 開一個有聲音的影片分頁（YouTube 與另一個非 YouTube 影片網站各測一次），**點工具列的擴充功能圖示，在跳出的小視窗按「開始」**（影片語言保持「自動偵測」、翻譯成「繁體中文」）。
4. 看 log：
   - `chrome://extensions` → 此擴充功能 →「Service Worker」連結 → Console（`[note-agent] [final] …`）
   - 同一頁的「檢查檢視畫面」→ `offscreen.html`（音訊與 WebSocket 的錯誤會出現在這裡）

## 驗證清單（把結果記到 `docs/decisions.md`）

| # | 項目 | 預期 | 結果 |
|---|---|---|---|
| 1 | 點圖示後徽章 | `…` → `ON`（綠） | |
| 2 | **分頁聲音仍可聽見** | 有聲音，音量與擷取前相同 | |
| 3 | fake server 的行 | `level: audible`；暫停影片時變 `SILENT` | |
| 4 | 真 server 辨識（英/日/中各一段） | console 有 `[partial]` 與 `[final]` | |
| 5 | 再點一次圖示 | 徽章清除、console 印出 session 結束與句數 | |
| 6 | 停止後立刻再開始 | 正常，不報「active stream」 | |
| 7 | 連點兩次圖示 | 不報錯、不留下殘影 session | |
| 8 | 擷取中關閉分頁 | 自動停止，offscreen 關閉 | |
| 9 | 擷取中分頁導覽（換網址、YouTube 切下一支影片） | 記錄擷取是否持續（**未知，實測後填**） | |
| 10 | 擷取中暫停影片 | 不產生垃圾字幕；記錄時間軸是否仍連續（影響 `tCaptureMs`） | |
| 11 | 在 `chrome://extensions` 等內建頁點圖示 | 徽章 `ERR`，log 為 `no-permission` | |
| 12 | server 沒開時點圖示 | 音訊正常、徽章 `STT`，log 顯示「請先啟動 whisper-server」 | |
| 13 | 受 DRM 保護的串流（Netflix 等） | 記錄是否擷取不到或靜音（已知限制，不承諾） | |
| 14 | 擷取中 service worker 被 Chrome 休眠 | 記錄擷取是否持續（offscreen 內的擷取不依賴 SW） | |

## 影片時鐘驗證（契約請求 1，方案 A）

重新 `npm run build`、在 `chrome://extensions` 按重新載入後，擷取中到 service worker Console 操作：

| # | 項目 | 預期 | 結果 |
|---|---|---|---|
| 15 | 點圖示後 Console | 出現「影片時鐘開始回報：擷取開始時影片時間約 N 秒」，N 約等於你開始時影片播放到的秒數 | |
| 16 | 正常播放 5 秒後輸入 `__noteAgent.videoTimeAt(5000)` | 約為 N + 5 | |
| 17 | 暫停 10 秒再播放，輸入 `__noteAgent.videoTimeAt(<暫停期間的擷取毫秒>)` | 停在暫停那一刻的影片秒數，不隨擷取時間前進 | |
| 18 | 拖曳進度條跳到別處，查跳之後的時間 | 對應新位置，跳之前的時間不被拉歪 | |
| 19 | 2 倍速播放 | 影片時間約為擷取時間的 2 倍速前進 | |
| 20 | 在沒有影片的頁面（如首頁、文章）開始擷取 | 沒有回報、`videoTimeAt` 回傳 `undefined`，不報錯 | |
| 21 | 影片在 iframe 內的網站 | 有回報（`allFrames`）；記錄是否有交錯問題 | |

## 翻譯驗證（Track C）

**先做一次性設定**：`docs/ollama.md` 的 `OLLAMA_ORIGINS`，否則一定是 403。重新 build、重新載入擴充功能、重開 service worker Console 後：

| # | 項目 | 預期 | 結果 |
|---|---|---|---|
| 22 | 未設 `OLLAMA_ORIGINS` 就開始擷取 | Console 出現 `[錯誤:translate] Ollama 拒絕了擴充功能的連線（403）…OLLAMA_ORIGINS`，擷取與辨識不受影響 | |
| 23 | 設好後，用有英文語音的影片擷取（需真 whisper-server，假 server 沒有真實文字可翻） | Console 出現 `[final] …` 後約 1 秒出現 `[翻譯] 原文  →  譯文` | |
| 24 | 停止擷取 | 印出「翻譯延遲（final → 譯文）：共 N 句，p50 … ms，p95 … ms」 | |
| 25 | 播放期間把 Ollama 結束 | `[翻譯失敗，只顯示原文]` 與一次 `[錯誤:translate]`，之後不會每句都刷錯誤；重開 Ollama 後約 10 秒內自動恢復 | |
| 26 | 日文語音影片 | 譯文是繁體中文，不是另一句日文 | |
| 27 | 第一句譯文是否特別慢 | 預熱應已完成；若第一句慢 10 秒以上，記錄模型是否被卸載 | |

## 筆記驗證（Track D）

重新 build、重新載入擴充功能、重開 service worker Console。需要真 whisper-server 與 Ollama 才有真實內容。

| # | 項目 | 預期 | 結果 |
|---|---|---|---|
| 28 | 擷取一段英文影片（>1 分鐘）後停止，在 Console 執行 `await __noteAgent.requestNotes('B1')` | 印出 `[筆記] 開始…`，之後 `[筆記] 完成：N 項（…）`；沒有紅字 | |
| 29 | `copy(__noteAgent.lastNotes.markdown)` 後貼到 Obsidian | frontmatter 正確、三個段落、每項有原句與 `[mm:ss]` | |
| 30 | 在 YouTube 影片上，點筆記裡的 `[mm:ss]` 連結 | 跳到那句話的位置（暫停/拖曳過的影片也要對） | |
| 31 | 非 YouTube 網站的影片 | 只有 `[mm:ss]` 文字，沒有連結 | |
| 32 | `await __knownWords.markKnown('en', 'latency')` 後再產生一次筆記 | `latency` 不再出現；報告中 `已掌握 1` | |
| 33 | 重新載入擴充功能後 `await __knownWords.list()` | 剛才標記的詞還在（IndexedDB 持久化） | |
| 34 | 沒設 `OLLAMA_ORIGINS` / 關掉 Ollama 時產生筆記 | `[錯誤:notes]` 帶可操作的訊息，不是空筆記 | |
| 35 | 日文影片 | 讀音只出現在含漢字的詞；難度標籤是 N5–N1（4b 可能全標 N3，已知） | |

假 server（`npm run fake-server`）只回報音量，句子是 `[fake server] heard audio …`，翻譯它沒有意義；要驗證翻譯請用真 whisper-server。

## 目前的限制（刻意的）

- 一次只擷取一個分頁；改點另一個分頁會先停掉前一個。
- 逐字稿在擷取**結束**時存進 IndexedDB 歷史紀錄；擷取中途瀏覽器崩潰會丟掉那一次（見下方歷史紀錄一節）。
- 影片語言、翻譯語言、模式、字幕開關由 popup 設定；STT 引擎、Gemini 金鑰等進階設定仍只能在 SW Console 改：
  `chrome.storage.local.set({ sttProvider: 'gemini-live', geminiApiKey: '…' })`（金鑰只存 `chrome.storage.local`）。
- 沒有 options 頁與 side panel。

> **完整的實測順序與通過標準**見 [`docs/chrome-test-checklist.md`](../docs/chrome-test-checklist.md)。

## 設定面板（popup）檢查清單

改成「點圖示 → 小視窗 → 按開始」之後的新項目。**尚未在真實 Chrome 驗證**，最重要的是 #P1：從 popup 取得的音訊串流會不會被 Chrome 擋下。

| # | 步驟 | 預期 | 結果 |
|---|---|---|---|
| P1 | 在 YouTube 分頁點圖示 → 按「開始」 | 徽章 `…` → `ON`，**分頁聲音仍聽得到**，Console 有辨識結果 | |
| P2 | P1 失敗時看 popup Console（對 popup 按右鍵 → 檢查） | 若有「popup 取得 streamId 失敗，改由 service worker 取得」，代表退回 service worker 路徑；仍失敗就要改用側邊欄 | |
| P3 | 影片語言選「日文」、翻譯成「繁體中文」→ 開始 | Console 的 session 顯示 sourceLang=ja、targetLang=zh | |
| P4 | 影片語言與翻譯語言選成一樣 | 出現黃色提示，「開始」按鈕變灰 | |
| P5 | 擷取中關掉 popup 再打開 | 按鈕顯示「停止」，語言選單鎖住 | |
| P6 | 按「停止」 | 徽章清除，Console 印出摘要 | |
| P7 | 「先錄後處理」選項 | 可以選；提示寫明需先執行 start-offline.ps1（完整驗證見下方 R1–R9） | |
| P8 | 關閉瀏覽器再開，打開 popup | 上次選的語言還在 | |

## 「先錄後處理」模式檢查清單（尚未在真實 Chrome 驗證）

前置：`tools\whisper-server\start-offline.ps1` 已啟動（看到 Uvicorn running on http://localhost:8002）；Ollama 在跑；`npm run build` 後重新載入擴充功能。

| # | 步驟 | 預期 | 結果 |
|---|---|---|---|
| R1 | popup 選「先錄後處理」、影片語言「日文」，按開始 | 徽章 `ON`，popup 顯示「錄音中。按『停止』後才會辨識與翻譯」；分頁聲音仍聽得到 | |
| R2 | 錄音中看 service worker Console | **沒有** `[final]`／`[partial]`（錄音期間不辨識） | |
| R3 | 服務沒開就按開始 | 徽章 `ERR`，Console 有「無法連線到離線辨識服務…start-offline.ps1」 | |
| R4 | 看約 1–2 分鐘後按「停止」 | popup 變「處理中…」，顯示「辨識中 N%」；Console 陸續出現 `[final]` 與 `[翻譯]` | |
| R5 | 處理中把 popup 關掉再打開 | 仍顯示「處理中…」與最新進度 | |
| R6 | 處理完成 | 徽章清除，Console 印出 session 結束與句數；`await __noteAgent.requestNotes('N3')` 可用 | |
| R7 | 錄音中暫停影片再繼續、拖曳進度條 | 結束後 `__noteAgent.videoTimeAt(...)` 對得上（影片時鐘照常記錄） | |
| R8 | 處理中（長時間）service worker 不被回收 | 結果持續出現，沒有中途停掉 | |
| R9 | 錄音超過 10 分鐘的影片 | 記憶體正常，停止後可辨識 | |

## 字幕覆蓋層檢查清單（尚未在真實 Chrome 驗證）

用假頁面在瀏覽器驗證過：即時顯示、補譯文、忽略其他 session、字幕軌依影片時間顯示／隱藏、重複注入只留一個。**真實 Chrome 要驗的是注入與跨 frame 行為。**

| # | 步驟 | 預期 | 結果 |
|---|---|---|---|
| S1 | 即時模式、YouTube 英文影片開始 | 影片底部出現字幕：先出現英文原文（小字），約 1 秒後上方補上粗體繁中 | |
| S2 | popup 取消勾選「在影片上顯示字幕」再開始 | 畫面上沒有字幕；Console 仍有 `[翻譯]` | |
| S3 | 全螢幕 | 字幕仍在影片上（YouTube 全螢幕的是播放器容器） | |
| S4 | 停止後，把影片拖回開頭重看 | Console 印「字幕軌已送到分頁：N 條」；重看時字幕依影片時間出現 | |
| S5 | 重看時暫停、拖曳進度條 | 字幕跟著影片時間走（拖到沒有字幕的地方就消失） | |
| S6 | 先錄後處理：處理完成後重看 | 同 S4；錄音期間與處理期間畫面上**不會**閃過字幕 | |
| S7 | 內嵌影片（iframe 內的播放器） | 字幕出現在 iframe 的影片上（只有含影片的 frame 會顯示） | |
| S8 | 純音訊頁面（沒有 `<video>`） | 沒有字幕（已知限制）；結果仍在 Console | |
| S9 | 影片寬度很小／很大 | 字級 14–40px 之間自動調整 | |

## 歷史紀錄（自動存檔）檢查清單（尚未在真實 Chrome 驗證）

用假的 chrome API + 真的 IndexedDB 在瀏覽器驗證過：列表、SRT／文字匯出內容、網址不符提示、刪除二次確認。**真實 Chrome 要驗的是 service worker 端的存檔與重啟後的行為。**

| # | 步驟 | 預期 | 結果 |
|---|---|---|---|
| H1 | 擷取一段影片後停止 | Console 印「已存進歷史紀錄：N 句」；popup 展開「歷史紀錄」看得到這筆（標題、時間、語言、句數） | |
| H2 | 再開始、再停止一次（模擬誤按） | 歷史紀錄有兩筆，舊的還在 | |
| H3 | 在 `chrome://extensions` 對擴充功能按 service worker 的「停用再啟用」（或等它休眠），再開 popup | 歷史紀錄還在（IndexedDB 持久） | |
| H4 | 對一筆按「載入字幕」，回到那支影片拖回開頭重看 | 字幕依影片時間出現；網址不同時 popup 有提醒 | |
| H5 | 按「SRT」，把下載的檔案載入播放器（例如 VLC） | 字幕時間對得上影片；譯文在上、原文在下 | |
| H6 | 按「文字」 | 下載雙語逐字稿 `.md`，有 `[mm:ss]` | |
| H7 | 按「筆記」（Ollama 在跑） | 數十秒後下載筆記 `.md`；日文用 N3、其他用 B1 | |
| H8 | 刪除：第一次點變「確定刪除？」，3 秒內再點才刪 | 單擊後不動作會自動取消；「全部刪除」同理 | |
| H9 | service worker 重啟後，Console 執行 `await __noteAgent.requestNotes('B1')` | 用歷史紀錄最新一筆產生筆記（不再是「還沒有任何擷取紀錄」） | |
