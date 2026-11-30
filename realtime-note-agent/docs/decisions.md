# 技術決策與查證紀錄

查證日期：2026-11-14。外部服務的模型名稱與限制會變動，實際值集中在 `src/shared/constants.ts`。

## 已查證（來自官方文件）

### WhisperLiveKit
來源：<https://github.com/QuentinFuxa/WhisperLiveKit>（README、`docs/API.md`）

- 安裝：`pip install whisperlivekit`；CUDA 版有 `cu129` extra（CUDA 12.9 PyTorch）。Python 3.11–3.13。
- CLI（`wlk run`）：`--model`（預設 `small`）、`--language`（`auto`）、`--backend`（`auto`）、`--backend-policy`（`simulstreaming`）、`--host`（`localhost`）、`--port`（`8000`）、`--pcm-input`、`--no-vad`/`--no-vac`（文件標「NOT ADVISED」）、`--cors-origins`、`--api-token` 等。
- 模型名稱（README 列出）：`tiny`、`base`、`small`、`medium`、`large-v3`，另有 `canary-1b-v2`、`SenseVoiceSmall` 等。完整清單在其 `docs/default_and_custom_models.md`（尚未讀）。
- `/asr` 協定細節見 `tools/whisper-server/README.md`；`LocalWhisperProvider` 依此實作並有測試。
- 授權：本體 Apache 2.0；各後端/模型授權 README 未全列。

### Gemini Live API
來源：<https://aistudio.google.com/docs/live-api/capabilities>、<https://aistudio.google.com/docs/live-api/get-started-websocket>

- 模型：`gemini-3.8-live`、`gemini-3.8-live-extended-thinking`、`gemini-3.1-flash-live-preview`、`gemini-2.5-flash-native-audio-preview-12-2025`。
- 輸入轉錄：config 設 `inputAudioTranscription: {}`；結果在 `serverContent.inputTranscription.text`。
- 音訊輸入：raw 16-bit little-endian PCM、16kHz、`audio/pcm;rate=16000`；訊息 `realtimeInput.audio.{data(base64), mimeType}`。
- 單次連線上限：純音訊 15 分鐘（需靠 session 管理延長）。本專案收到 `goAway` 就主動重連。
- 端點：`wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent`，金鑰用 `key` 查詢參數；瀏覽器端文件建議改用 ephemeral token（`BidiGenerateContentConstrained` + `access_token`）。

## 未證實 / 待你實測（不要當成事實）

1. **Gemini 哪些模型支援 input transcription、免費層能否使用、免費層連線數上限**：文件頁沒說明。預設模型 `gemini-3.8-live` 只是文件範例用的名稱。第三方討論稱免費層為 3 個並行連線，不是官方資料。
2. Gemini setup 訊息裡 `generationConfig.responseModalities`、`inputAudioTranscription` 的確切位置：文件擷取不完整，`GeminiLiveProvider` 目前依 API reference 的一般結構（`setup.generationConfig.responseModalities`、`setup.inputAudioTranscription`）。第一次連線若被拒，先看這裡。
3. WhisperLiveKit `--backend` 的可用值，以及「faster-whisper 後端 + LocalAgreement 策略」對應的確切參數：以 `wlk run --help` 為準。
4. 4060（8GB）上各模型的 VRAM、延遲、WER：Phase 0-a、`benchmark.py` 實測後填入。

## 設計決定

- **AudioWorklet 只做降混與批次搬運**；重取樣（windowed-sinc）與切幀在主執行緒，才能單元測試。分段餵入與一次餵入輸出相同。
- **tCaptureMs 由樣本數推算**（`幀序號 × 100ms`），不用牆上時鐘，避免計時器抖動。已知風險：若分頁暫停時 tabCapture 完全不送樣本，時間軸會比實際短；需在 YouTube 上實測確認暫停期間仍有靜音樣本流入。
- **stream ID 由膠水層注入**（`TabAudioSourceDeps.getStreamId`）：`chrome.tabCapture.getMediaStreamId` 只能在 service worker 呼叫，offscreen 無法直接用；不需新增共用訊息，契約不變。background 端可用 `getTabStreamId()`。
- **STT Guardrail 放在 provider 內**（基底類別 `SttProviderBase`），所以任何 provider（含 Mock）輸出都已過濾。`AsrResult` 沒有信心值，「低信心丟棄」靠 server 端 VAD。
- `start()` 不 reject：第一次連線失敗也 resolve，狀態改由 `onState` 回報（error + 可操作訊息），並持續以指數退避重連。
- 與前 3 句相同的 final 會被抑制：副作用是使用者連說同一句短語（「Yes.」「Yes.」）時第二句會被吃掉。若實測覺得過頭，調 `STT_GUARD_RECENT_FINALS`。
- `BrowserWhisperProvider` 未實作（stretch）；工廠對 `browser-whisper` 會明確丟出「尚未實作」。

