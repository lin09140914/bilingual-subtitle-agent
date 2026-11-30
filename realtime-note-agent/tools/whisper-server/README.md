# 本機 whisper-server（WhisperLiveKit）

給擴充功能的 `LocalWhisperProvider` 連線用，跑在你自己的 GPU 上，音訊不會離開這台電腦。

## 安裝與啟動（Windows + NVIDIA）

```powershell
cd tools\whisper-server
.\install.ps1          # 建 .venv、裝 CUDA 版 PyTorch、WhisperLiveKit、faster-whisper
.\start.ps1            # 預設 model=small、language=auto、ws://localhost:8000/asr
```

- 驅動較舊、CUDA 12.9 的 PyTorch 跑不起來時：`.\install.ps1 -CudaTag cu126`（可用的標籤見 https://download.pytorch.org/whl/）。
- 換模型/語言：`.\start.ps1 -Model medium -Language ja`。可用參數以 `.venv\Scripts\wlk.exe serve --help` 為準。`start.ps1` 用的是 `wlk serve`：`wlk run` 只接受一個位置參數（模型名稱），不能帶 `--model` 等旗標。
- 預設後端組合：`--backend faster-whisper --backend-policy localagreement`（已在 RTX 4060 Laptop 上實測可用）。
- **一定要帶 `--pcm-input`**（`start.ps1` 已固定帶）。沒帶的話 server 預期的是 webm/opus 編碼音訊，擴充功能送的是原始 PCM，`LocalWhisperProvider` 會偵測到並提示。

## 驗證（Phase 0-a，需要你本人操作）

> 8000 埠只能有一個 server。先前用過 `npm run fake-server` 的話，要先在那個終端機按 Ctrl+C 關掉，再啟動真的。

1. 啟動後瀏覽器開 <http://localhost:8000>，對著喇叭播中、英、日各一段，確認即時出字。
2. 開工作管理員或 `nvidia-smi` 記下 VRAM 用量。
3. 把可用模型、VRAM、延遲感受記到 `docs/decisions.md`。這步不過，架構要重新決定。

## 協定摘要（以真實 server 實測為準：WhisperLiveKit 0.2.26，2026-11-14）

> ⚠ 官方 `docs/API.md` 說 `lines` 是「確定後就穩定的整句」，**實測不是**。連續說話時整段話是**同一行**，`text` 只會往後長；這是 `src/stt/wlk-normalizer.ts` 必須自己切句的原因。回歸 fixture：`fixtures/wlk-real-continuous.json`、`wlk-real-pause.json`。

| 項目 | 內容 |
|---|---|
| 端點 | `ws://localhost:8000/asr?language=<碼|auto>&mode=full` |
| 送出 | `--pcm-input` 時：raw PCM s16le、16kHz、單聲道，大小不拘；送**空的 binary frame** 表示結束 |
| 第一則回傳 | `{"type":"config","useAudioWorklet":true,"mode":"full"}` |
| 轉錄更新 | 沒有 `type`；`status`（`no_audio_detected` / `active_transcription`）、`lines[]`、`buffer_transcription`（暫定）、`remaining_time_*` |
| `lines[]` | **連續說話 = 同一行一直長大**（text 只會往後長、end 變大）；停頓超過 5 秒（`--pause-segmentation-seconds`）或換講者才開新行 |
| 靜音 | 獨立一行：`speaker: -2`、`text: ""`；時間戳可能與下一行重疊 |
| `buffer_transcription` | 尚未確定的文字，**會被修正**（`Well,` → `Welcome`、`lecture.` → `lesson.`） |
| 時間戳 | `"H:MM:SS.ss"`（有小數），例如 `"0:00:02.36"` |
| 幻覺 | 7 秒靜音後曾冒出 `© BF-WATCH TV 2021`（只出現在 buffer）；由擴充功能端的 STT Guardrail 擋掉 |
| 結束 | 送空 frame → server 吐完 → `{"type":"ready_to_stop"}` → 以 1000 關閉 |
| 閒置 | 60 秒沒收到音訊幀會以 1001 關閉 |
| 額滿 | HTTP 403 拒絕連線 |

