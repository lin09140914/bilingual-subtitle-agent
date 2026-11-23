// 字幕軌：把一次擷取的句子（擷取時間軸）換成「影片時間軸」上的字幕條，供覆蓋層在重看影片時依 currentTime 顯示。
// 純函式、無 DOM；background 用它建軌，覆蓋層只 import 這裡的型別（避免兩個入口共用同一個執行期模組）。
import type { Lang, Segment } from './types';

/** 影片時間軸上的一條字幕 */
export interface Cue {
  startSec: number;
  endSec: number;
  text: string;
  /** 目標語言譯文；沒有（翻譯失敗、或原文本來就是目標語言）時省略 */
  translation?: string;
}

/** background → 覆蓋層（注入的 content script）的控制訊息；不屬於凍結契約 */
export type OverlayCmd =
  /** live：擷取期間即時顯示（record 模式為 false：錄音時沒有辨識結果，處理期間湧入的句子也不該閃過畫面） */
  | { target: 'overlay'; cmd: 'CONFIG'; sessionId: string; targetLang: Lang; live: boolean }
  /** 擷取結束後送出完整字幕軌：之後重看影片就依影片時間顯示 */
  | { target: 'overlay'; cmd: 'TRACK'; sessionId: string; cues: Cue[] }
  | { target: 'overlay'; cmd: 'CLEAR' };

/** 單條字幕最長顯示秒數：辨識時間戳在長喘息處起點會偏早，超過就以「結尾」為準往前取這麼長 */
export const CUE_MAX_SEC = 8;
/** 單條字幕最短顯示秒數（太短來不及讀） */
export const CUE_MIN_SEC = 1.2;

/**
 * 句子 → 字幕軌。
 * - 起訖用 `videoTimeAt` 換成影片時間；換不出來（沒有影片時鐘）的句子略過。
 * - 起訖時間差超過 CUE_MAX_SEC：以結尾為準，只取最後 CUE_MAX_SEC 秒（離線辨識的起點在長喘息處會偏早）。
 * - 太短的延長到 CUE_MIN_SEC；下一條開始前一定結束（不重疊）。
 */
export function buildCues(
  segments: readonly Segment[],
  videoTimeAt: (captureMs: number) => number | undefined,
  targetLang: Lang,
): Cue[] {
  const cues: Cue[] = [];
  for (const s of segments) {
    const text = s.text.trim();
    if (!text) continue;
    const a = videoTimeAt(s.tStartMs);
    const b = videoTimeAt(s.tEndMs);
    if (a === undefined && b === undefined) continue;
    let start = a ?? (b as number);
    let end = b ?? start + CUE_MIN_SEC;
    if (end < start) [start, end] = [end, start];
    if (end - start > CUE_MAX_SEC) start = end - CUE_MAX_SEC;
    if (end - start < CUE_MIN_SEC) end = start + CUE_MIN_SEC;
    const t = s.translations[targetLang]?.trim();
    cues.push({
      startSec: round2(start),
      endSec: round2(end),
      text,
      ...(t && t !== text ? { translation: t } : {}),
    });
  }
  cues.sort((x, y) => x.startSec - y.startSec);
  for (let i = 0; i + 1 < cues.length; i++) {
    const cur = cues[i] as Cue;
    const next = cues[i + 1] as Cue;
    if (cur.endSec > next.startSec) cur.endSec = Math.max(cur.startSec, next.startSec);
  }
  return cues.filter((c) => c.endSec > c.startSec);
}

const round2 = (n: number): number => Math.round(n * 100) / 100;