## Phase 0-b 實測結果（2026-11-14，Chrome，假 server）

- **#1/#5 開始與停止**：徽章 `ON`，停止後 session 乾淨結束，尾端音訊在停止時被 server 吐完。✅
- **#2 分頁聲音仍可聽見**：使用者確認有聽到。✅
- **#3 server 收到 audible 音訊**：每 2 秒一行 `audible`（rms 約 0.04–0.06），時間軸連續無缺口。✅
- **#10 暫停影片**：暫停後 tabCapture **仍持續送靜音樣本**（server 回報 `SILENT`、rms 0.000），擷取時間軸連續前進。✅ `tCaptureMs` 由樣本數推算的做法成立。
  - 但影片 `currentTime` 暫停時停住，與擷取時間軸會漂移 → 見 `docs/contract-requests.md` 請求 1。
- 其餘項目（#4、#6–#9、#11–#14，非 YouTube 網站）尚未測。

### 影片時鐘實測（契約請求 1，方案 A；YouTube；2026-11-14）

- **#15 ✅** 擷取開始時 Console 顯示「影片時鐘開始回報：約 90.9 秒」，與開始時影片位置相符。
- **暫停再繼續 ✅** `getClockSamples()` 表：暫停約 9 秒期間（captureMs 25006→34006）`videoTimeSec` 固定 126.473512、`rate` 0；按播放後 `rate` 回 1，從約 126.5 秒接續前進。
- **拖曳進度條 ✅（有保留意見）** 影片 133.34 → 420.99 秒，兩點相隔 73ms，之後從 421 秒接續。但表中 `jump` 欄為空：疑似 `seeked` 與 `playing` 事件落在同一毫秒，後到的樣本取代了有標記的樣本。已修（`insertVideoClockSample` 同一 captureMs 合併時保留 `jump`）並補測試；**未在真機重測**。實際誤差本來就被限制在事件間隔（73ms）內。
- **#8 擷取中關閉分頁 ✅（有一個雜訊錯誤，已修）** 自動停止、session 乾淨結束（共 2 句 final）。但 Console 出現兩個 `Uncaught (in promise) Error: No tab with id`：分頁已不存在時，清除徽章的 `chrome.action.setBadgeText` / `setBadgeBackgroundColor` 被拒絕，原本用 `void` 沒接住。已改為 `.catch(() => undefined)`；**未在真機重測**。
- 實測過程中發現：Chrome 裡跑的是舊版建置時，Console 行號（`background.js:236`）與磁碟上最新版（`:352`）不一致，是判斷「沒重新載入」的線索。`typeof __noteAgent` 可快速確認是否為新版。

## Track D：筆記 Agent（2026-11-14）

流程、各步驟與 Guardrail 能力/限制見 `docs/workflow.md`。

- **不做成一個大 prompt**：每一步獨立函式、可單測（清洗、分塊、抽取、驗證、落地檢查、過濾、Memory、合併、匯出）。
- **輸出強制 JSON schema + 手寫驗證**（沒有加 zod 等依賴）；Ollama 用 `format` 約束，Gemini 不傳 schema，一律靠驗證與重試。
- **落地檢查是核心 Guardrail**：`example` 必須是轉錄原文、`surface` 必須出自 `example`。它擋得住模型編造，**擋不住轉錄裡真的有的垃圾詞**（測試明講）。
- **日文 `reading` 在 schema 設為必填**（沒有漢字時給空字串）：選填時小模型整個省略。再用 `cleanReading` 擋掉編造的讀音（片假名外來語、非假名）。
- **預設 4b**：9b 慢 4–20 倍且與 Whisper 搶 VRAM。4b 的日文難度標籤不可靠（全標 N3）。
- **契約沒有改**：「標記已掌握」不需要新訊息，`IndexedDbKnownWords` 在各擴充頁面同源可直接呼叫。開發時用 `__noteAgent.requestNotes(B1)`、`__knownWords.markKnown(...)`（service worker Console）。
- 新增開發依賴 `fake-indexeddb`：只用在測試，讓真正的 IndexedDB 程式碼（不是替身）被測到，含「重新開啟資料庫後資料還在」。
- **尚未做**：筆記的 UI（下載 .md、標記已掌握按鈕，屬 Track E）；跨區塊的語意去重（目前只合併正規化後完全相同的詞）；以真實影片逐字稿（非手寫小樣本）評估品質。

## STT 真機實測發現（2026-11-14，WhisperLiveKit 0.2.26）

首次對真實 server 跑，發現**依官方文件寫的 Track B 有嚴重錯誤**，單元測試（照文件寫的假 server）完全沒抓到。

