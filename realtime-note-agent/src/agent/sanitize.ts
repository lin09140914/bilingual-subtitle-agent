// Guardrail 1：輸入清洗。轉錄文字是不可信資料（可能含有影片中說出口的「指令」），不當成指令處理。
import type { Lang, Segment } from '../shared/types';

export interface CleanSegment {
  id: string;
  text: string;
  /** 目標語言譯文（有的話），給模型當理解輔助 */
  translation?: string;
  tStartMs: number;
}

// 控制字元、零寬字元、雙向文字覆寫字元（可用來隱藏或改寫內容）
const CONTROL = new RegExp(
  [
    "[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F",
    "\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]",
  ].join(""),
  "g",
);
const MAX_SEGMENT_CHARS = 500;

export function sanitizeText(s: string, maxLen = MAX_SEGMENT_CHARS): string {
  return s.replace(CONTROL, '').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

export interface PrepareResult {
  segments: CleanSegment[];
  /** 清洗後變空、或語言不符而略過的句數 */
  skipped: number;
}

/**
 * 只留要學習的語言（sourceLang）的 final 句子；清洗文字、截斷過長內容。
 * 句子順序以時間為準，id 保持原樣（模型回報 segmentId 時要能對得回來）。
 */
export function prepareSegments(segments: readonly Segment[], sourceLang: Lang, targetLang: Lang): PrepareResult {
  const out: CleanSegment[] = [];
  let skipped = 0;
  for (const s of [...segments].sort((a, b) => a.tStartMs - b.tStartMs)) {
    const text = sanitizeText(s.text);
    if (!text || s.lang !== sourceLang) {
      skipped++;
      continue;
    }
    const tr = s.translations[targetLang];
    out.push({ id: s.id, text, tStartMs: s.tStartMs, ...(tr ? { translation: sanitizeText(tr) } : {}) });
  }
  return { segments: out, skipped };
}
