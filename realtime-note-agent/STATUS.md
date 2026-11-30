# 進度狀態

更新：2026-11-14

驗證：`npm run typecheck`、`npm run lint`、`npm test`、`npm run build` 全過（含 4 個需環境變數的真機測試，預設跳過）。

## 已在真實環境驗證過
- **音訊擷取**（Chrome、YouTube）：分頁聲音仍聽得見；暫停時仍送靜音樣本；停止、關分頁正常。
- **影片時鐘**：暫停再繼續、拖曳進度條都正確。
- **本機 Whisper（真實 server，RTX 4060）**：串流辨識整段話；首字 0.5 s、每句 final 落後 0.3–1.2 s（顯卡沒被占用時）、WER 5–12%（合成語音，非真人）。
- **翻譯（本機 Ollama）**：4b p50 863 ms / p95 1025 ms；**整條流程（Chrome → 真 whisper-server → Ollama）已跑通**，Console 出現 `[翻譯] 原文 → 譯文`。
- **筆記 Agent（真實 Ollama 模型，手寫逐字稿樣本）**：英文 B1、日文 N3 的真實輸出都通過 schema 驗證、沒有區塊降級；注入句沒有產生項目；模型編造的詞被落地檢查丟棄。數據見 `docs/benchmark.md`。

## 只有單元測試、尚未在 Chrome 驗證
- **筆記接進擴充功能**（`__noteAgent.requestNotes('B1')`、`[mm:ss]` 回跳連結實際點得動、IndexedDB 在真實瀏覽器持久化）：照 `spike/README.md` #28–35。
- `GeminiProvider`、`GeminiLiveProvider`：沒有 key，文件也不完整。

## 筆記 Agent 的已知限制（誠實版）
- **4b 的日文難度標籤不可靠**（幾乎全標 N3），依程度過濾對日文幾乎沒效果；9b 較好但慢 4–20 倍。
- **日文讀音由模型產生，可能有誤**；片假名外來語的讀音已用規則擋掉。
- **擋得住模型編造，擋不住轉錄裡真的有的垃圾詞**（例如影片中有人說 "HACKED"）。
- 品質只在手寫小樣本上評估，沒有真實影片逐字稿；跨區塊只做完全相同詞的去重。
- 筆記的操作介面是「筆記中心」（見下）；service worker Console 的 `requestNotes` 仍可用但沒有延伸內容與資料夾寫入。

## 筆記中心（2026-11-30，使用者提出的五項需求）
- 選筆記資料夾、各語言程度設定（只在筆記中心；使用者要求不放 popup，因為不常變動）、一詞一則詞彙筆記並互相連結（重複的詞只放連結）、`單字表.md`、每個詞附怎麼用／例句／對話範例（AI 生成）。
- 驗證：單元測試；瀏覽器面板中用**真的 File System Access API、IndexedDB、Ollama（4b）**跑通一輪（9 詞、11 檔、28 個連結全部有效），`chrome.storage` 與資料夾選擇視窗是替身。**真實擴充功能（2026-11-30）**：選資料夾、用 9b 產生日文紀錄的筆記成功（89 檔、87 詞、209 個相對連結全部有效）；過程中抓到並修掉檔名被瀏覽器拒絕的問題。**尚未確認**：在 Obsidian 裡實際點連結與 `[mm:ss]`（N5）、重複詞（N6）、手寫內容保留與 `status: known`（N7）、重開 Chrome 的授權（N8）、只下載模式（N9）、模型比較（N10），見 `docs/chrome-test-checklist.md` 第 8 輪。
- 限制：4b 的日文解說常有錯，筆記預設用 9b（慢，長影片可能要數分鐘，未量測）；AI 生成內容可能有誤；詞形變化視為不同詞；詞彙庫存在瀏覽器裡。細節見 `docs/decisions.md`。

## 需要你做
1. 照 [`docs/chrome-test-checklist.md`](docs/chrome-test-checklist.md) 在真實 Chrome 實測（共 7 輪；**第 1 輪是關卡**：popup 取得的音訊串流會不會被 Chrome 擋下）。
2. 失敗時把 service worker／offscreen／popup 的 Console 與截圖貼給我。
3. 量延遲前關掉遊戲等吃 GPU 的程式。

## 剛做完、尚未在 Chrome 驗證
- **設定面板（popup）**：點圖示跳出小視窗，選模式、影片語言（自動／日／英／中）、翻譯語言（繁中／英／日），按鈕開始／停止；設定存 `chrome.storage.local`。單元測試與 build 過，畫面用假 chrome API 在瀏覽器預覽驗證過，**真實 Chrome 的 `tabCapture` 從 popup 取得串流是否被擋尚未驗證**（`spike/README.md` P1–P8）。
- **「先錄後處理」模式**：錄音期間只存記憶體，按停止後整段送本機離線辨識服務（`tools/whisper-server/start-offline.ps1`，faster-whisper large-v3、8002 埠），結果逐句進翻譯。單元測試過；離線服務用真實日文片段驗證過（113 秒音訊 2.5 秒辨識完、11 句、無「ご視聴」幻覺）；**整條流程（Chrome → 離線服務 → Ollama）尚未在真實 Chrome 驗證**，見 `spike/README.md` R1–R9。已知限制：句子起點在長喘息處可能偏早；處理中無法取消。
- 日文串流辨識的實測結果與已知限制見 `docs/decisions.md`（日文幻覺、串流延遲、參數掃描）。

- **字幕覆蓋層**：即時模式 final 一到先顯示原文、約 1 秒後補譯文；停止後把整條字幕軌（換成影片時間）送進分頁，重看影片時依時間顯示（兩種模式都有）。popup 可關閉。單元測試過，並用假頁面在瀏覽器驗證過顯示、補譯文、字幕軌與重複注入；**真實 Chrome（注入、全螢幕、iframe）尚未驗證**，見 `spike/README.md` S1–S9。已知限制：只有含 `<video>` 的 frame 顯示（純音訊頁沒有字幕）；字幕位置固定在影片底部、不能拖曳；辨識起點偏早的長句只取結尾 8 秒。

- **歷史紀錄（自動存檔）**：每次擷取結束自動存進 IndexedDB（逐字稿、譯文、影片時鐘、網址、標題；不存音訊），最多留 100 筆；再按「開始」不會覆蓋舊的。popup 的「歷史紀錄」可：載入字幕到目前分頁、匯出 SRT、匯出雙語逐字稿、產生筆記、刪除（二次確認）。單元測試過；popup 在瀏覽器用真的 IndexedDB 驗證過；**真實 Chrome（service worker 存檔、重啟後仍在）尚未驗證**，見 `spike/README.md` H1–H9。已知限制：只在擷取**結束**時存檔（瀏覽器在擷取中途崩潰會丟掉這一次）；「載入字幕」不檢查是否同一支影片（只在網址不同時提醒）。

## 尚未做
- **Track E 剩下的部分**（options 頁、side panel）。popup 與字幕覆蓋層已做，見下方。
- 次要目標語言、`docs/architecture.md`、`BrowserWhisperProvider`（stretch）。
- 整體驗收：15 分鐘不被限流、真人語音 WER、延遲鏈量測 `tCapture → tPartial → tFinal → tTranslated → tRendered`。

## 與規格的落差
- Phase 0 關卡被跳過；契約有一次經你核准的修改（`VIDEO_CLOCK`）；翻譯與筆記主力由 Gemini 改為本機 Ollama（你的指示）。