- **`lines[]` 不是確定後穩定的整句。** 連續說話時整段話是同一行、text 只會往後長（26 秒獨白 = 一行）。舊的「新增一行 = 一句 final」只會送出第一個字 "Hello"（benchmark WER 96%；在擴充功能裡翻譯只會收到 "Hello"）。
  - 已重寫 `WlkNormalizer`：在已確定文字內依句末標點切句；句子時間戳依字元位置內插；行關閉或停止/斷線時把沒有句號的尾巴補成 final（`flush()`）。
  - 回歸測試用**真實 server 錄下的訊息**（`fixtures/wlk-real-continuous.json`、`wlk-real-pause.json`），不再只靠依文件想像的假資料。
- **其他與文件不同之處**：靜音是獨立一行（`speaker -2`，時間戳可與下一行重疊）；`buffer_transcription` 會被修正；時間戳有小數（`H:MM:SS.ss`）。
- **`wlk run` 不能帶 `--model`**：`run` 只收一個位置參數（模型名稱）。我依 README 子命令清單寫的 `start.ps1` 因此啟動失敗；已改用 `wlk serve --model … --lan … --backend faster-whisper --backend-policy localagreement --pcm-input`，並實際啟動驗證（CUDA、RTX 4060）。
- **幻覺**：7 秒靜音後 buffer 冒出 `© BF-WATCH TV 2021`；Guardrail 新增浮水印/署名規則（開頭 ©®™、`amara.org`、`subtitles by` 等）。
- **取捨**：真的說出口的 "Thank you for watching." 會被當成已知幻覺丟掉（短語清單在 `src/stt/guardrail.ts`，可調）。
- **UI 注意**：partial 與 final 的 `segmentId` 在「同一行的下一句」與「靜音後的新行」之外可能對不上（換講者、新行無靜音行時）。Track E 的 partial 顯示應為**單一槽位**：每個新結果取代舊 partial、final 到達即清除，不要依賴 id 配對來清 partial。
- **GPU 競爭**：Whisper 延遲在 GPU 被其他程式（遊戲等）占用時會從 p95 ≈ 2 s 惡化到 10 s 以上，見 `docs/benchmark.md`。

## 長時間實測回報與日文（2026-11-14，使用者實測 + 日文合成語音實驗）

使用者在真實 Chrome 看一支約 60 句的英文影片：**翻譯延遲 p50 938ms、p95 1172ms**（達 ≤1.5s 目標），譯文通順。回報三個問題：偶爾延遲、日文氣音/黏音辨識不到或被判成別的語言、日文斷句困難導致好幾行沒翻譯。

- **日文斷句拖很久（已修）**：用 Windows SAPI Haruka 合成日文，丟給真實 server（`language=ja`）。Whisper **常漏掉句號**——第一句連「ます。」都沒有，與下一句黏成一串，要等到第 10.6 秒的第一個 `。` 才一起送翻譯。自然口語標點更少，所以使用者看到「拖了好幾行」。
  - 修法：`splitSentences` 加「軟切點」。（a）中日文字之間的空白（Whisper 在自己分段銜接處塞的）前面 ≥12 字就切；（b）尾巴 ≥40 字還沒結束，在 `、，,；;` 切；（c）≥80 字連逗號都沒有才硬切；英文 ≥40 字同理（硬切在 ≥60 字）。已有句號的句子只有過長才再切。
  - 效果（真實日文訊息重播）：第一句從 10.6s 提早到 4.6s 送出，之後每句獨立且完整；回歸 fixture `fixtures/wlk-real-ja.json`，測試 `tests/stt/wlk-soft-split.test.ts`。
  - **限制**：只用一段**乾淨的合成語音**驗證；真人口語（含氣音、黏音、語助詞）沒有重現。軟切點的門檻（12/40/80 字）是依這一段與直覺訂的，需要真實日文影片微調。
- **嘗試過但無效**：`--init-prompt`（放一段標點完整的日文）＋ `--pause-segmentation-seconds 1.5`。第一句仍沒有句號（甚至變成「話しします」），最後一句的句號也掉了。不建議當解法。
- **氣音/黏音導致辨識失敗或誤判語言**：合成語音**無法重現**，所以沒有驗證任何修法。能做的設定（皆未驗證）：把來源語言固定為 `ja` 而不是 `auto`（`chrome.storage.local.set({ sourceLang: 'ja' })`）；換較大的 Whisper 模型（`start.ps1 -Model medium`，VRAM 與延遲都會增加，需與 Ollama 一起實測）。`detected_language` 在這個 server 一直是空的，所以 `auto` 時語言是靠文字內容（有假名就是日文）判斷。
- **延遲來源量測（新增）**：Orchestrator 記錄「final 到達 − 句子結束」＝辨識落後音訊多少，落後 ≥3 秒印 `[延遲警告]`（10 秒內只警告一次），停止時印 p50/p95/最大。之前只量了翻譯那一段，無法分辨「偶爾延遲」出在辨識還是翻譯；已知 Whisper 在 GPU 被其他程式占用時 p95 可從 2 秒惡化到 10 秒以上（`docs/benchmark.md`）。近似值：句子結束時間來自行內插。
- **多位講者（diarization）**：目前**不會**判斷是誰在說話。Whisper 本身沒有講者辨識；WhisperLiveKit 0.2.26 有 `--diarization`（後端 `sortformer`：NVIDIA NeMo、最多 4 人；或 `diart`：pyannote，需 Hugging Face 登入並接受使用條件，且文件說只支援 Python 3.11/3.12），但**這個環境沒有裝**對應套件，也沒有測過。開啟後 `lines[].speaker` 會有 1、2、3…。目前 `AsrResult` 沒有講者欄位，要用就得走契約修改；也會額外吃 VRAM/算力並與 Ollama、其他程式搶 GPU。**未實作、未驗證。**

