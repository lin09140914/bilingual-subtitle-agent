// 字幕覆蓋層的純邏輯（無 DOM）：即時字幕緩衝、依影片時間找字幕條。
// 注意：這個檔案只給覆蓋層入口 import；background 不要 import 它（會造成兩個入口共用 chunk，注入腳本就不是單一檔案了）。
import type { Cue } from '../shared/subtitle-track';

export interface LiveLine {
  id: string;
  text: string;
  translation?: string;
  /** 最近一次更新的時間（ms） */
  at: number;
}

/**
 * 即時字幕緩衝：final 一到先顯示原文，譯文回來再補上；最多同時顯示 maxLines 句，
 * 超過 holdMs 沒更新就淡出。
 */
export class LiveSubtitleBuffer {
  private lines: LiveLine[] = [];
  private readonly maxLines: number;
  private readonly holdMs: number;

  constructor(opts: { maxLines?: number; holdMs?: number } = {}) {
    this.maxLines = opts.maxLines ?? 2;
    this.holdMs = opts.holdMs ?? 7000;
  }

  upsertOriginal(id: string, text: string, now: number): void {
    const t = text.trim();
    if (!t) return;
    const found = this.lines.find((l) => l.id === id);
    if (found) {
      if (found.text !== t) delete found.translation; // 文字被修正：舊譯文作廢
      found.text = t;
      found.at = now;
    } else {
      this.lines.push({ id, text: t, at: now });
    }
    // 只保留最新的幾句（多留一些，避免譯文晚到時句子已被擠掉而無處回填）
    if (this.lines.length > this.maxLines * 4) this.lines.splice(0, this.lines.length - this.maxLines * 4);
  }

  /** 回填譯文；對應的句子不在緩衝內（或文字已不同）就忽略。 */
  setTranslation(id: string, text: string, translation: string, now: number): boolean {
    const l = this.lines.find((x) => x.id === id);
    const tr = translation.trim();
    if (!l || l.text !== text.trim() || !tr) return false;
    l.translation = tr;
    l.at = now;
    return true;
  }

  visible(now: number): LiveLine[] {
    return this.lines.filter((l) => now - l.at < this.holdMs).slice(-this.maxLines);
  }

  clear(): void {
    this.lines = [];
  }
}

/**
 * 依影片時間找該顯示的字幕條（cues 已依 startSec 排序、不重疊）。
 * slack：結束後仍多留幾秒，避免 timeupdate 抖動造成閃爍。
 */
export function findCue(cues: readonly Cue[], t: number, slack = 0.25): Cue | null {
  let lo = 0;
  let hi = cues.length - 1;
  let idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if ((cues[mid] as Cue).startSec <= t) {
      idx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (idx < 0) return null;
  const c = cues[idx] as Cue;
  return t <= c.endSec + slack ? c : null;
}

/** 這個 frame 要不要顯示字幕：只有「含主要影片」的 frame 顯示（避免 iframe 內外重複）。 */
export function shouldRenderInFrame(hasMainVideo: boolean): boolean {
  return hasMainVideo;
}

/** 依影片寬度決定字級（px），夾在合理範圍。 */
export function fontSizeFor(videoWidth: number): number {
  return Math.max(14, Math.min(40, Math.round(videoWidth * 0.024)));
}
