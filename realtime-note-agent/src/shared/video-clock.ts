// 擷取時間 → 影片時間的內插（純函式工具，不是契約）。Track D 算 `NoteItem.videoTimeSec`、Track E 對齊字幕都用它。
import type { VideoClockSample } from './types';

/** 最後一個樣本之後超過這麼久都沒有新樣本，就視為「不知道」而不是繼續外推 */
export const VIDEO_CLOCK_MAX_EXTRAPOLATE_MS = 5000;

/**
 * 回傳擷取時間 `captureMs` 對應的影片時間（秒）；沒有樣本（非影片頁）或資料過舊時回傳 undefined。
 * `samples` 必須依 captureMs 遞增排序（`insertVideoClockSample` 會維持）。
 */
export function videoTimeAt(samples: readonly VideoClockSample[], captureMs: number): number | undefined {
  const first = samples[0];
  if (!first) return undefined;

  if (captureMs <= first.captureMs) {
    return Math.max(0, first.videoTimeSec - ((first.captureMs - captureMs) / 1000) * first.rate);
  }

  // 找最後一個 captureMs <= 目標 的樣本
  let lo = 0;
  let hi = samples.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((samples[mid] as VideoClockSample).captureMs <= captureMs) lo = mid;
    else hi = mid - 1;
  }
  const a = samples[lo] as VideoClockSample;
  const b = samples[lo + 1];

  const extrapolate = () => a.videoTimeSec + ((captureMs - a.captureMs) / 1000) * a.rate;
  if (!b) return captureMs - a.captureMs > VIDEO_CLOCK_MAX_EXTRAPOLATE_MS ? undefined : extrapolate();
  if (b.jump || b.captureMs === a.captureMs) return extrapolate(); // 拖曳點：前一段沿用前一點的速率
  const ratio = (captureMs - a.captureMs) / (b.captureMs - a.captureMs);
  return a.videoTimeSec + (b.videoTimeSec - a.videoTimeSec) * ratio;
}

/**
 * 依 captureMs 排序插入；同一個 captureMs 的舊樣本會被新的取代，但 `jump` 標記要保留：
 * seeked 與緊接著的 playing 事件常落在同一毫秒，不能讓後到的樣本把不連續標記蓋掉。回傳新陣列。
 */
export function insertVideoClockSample(samples: readonly VideoClockSample[], s: VideoClockSample): VideoClockSample[] {
  const prev = samples.find((x) => x.captureMs === s.captureMs);
  const merged: VideoClockSample = prev?.jump && !s.jump ? { ...s, jump: true } : s;
  const out = samples.filter((x) => x.captureMs !== s.captureMs);
  out.push(merged);
  out.sort((x, y) => x.captureMs - y.captureMs);
  return out;
}

/** 秒數 → `mm:ss`（超過一小時為 `h:mm:ss`），給筆記的回跳連結文字用 */
export function formatMmSs(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${String(m).padStart(2, '0')}:${ss}`;
}