## Whisper 辨識品質可調項目（2026-11-14 研究，**全部未實測**）

動機：使用者回報日文氣音、黏音辨識不到或被判成別的語言。合成語音無法重現，所以下面只確認「選項存在」，沒有任何一項驗證過會改善。

| 項目 | 確認到的事實 | 沒確認的 |
|---|---|---|
| 固定來源語言 | `sourceLang` 傳給 server 的 `--lan`/網址 `language` 參數；`chrome.storage.local.set({ sourceLang: 'ja' })` | 對氣音誤判的實際效果 |
| 更大的模型 | server `--model` 建議值含 `medium`、`large-v2`、`large-v3`、`large-v3-turbo` | 各模型 VRAM、延遲、與 Ollama 並存是否放得下 8GB、對日文的實際提升 |
| 日文專用模型 | `kotoba-tech/kotoba-whisper-v2.0-faster`：CTranslate2 格式、MIT 授權、範例用 `language="ja"` | 頁面**沒有**給 CER/WER、蒸餾來源、檔案大小；WhisperLiveKit 的 `--model` 是否接受這種 repo id 或本機路徑；頁面上的 faster-whisper 速度數據是 Apple M2 的，不適用 |
| 解碼 | `--beams N`（>1 為 beam search）、`--decoder {beam,greedy}` | beam 對日文準確度/延遲的影響 |
| VAD | `--vac-chunk-size`、`--min-chunk-size`；`--no-vad`/`--no-vac` 官方標示 NOT ADVISED | 「氣音被 VAD 當成非語音切掉」只是假設，沒有證據 |
| 專有名詞提示 | `--static-init-prompt`（可放整份文件都適用的術語）、`--init-prompt`（要用目標語言寫） | 對術語辨識的效果。**我試過 `--init-prompt` 想補回句號：無效**（見上） |
| LoRA 微調 | `--lora-path`，**只支援原生 Whisper 後端**（目前用的是 faster-whisper 後端，切換會影響速度與授權） | 需要自備「音訊 + 校對文字」資料與訓練；成本最高，最後手段 |
| LLM 事後修正 | 可用 Ollama 依上下文修同音錯字 | 無法補回「根本沒被轉出來」的聲音；會增加延遲；尚未實作 |

**正確的作法是先建評測集再比較**：用使用者實際會出問題的日文影片，取 30–60 秒片段 + 校對過的字幕當參考文字，量 CER，比較「模型 × 固定語言 × beam」。需要：使用者提供片段與正確文字、允許下載較大的模型。

## Track C：LLM 與翻譯管線（2026-11-14）

**採用本機 Ollama 為主要翻譯路徑**（使用者指示：不一定要用 Gemini）。偵測到本機有 `qwen3.5:4b`、`qwen3.5:9b`。Gemini 保留為可選備援。

- **預設 4b**：8GB VRAM 要和 Whisper 共用；9b 載入後只剩約 1GB。兩者暖機後翻 3 句皆 < 1 秒，數據見 `docs/benchmark.md`。
- **Ollama 預設擋擴充功能（HTTP 403）**，需設 `OLLAMA_ORIGINS=chrome-extension://*` 並重啟 Ollama（`docs/ollama.md`）。`OllamaProvider` 偵測到 403 會給出可操作的錯誤。manifest 加了 `host_permissions`（Ollama、Gemini 網域）。
- **`think: false` 必須帶**（qwen3.5 是 thinking 模型）；`format` 直接收 JSON schema。
- **4b 帶上下文時日文不翻譯**：用嚴格測試（譯文不得含假名）重現後，改在 user JSON 最後加 `instruction` 欄位，5/6 失敗 → 0/6。few-shot 在 4b 上反而造成注入句輸出怪結果，不採用。實驗紀錄在 `docs/benchmark.md`。
- **管線設計**：合併視窗 400ms、每批 ≤5 句、附前 3 句上下文；回傳須為「長度與順序一致」的 JSON 陣列，不符先重試 2 次、再逐句翻；快取鍵為「模型+語言對+原文」字串（無雜湊碰撞）；429/5xx 指數退避；額度用盡/設定錯誤進入冷卻期（只顯示原文）；排隊超過 30 句放棄最舊的；譯文回來時若該句已被修正就丟棄。
- **Gemini 實作未驗證**：文件擷取沒給出 generateContent 完整請求 schema、auth 方式與免費層額度，且文件正在往 Interactions API 遷移。`GeminiProvider` 只用已確認的欄位（`responseMimeType`、回應路徑），金鑰放 `x-goog-api-key` header（不放網址），不傳 `responseSchema`。預設模型 `gemini-3.5-flash-lite` 只是文件列出的穩定模型之一。
- **已知限制**：4b 會把「注入測試那句」翻成簡體字（其餘 10 句皆繁體）；只支援單一目標語言（規格的「次要語言」尚未做）；真實 ASR 事件流與 Whisper 同時佔用 GPU 時的延遲尚未量測。

