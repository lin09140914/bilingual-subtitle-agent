# 即時翻譯筆記 Agent（Chrome 擴充功能）

擷取目前分頁的聲音，在本機轉成文字、翻譯並顯示雙語字幕，再由 Agent 依你的程度整理成語言學習筆記，寫進 Obsidian 資料夾。沒有字幕的影片也能用。辨識與翻譯預設都跑在自己的電腦上，不需要付費 API。

```mermaid
flowchart LR
  A[分頁音訊<br/>tabCapture] --> B[語音轉文字<br/>本機 Whisper]
  B --> C[翻譯<br/>本機 Ollama]
  C --> D[影片上的雙語字幕]
  B --> E[歷史紀錄<br/>只存文字]
  E --> F[筆記 Agent]
  F --> G[Obsidian 資料夾<br/>筆記 / 單字 / 單字表]
```

## 功能

- **兩種辨識模式**：即時（邊看邊翻）；先錄後處理（停止後整段辨識，較準，日文建議使用）。
- **雙語字幕**覆蓋在影片上；停止後重看影片時依時間顯示。
- **歷史紀錄**：每次擷取自動存檔，可匯出 SRT 與逐字稿。
- **筆記中心**：依各語言程度（CEFR / JLPT）抽出單字、文法、慣用語，附用法、例句與對話範例（AI 生成）；一詞一則筆記並互相連結，自動維護 `單字表.md`。

## 需求

- Windows、NVIDIA 顯卡（開發環境：RTX 4060 Laptop 8GB）
- Chrome 116 以上
- Node.js 22、[uv](https://docs.astral.sh/uv/)、[Ollama](https://ollama.com)

## 安裝

以下指令都在 `realtime-note-agent/` 內執行（PowerShell）。

### 1. 語音辨識（只需安裝一次）

```powershell
cd tools\whisper-server
.\install.ps1
```

### 2. 翻譯與筆記模型

```powershell
ollama pull qwen3.5:4b    # 即時翻譯
ollama pull qwen3.5:9b    # 筆記（品質較好、較慢；沒裝就用 4b）
setx OLLAMA_ORIGINS "chrome-extension://*"
```

設完 `OLLAMA_ORIGINS` 要**完全結束並重新啟動 Ollama**，否則擴充功能會收到 403。細節見 [docs/ollama.md](docs/ollama.md)。

### 3. 建置並載入擴充功能

```powershell
npm install
npm run build
```

Chrome 開 `chrome://extensions` → 開啟「開發人員模式」→「載入未封裝項目」→ 選 `dist` 資料夾。

## 使用

1. 啟動辨識服務（在 `tools\whisper-server`，依模式二選一或都開）：
   ```powershell
   .\start.ps1             # 即時模式，埠 8000
   .\start-offline.ps1     # 先錄後處理，埠 8002
   ```
2. 在有聲音的影片分頁點擴充功能圖示，選模式與語言，按「開始」；看完按「停止」。
3. 按「開啟筆記中心」：設定程度、選筆記資料夾（建議選 Obsidian vault 裡的一個資料夾）、產生筆記。
4. 學會的詞，把它的詞彙筆記裡 `status: learning` 改成 `status: known`。

## 開發

```powershell
npm run typecheck
npm run lint
npm test
npm run fake-server     # 假的辨識伺服器，不需要 GPU
```

連真實模型或伺服器的測試預設跳過，用環境變數開啟（見各 `tests/integration/*-live.test.ts` 開頭的說明）。

## Agent 的組成

| 課程概念 | 位置 |
|---|---|
| 感知 | `src/audio/`、`src/stt/` |
| LLM / Prompt | `src/llm/`、`src/translate/prompt.ts`、`src/agent/prompt.ts` |
| Knowledge | CEFR / JLPT 程度標準（`src/agent/levels.ts`） |
| Memory | 已掌握單字、詞彙庫、翻譯快取、歷史紀錄 |
| Tool | 抽取、程度過濾、查已掌握、延伸內容、匯出與寫入資料夾 |
| Workflow | [docs/workflow.md](docs/workflow.md) |
| Guardrail | STT 幻覺過濾、輸入清洗、schema 驗證與重試降級、內容落地檢查、檔案路徑限制 |

## 文件

- [docs/workflow.md](docs/workflow.md)：筆記 Agent 流程與 Guardrail 的能力和限制
- [docs/decisions.md](docs/decisions.md)：查證紀錄、設計決定、實測踩到的問題
- [docs/benchmark.md](docs/benchmark.md)：延遲與品質數據
- [docs/chrome-test-checklist.md](docs/chrome-test-checklist.md)：手動測試清單
- [STATUS.md](STATUS.md)：目前進度與未驗證項目

## 已知限制

- AI 生成的翻譯、用法與例句可能有錯；小模型的日文解說與難度標籤特別不可靠。
- GPU 同時被其他程式占用時，辨識延遲會明顯惡化。
- 靜音或背景雜音時 Whisper 可能產生幻覺文字（有過濾，但不完全）。
- 受 DRM 保護的串流不保證能擷取。
- Gemini 備援寫好了但沒有用真實金鑰驗證。
- 尚未做：options 頁、side panel、次要翻譯語言、真人語音的錯誤率評測。

## 隱私與使用範圍

音訊只在記憶體中處理、不寫入磁碟；歷史紀錄只存文字。預設情況下音訊與文字不離開你的電腦（改用 Gemini 備援時會送到 Google）。僅供個人學習使用，請遵守各網站的使用條款，不要散布擷取的內容。
