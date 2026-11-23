# 契約修改請求

契約（`src/shared/`）在 Phase 0 凍結，任何 track 不得單方面修改。需要改的寫在這裡，由你確認後才動。

## 請求 1：影片時間與擷取時間的對應（2026-11-14，來自 spike 實測 #10）

**問題**
`Msg.VIDEO_CLOCK` 只有 `videoTimeAtStartSec`（擷取開始時影片 `currentTime`）。`NoteItem.videoTimeSec` 若用
`videoTimeAtStartSec + tStartMs / 1000` 推算，在以下情況會對不上影片：

- 暫停：實測 tabCapture 暫停時仍持續送靜音樣本，擷取時間軸照常前進，影片時間停住。
- 拖曳進度條（seek）。
- 非 1 倍速播放。
- 影片緩衝、廣告插播。

實測紀錄：影片在約 6 秒處暫停，server 回報 `6.0-8.0s`、`8.0-10.0s`、`10.0-12.0s` 皆為 `SILENT`，時間軸連續。

**建議（任選其一）**

A. `VIDEO_CLOCK` 改為定期回報樣本點：`{ t: 'VIDEO_CLOCK', sessionId, samples: Array<{ captureMs: number; videoTimeSec: number }>, url, title }`，
   content script 每 1–2 秒回報一次（`captureMs` 為相對擷取開始的毫秒，用 `performance.now()` 與擷取開始時間對齊）。
   筆記與字幕以最接近的樣本點做線性內插。

B. 維持現狀，但把「暫停/seek 之後時間會漂移」列為已知限制。成本最低，但 `[mm:ss]` 回跳連結在暫停過的影片上會不準。

**影響範圍**：`messages.ts`（訊息型別）、Track E（content script 回報）、Track D（`videoTimeSec` 的計算）。Track A/B 不受影響。

**目前狀態**：✅ 使用者於 2026-11-14 核准方案 A，已實作。

**實際契約變更**
- `types.ts` 新增 `VideoClockSample { captureMs, videoTimeSec, rate, jump? }` 與 `VideoClockWireSample`（以 `epochMs` 取代 `captureMs`，因為 content script 不知道擷取何時開始，由 background 換算）。
- `messages.ts`：`VIDEO_CLOCK` 由 `{ videoTimeAtStartSec, url, title }` 改為 `{ samples: VideoClockWireSample[], url, title }`。
- 與建議不同之處：樣本多了 `rate`（暫停/緩衝為 0、倍速為 playbackRate）與 `jump`（拖曳進度條後的第一點）。只有 `captureMs` + `videoTimeSec` 兩個欄位時，暫停起點與拖曳點內插會有最多一個回報間隔的誤差；有了這兩欄，誤差只剩事件之間的量化誤差。
- `Session.videoTimeAtStartSec` 保留，由第一批樣本內插 `captureMs = 0` 後填入。
- 內插工具 `src/shared/video-clock.ts`（`videoTimeAt`、`formatMmSs`）不是契約，供 Track D/E 使用。

**回報方式**：background 在擷取成功後以 `chrome.scripting` 把 `video-clock-reporter.js` 注入分頁（含 iframe），用 activeTab 即可，不需要 `<all_urls>`；新增 `scripting` 權限。每秒回報，並在 pause/play/緩衝/倍速/拖曳當下補一點。

**限制**：iframe 內與主頁面各有影片時，各 frame 都會回報，樣本可能交錯；目前沒有去重。最後一個樣本之後超過 5 秒沒有新資料，`videoTimeAt` 回傳 `undefined` 而不是繼續外推。