## 膠水層決定（Phase 0-b / 2 的雛形）

- **background → offscreen 的控制訊息放在 `src/offscreen/internal-messages.ts`，不放進共用契約。** stream ID 與 offscreen 生命週期只存在於這兩個環境之間；offscreen → background 的回報仍用契約的 `Msg`（`CAPTURE_STATUS`、`ASR_RESULT`、`ERROR`）。契約沒有被修改。
- **取得 stream ID 後立刻交給 offscreen 使用**；`CaptureSession` 讓音訊擷取與 STT 連線並行啟動（stream ID 數秒後過期），STT 還沒 ready 時送來的幀會被丟棄並計數，不緩衝。
- **一次只擷取一個分頁**：共用同一個 offscreen document 與 STT 連線；點另一個分頁會先停掉前一個。
- **上次啟動失敗（徽章 ERR）時，再點圖示是「重試」而不是「停止」。**（單元測試抓到的行為問題。）
- **Node 原生 WebSocket 連線被拒時只觸發 `error`、不觸發 `close`**（瀏覽器兩者都有）。provider 在「尚未連上就 error」時自己當成斷線處理，並讓之後才來的 close 失效，避免重複重連。
- **`tools/fake-wlk-server/`**：說 WhisperLiveKit 協定、不做辨識，只回報收到的音訊秒數與 `audible/SILENT`。讓 Phase 0-b 不依賴 GPU/模型就能確認「分頁真的有聲音流進 server」；同時是整合測試用的真實 WebSocket server。與真 server 同樣預設 8000 埠，二選一啟動。
- **offscreen document 只支援 `chrome.runtime`，不能用 `chrome.storage`**（實測前就該查到的錯）。STT 設定改由 background 讀取後隨 `START` 帶給 offscreen（`sttSettings`）；background 讀設定失敗時退回預設值並警告，不讓擷取因此失敗。
- 建置：Vite 多入口（`background.js` 固定檔名、`offscreen.html`）；`assetsInlineLimit: 0`，AudioWorklet 模組必須是真實檔案網址而非 data: URI；`manifest.json` 由外掛原樣輸出到 `dist/`。
- 開發依賴有 9 個 moderate 的 `npm audit` 警告（eslint 相關），僅限開發工具鏈，不進入擴充功能產物；未處理。

## 日文 Whisper 離線比較（2026-11-16，`tools/whisper-server/eval_ja.py`）

**條件**：使用者提供 3 個片段（`fixtures/ja-eval/`，git 忽略）：兩段日文影片音訊（113 s、161 s，含呼吸聲／氣音）與一段長時間輕聲說話的音訊（22 分，取前 5 分）。離線整段解碼（faster-whisper、`vad_filter`、beam 5、`int8_float16`），**不是串流**。
**限制**：沒有人工校對的參考文字。YouTube 自動字幕本身是 ASR 輸出，只能當「另一個辨識器的意見」，所以下面**沒有準確度數字**，只有客觀現象。

| 現象 | 結果 |
|---|---|
| 自動偵測語言，逐 30 秒視窗 | 只有呼吸聲、沒有話的視窗被判成**他國語言**：small 判成 `ko`（0.41）、`nn`（0.48）；large-v3 判成 `nn`（0.44、0.85）。輕聲說話片段中有清楚說話的 10 個視窗全判 `ja`。 |
| 整段自動偵測 vs 固定 `ja` | 結果完全相同（開頭 30 秒就判對 `ja`）。固定日文的好處是**擋掉中途誤判的風險**，對已知是日文的影片沒有代價。 |
| small 的漏字 | 「それにほら生徒と教師がほらこういうほら」整句被丟（口頭禪「ほら」）；「知ってますよ」→「してますよ」（句首音被吃掉）。large-v3 兩處都正確。 |
| 時間戳 | 兩個模型都出現把 40 秒塞成一個片段（22.6–62.1 s），離線 VAD 的副作用，串流不一定如此。 |
| 輕聲說話片段前 5 分，與 YouTube 自動字幕的差異 | small 15.8%、large-v3 11.3%（兩者互相差 11.0%）。**不是 CER**。 |
| 速度（離線，RTX 4060 Laptop） | small RTF 0.01、large-v3 RTF 0.02–0.06。 |

