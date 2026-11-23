# 用本機 Ollama 翻譯

翻譯預設走本機 Ollama：免費、離線、文字不離開這台電腦。Gemini 只是可選的備援。

## 一次性設定：允許擴充功能連線（必做）

Ollama 預設會**拒絕**瀏覽器擴充功能的連線（回 HTTP 403）。需要設定環境變數後**完全結束並重新啟動 Ollama**：

```powershell
setx OLLAMA_ORIGINS "chrome-extension://*"
```

1. 執行上面的指令（只對新開的程式生效）。
2. 在工作列右下角的 Ollama 圖示按右鍵 →「Quit Ollama」，再從開始選單重新開啟。
3. 驗證（回 200 代表成功，回 403 代表還沒生效）：

```powershell
(Invoke-WebRequest -UseBasicParsing http://localhost:11434/api/tags -Headers @{Origin='chrome-extension://abc'}).StatusCode
```

沒做這步時，擴充功能的 Console 會出現：`Ollama 拒絕了擴充功能的連線（403）…請把環境變數 OLLAMA_ORIGINS 設為 chrome-extension://*`。

## 選模型

在 service worker 的 Console 設定（存在 `chrome.storage.local`）：

```js
chrome.storage.local.set({ ollamaModel: 'qwen3.5:4b' })   // 預設
chrome.storage.local.set({ ollamaModel: 'qwen3.5:9b' })   // 品質較好，但吃更多 VRAM
chrome.storage.local.set({ llmProvider: 'off' })          // 不翻譯
chrome.storage.local.set({ llmProvider: 'gemini', geminiApiKey: '…' })  // 改用 Gemini（未驗證）
```

| 模型 | 大小 | 載入後 VRAM | 暖機後延遲（final → 譯文 p50 / p95） | 備註 |
|---|---|---|---|---|
| qwen3.5:4b | 3.3 GB | 約 3.3 GB | 863 / 1025 ms | 預設。8GB 顯卡可與 Whisper 共用。注入測試那句會翻成簡體字 |
| qwen3.5:9b | 6.6 GB | 約 5.2 GB | 1096 / 1317 ms | 品質較好，但只剩約 1GB，**放不下 Whisper small**，會讓某一邊被擠到 CPU 而變慢 |

完整數據與測試條件見 `docs/benchmark.md`。

## 已知行為

- **冷啟動 12–16 秒**：模型第一次載入 VRAM 很慢。擷取開始時會先預熱（送一個只產生 1 個 token 的請求），並設 `keep_alive: 30m` 讓模型常駐。
- **thinking 模型要關閉思考**（`think: false`），否則每句會多想很久；程式已帶上。
- **輸出被 JSON schema 約束**成固定長度的字串陣列，管線仍會再驗證長度與順序，不符就重試。
- **帶上下文時，4b 會把日文句子「改寫成另一句日文」而不是翻成中文**（實測 5/6 失敗）。修法是把任務提醒放在使用者訊息 JSON 的最後一個欄位，之後 0/6 失敗。9b 不受影響。
- 翻譯失敗時只顯示原文，不阻塞後面的句子；Ollama 沒開或設定錯誤時會暫停呼叫 10 秒再自動重試。

## 疑難排解

| 症狀 | 處理 |
|---|---|
| 403 / `OLLAMA_ORIGINS` 提示 | 照上面「一次性設定」，並確認有完全結束 Ollama |
| `無法連線到 Ollama` | Ollama 沒在執行：開啟 Ollama 應用程式，或 `ollama serve` |
| `找不到模型` | `ollama pull qwen3.5:4b` |
| 第一句譯文特別慢 | 模型冷啟動，正常；之後會常駐 30 分鐘 |
| 翻譯和辨識都變慢 | VRAM 不夠，兩邊搶；改用 4b，或把 Whisper 換小模型 |