擴充功能怎麼把這個串流變成句子：已確定的文字依句末標點切句（太短的單字併入下一句、不切 `2.5`、`Dr.`）、句子時間戳依字元位置內插、行關閉或停止時把沒有句號的尾巴補成 final。

## 效能量測

```powershell
.\.venv\Scripts\python.exe benchmark.py ..\..\fixtures\sample-en.wav ..\..\fixtures\sample-en.txt --lang en
.\.venv\Scripts\python.exe benchmark.py ..\..\fixtures\sample-ja.wav ..\..\fixtures\sample-ja.txt --lang ja
```

需要你提供 `fixtures/sample-en.wav`、`sample-ja.wav`（16kHz 單聲道、約 60 秒）與人工校對的 `.txt`。輸出 WER/CER、首字延遲、「已確定文字落後音訊多少秒」（commit lag）p50/p95/max、結尾排空時間、VRAM 峰值，貼進 `docs/benchmark.md`。跑之前請關掉會占用 GPU 的程式（遊戲等），否則延遲會嚴重失真（見 `docs/benchmark.md`）。

## 授權

- WhisperLiveKit 本體：Apache 2.0（其 README 標示）。
- 本專案預設用 faster-whisper 後端；各後端與模型各自的授權（Whisper、Canary CC-BY-4.0 等）README 沒有全部列出，**換後端前請先查**。

## 常見錯誤

| 症狀 | 處理 |
|---|---|
| 擴充功能顯示「請先啟動 whisper-server」 | server 沒開、port 不是 8000，或被防火牆擋；先用瀏覽器開 <http://localhost:8000> 確認 |
| 提示「沒有以 --pcm-input 啟動」 | 改用 `start.ps1` 啟動 |
| `torch.cuda.is_available()` 為 False | 驅動太舊或裝到 CPU 版；用 `-CudaTag` 換版本重裝 |
| 第一次啟動很久 | 正在下載模型，之後會快取 |
| 連線被拒（403） | server 的連線數已滿，關掉其他 session |
| 靜音/音樂時出現怪字幕 | 不要加 `--no-vad`/`--no-vac`；擴充功能端還有 STT Guardrail 過濾重複與幻覺句 |

## 離線辨識服務（「先錄後處理」模式）

擴充功能的「先錄後處理」模式不連上面的串流伺服器，而是錄完整段音訊後，一次交給這個服務。**與 `start.ps1` 是不同的服務、不同的埠（8002），可以同時開著，也可以只開這個。**

```powershell
cd tools\whisper-server
.\start-offline.ps1                  # 預設 large-v3（int8_float16，約 2.5GB 顯存）、http://localhost:8002
.\start-offline.ps1 -Model small     # 顯存吃緊時
```

- 模型在**第一次請求時才載入**，閒置 5 分鐘後釋放顯存（讓給 Ollama）。large-v3 載入約 5–8 秒。
- `GET /health` 檢查服務；`POST /transcribe?language=ja|en|zh|auto` 上傳 s16le 16kHz 單聲道原始 PCM，以 NDJSON 一行一行回傳 `segment`／`progress`／`done`／`error`。
- 只允許 `chrome-extension://` 來源呼叫，且預設只綁 localhost。
- 為什麼不用串流：同一批日文片段離線解碼比串流準，串流在非語音處會產生幻覺並延遲數秒到十幾秒（`docs/decisions.md`）。
- **已知限制**：音訊整段放記憶體（約每小時 115MB，上限 4 小時）；時間戳在「很長的停頓／靜音夾在一句話裡」時，句子起點可能偏早（實測一句話標成 22–64 秒，實際在約 60 秒附近），所以 `[mm:ss]` 回跳在這種句子可能不準。