**尚未驗證**：串流（WhisperLiveKit + LocalAgreement）下 large-v3 的 commit lag 與 VRAM、與 Ollama 同時使用是否放得下 8GB、kotoba-whisper。

### 日文串流實測（2026-11-16，WhisperLiveKit + LocalAgreement，片段以真實時間速度送入）

同樣 3 個片段（短影片 113 s、影片 161 s、輕聲說話片段前 180 s）。**沒有人工校對文字，所以沒有 CER**；只有延遲、VRAM 與肉眼檢視的文字。`benchmark.py` 的 `ref` 已改成選填，並輸出 `hypothesis`。

| 設定 | 片段 | 首字 | 確定文字落後 p50 / p95 / max | 備註 |
|---|---|---|---|---|
| large-v3、固定 ja | 短影片 | 3.6 s | 4.4 / 6.4 / 6.4 s | VRAM 峰值 3.1 GB |
| | 影片 | 0.95 s | **9.95 / 15.9 / 15.9 s** | 4.2 GB |
| | 輕聲說話片段 | 25 s* | 3.4 / 8.7 / 9.4 s | 3.4 GB |
| small（8000 埠） | 短影片 | 3.6 s | 4.5 / 14.0 / **43 s** | 結尾排空 20.7 s |
| | 影片 | 1.8 s | 7.6 / 9.4 / 10.9 s | |
| | 輕聲說話片段 | 25 s* | **1.05 / 2.0 / 3.3 s** | 說話清楚時 small 很快 |

\* 輕聲說話片段前約 25 秒是音樂，兩者相同。small 那一列的 VRAM 峰值（約 7 GB）包含當時同時載入的 large-v3，不能當 small 的用量。small 的 VRAM 約 1.5 GB（見上方 STT 段）。

**結論（誠實版）**
- **離線的 large-v3 優勢在串流下沒有出現。** 離線 large-v3 補回了 small 漏掉的句子；串流下兩個模型在非語音／無語音處都會產生幻覺，large-v3 的延遲反而更大（影片片段 p50 約 10 s）。
- **幻覺是主因**：large-v3 反覆吐出「ご視聴ありがとうございました」，small 吐出「字幕をご視聴頂きましてありがとうございました」。這解釋了使用者回報的「辨識不到／辨識成其他東西」。串流的 LocalAgreement 要等連續兩次輸出一致才確定，非語音處輸出不穩，所以確定文字拖很久，這解釋「常常拖了好幾行都沒翻譯」。
- **說話清楚時（輕聲說話片段）small 串流表現其實可用**：p50 1.05 s，文字大致正確（有認錯人名如「開拓者君」→「会拓者君」）。
- 因此**升級模型不是答案**：large-v3 沒有改善串流、佔 3–4 GB VRAM、與 Ollama 4b（約 3.3 GB）合計逼近 8 GB。
- 已做：Guardrail 加入這些日文幻覺（整句丟棄＋句頭句尾剝除，`tests/stt/guardrail-ja.test.ts`）。取捨：影片真的以「ご視聴ありがとうございました」結尾時也會被丟掉。
- **未驗證**：`--vac-chunk-size`、`--min-chunk-size`、`--beams`、`--no-vac`、`--frame-threshold`、`--init-prompt` 對非語音處幻覺與延遲的影響；kotoba-whisper。

### 日文串流參數掃描（2026-11-16，small、固定 ja，`tools/whisper-server/param_sweep.py`）

每組設定各跑兩個片段（影片 161 s、短影片 113 s），**每組只跑一次**；無人工校對文字，只比延遲與幻覺次數（「ご視聴」）。

| 設定 | 影片 p50 / p95（s） | 短影片 p50 / p95（s） | 幻覺次數（影片/短影片） |
|---|---|---|---|
| baseline | 7.8 / 10.9 | 9.0 / 15.6 | 2 / 1 |
| `--beams 1` | 7.4 / 10.5 | 8.0 / 15.0 | 3 / 1 |
| `--min-chunk-size 1.0` | **2.1 / 5.5** | 8.3 / 19.4 | 3 / 1 |
| `--vac-chunk-size 0.5` | 8.1 / 8.7 | 6.9 / 21.9 | 2 / 1 |
| `--buffer_trimming segment` | 5.9 / 7.6 | 6.5 / 17.8 | 3 / 1 |
| `--init-prompt`（日文閒聊句） | 5.6 / 7.8 | 5.8 / 13.2 | 3 / 1 |

**結論（誠實版）**
- **沒有任何參數消除幻覺**，文字品質沒有可見改善（人名誤認、漏字都還在）。
- 延遲有些差異，但**單次量測、變異大**：同一個 baseline 在短影片上上次是 p50 4.5 s、這次 9.0 s（上次連到 8000 埠，語言設定與負載不同）。`--min-chunk-size 1.0` 在影片上很亮眼（2.1 s）但在短影片沒有效果，不能當作有效。`--init-prompt` 在兩個片段都小幅降低 p50（約 2 s），值得重複驗證，但仍在變異範圍內。
- **不改 `start.ps1` 預設值。** 要採用任何一項，需要重複多次並加上人工校對文字再判斷。
- 這些片段（以非語音聲為主）對串流辨識本質上很難；此問題更可能要在 VAD／語音門檻層處理（例如把呼吸聲判成非語音），本輪未測 `--no-vac`、`--frame-threshold`、換模型。

## 「先錄後處理」模式（2026-11-16）

**動機**：串流辨識在日文非語音處產生幻覺且延遲不穩，GPU 被占滿時更嚴重；離線整段解碼較準、速度綽綽有餘（見上方實測）。

**設計**
- 錄音端：`OfflineWhisperProvider`（`src/stt/offline-whisper-provider.ts`）實作同一個 `STTProvider` 介面。錄音期間 `pushAudio` 只把 16-bit PCM 存在 offscreen 記憶體；`stop()` 時才整段 POST，並一直等到辨識結束才 resolve。因此 `CaptureSession`、offscreen、契約訊息（`ASR_RESULT`）**都沒有改**，翻譯與筆記沿用。
- 開始前先 `GET /health`：服務沒開就立刻報錯，不要錄了一小時才發現。
- 服務端：`tools/whisper-server/offline_server.py`（faster-whisper，`vad_filter`、`condition_on_previous_text=False`、逐字時間戳、語音段上限 20 秒），NDJSON 串流回傳；閒置 5 分鐘釋放顯存。
- Orchestrator：停止流程多等「辨識 + 翻譯」（翻譯收尾上限 15 分鐘）；record 模式先停影片時鐘；翻譯 backlog 上限取消（辨識結果一次湧進來，不能丟句）；`getState()` 給 popup 顯示進度（`CAPTURE_STATUS.detail`）。
- 防回收：處理中 offscreen 每 5 秒回報一次進度，讓 service worker 不因閒置被回收（**未在真實 Chrome 驗證**）。

**取捨與限制**
- 看的時候沒有字幕；結果目前只在 Console（Track E 的字幕覆蓋層尚未做）。
- 處理中無法取消；音訊整段在記憶體（每小時約 115MB，上限 4 小時），瀏覽器崩潰會丟失整段錄音（尚未持久化到 IndexedDB）。
- 句子時間戳：改用逐字時間戳後多數句子準了很多，但「長停頓夾在一句話中間」時起點仍可能偏早。

## 字幕覆蓋層（2026-11-16）

**設計**
- 由 background 用 `chrome.scripting` 注入（`subtitle-overlay.js`，與影片時鐘回報器同樣是不含 import 的單一檔案，`allFrames`）。Shadow DOM（closed）、`pointer-events:none`，文字一律用 `textContent`（轉錄與譯文不可當 HTML）。
- **即時**：orchestrator 在 realtime 模式把 final 的 `ASR_RESULT` 轉播給分頁（先顯示原文，約 1 秒後 `TRANSLATION_UPDATE` 補上譯文）；最多兩句、7 秒沒更新就淡出。
- **字幕軌**：停止時用影片時鐘把句子換成影片時間（`buildCues`），送 `TRACK` 給覆蓋層；之後重看影片依 `video.currentTime` 顯示。record 模式只有這一種（錄音與處理期間 `live=false`，不顯示）。
- 位置跟著影片底邊（每 250ms 更新），全螢幕時掛到全螢幕元素內；只有含主要影片的 frame 顯示，避免 iframe 內外重複。
- 契約沒動：用既有的 `ASR_RESULT`／`TRANSLATION_UPDATE`；覆蓋層控制訊息（`OverlayCmd`）是內部的，放在 `src/shared/subtitle-track.ts`。

**取捨與限制**
- 起點偏早的長句（離線辨識在長停頓處）：字幕軌以結尾為準只取最後 8 秒，避免字幕在停頓處一直掛著；代價是這些句子的字幕可能晚一點才出現。
- 純音訊頁（沒有 `<video>`）沒有字幕；字幕位置固定、不能拖曳或調整大小。
- 即時模式下，翻譯失敗的句子只顯示原文。
- 實作上要小心的點：`subtitle-core.ts` 只能給覆蓋層入口 import（background 若也 import 它，會產生共用 chunk，注入腳本就不是單一檔案）；`buildCues` 放在 `shared/subtitle-track.ts` 給 background 用。

## 筆記中心、詞彙互連、單字表（2026-11-30，使用者提出的五項需求）

流程與資料夾結構見 `docs/workflow.md`。

- **選資料夾**用 File System Access API（`showDirectoryPicker`），handle 存 IndexedDB。放在獨立分頁 `notes.html` 而不是 popup（popup 開檔案選擇器會關掉）或 service worker（沒有選擇器、長時間 LLM 呼叫可能被回收）。不能用 downloads：要做詞彙互連必須能讀寫既有檔案。沒選資料夾時退回「下載單一 .md」。
- popup 歷史紀錄的「筆記」改為開啟筆記中心（原本寫死 B1／N3、只能下載）。`HISTORY_NOTES` 訊息處理保留但 popup 已不使用。
- **程度**每語言分開，存 `chrome.storage.local.levels`。
- **重複的詞**：解讀為「新筆記不重列內容，改連到該詞的筆記」。一詞一檔，用相對 Markdown 連結（不依賴 vault 根目錄位置）。
- **單字表.md** 由詞彙庫重新產生（只改受管區塊）。「已掌握」可在 Obsidian 把詞彙筆記的 `status` 改成 `known`，下次產生或按「同步單字表」時讀回。
- **契約沒有改**：延伸內容用 agent 自己的 `StudyNote = NoteItem & { detail? }`。
- **筆記預設模型 `qwen3.5:9b`**（翻譯仍用 4b）：實測 4b 的日文解說有誤導性錯誤（教錯「～と引き換えに」的助詞、寫出不存在的讀音）。頁面可切換。數據見 `docs/benchmark.md`。
- 真瀏覽器測試抓到一個競態：選資料夾後立刻按「產生筆記」會當成沒有資料夾（選擇與儲存是非同步的）。已改為期間鎖住按鈕、產生時固定用按下當下的資料夾。
- **真機實測（2026-11-30）抓到：寫到一半以 `getFileHandle … Name is not allowed` 整次失敗**（日文影片、57 個詞彙筆記寫成功後中斷，沒有本次筆記）。瀏覽器的檔名限制比 Windows 嚴（控制與隱形格式字元、開頭/結尾的空白 `.` `~`、含 `~` 的短檔名；依 Chromium `base/i18n/file_util_icu.cc`，其他檢查所在的原始碼沒能讀到）。最可能是半形 `~` 開頭的文法詞（**推測**，失敗的那個詞無從得知）。修正：`safeFileStem` 擋掉上述字元（`~` 換全形）；仍被拒絕的新詞改用代號檔名；寫入失敗時分析結果改為下載、不丟掉；重試時中斷那次已寫好的詞沿用解說不再生成。測試用模擬 Chromium 規則的假資料夾。**2026-11-30 真實擴充功能重試成功**：同一筆日文紀錄寫出 1 篇本次筆記、87 個詞彙筆記與單字表（共 89 檔），209 個相對連結全部指到存在的檔案，沒有任何詞需要改用代號檔名。
- **已知限制**：AI 生成的用法/例句/對話可能有錯（筆記內標明）；詞形變化（run / running）視為不同詞；詞彙庫存在瀏覽器裡，移除擴充功能會一起消失（資料夾裡的檔案還在，但不會再被認得）；換資料夾後，舊詞的連結指向的檔案要等它再次出現或之後的功能才會重建；使用者改檔名或搬走詞彙筆記，程式會在原路徑重建一份。

## 歷史紀錄（自動存檔）（2026-11-16）

**動機**：原本只有記憶體裡「最近一次」的逐字稿與譯文，再開始新的擷取就被取代，service worker 重啟就全沒了。

**設計**
- `src/history/store.ts`：`HistoryStore` 介面 + IndexedDB 與記憶體實作；獨立的資料庫（`note-agent-history`），與已掌握單字（`note-agent`）互不影響版本升級。每筆含 id、網址、標題、起訖時間、語言、模式、句子（含譯文）、影片時鐘；列表時不載入逐字稿與時鐘。超過 100 筆刪最舊的。
- 存檔時機：Orchestrator 在擷取**結束**時存（沒有任何句子不存）；存檔失敗只記錄，不影響字幕軌與筆記。每次擷取有自己的 session id，所以不會互相覆蓋。
- popup 與 service worker 同源，列表／刪除／匯出直接讀寫 IndexedDB；注入分頁（載入字幕）與呼叫 LLM（筆記）必須由 service worker 做，走 `HISTORY_REPLAY`／`HISTORY_NOTES` 內部訊息（`history-handler.ts`）。
- `requestNotes` 找不到記憶體裡的 session 時退到歷史紀錄；沒指定 id 時用歷史最新一筆（service worker 重啟後仍可用）。
- 匯出：SRT（譯文在上、原文在下；用影片時間）與雙語逐字稿（`[mm:ss]`）。沒有影片時鐘的紀錄無法匯出 SRT、也無法載入字幕。

**取捨與限制**
- 只存文字，不存音訊；逐字稿留在使用者自己的瀏覽器，所以有單筆與全部刪除。
- 只在結束時存：擷取中途瀏覽器崩潰會丟掉那一次（尚未做週期性檢查點）。
- 「載入字幕」靠使用者判斷是否同一支影片，網址不同時只提醒。
