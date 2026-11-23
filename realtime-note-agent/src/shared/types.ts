// 共用契約（逐字取自 realtime-note-agent-spec.md 第 4 節，Phase 0 凍結，不得單方面修改）
export type Lang = 'zh' | 'en' | 'ja';
export type SourceLang = Lang | 'auto';
export type Level = 'A1' | 'A2' | 'B1' | 'B2' | 'C1' | 'C2' | 'N5' | 'N4' | 'N3' | 'N2' | 'N1';

export interface Session {
  id: string;
  url: string;
  title: string;
  startedAt: number; // epoch ms
  videoTimeAtStartSec?: number; // 擷取開始時影片 currentTime，供筆記回跳；非影片頁可省略
  sourceLang: SourceLang;
  targetLang: Lang;
}

export interface AsrResult {
  segmentId: string; // 同一句的 partial/final 共用
  text: string;
  lang: Lang;
  final: boolean;
  tStartMs: number; // 相對於擷取開始
  tEndMs: number;
}

export interface Segment {
  id: string; // = segmentId
  sessionId: string;
  tStartMs: number;
  tEndMs: number;
  text: string;
  lang: Lang;
  translations: Partial<Record<Lang, string>>;
  status: 'pending' | 'done' | 'failed';
}

// ── 影片時間對應（契約修改請求 1，使用者於 2026-11-14 核准方案 A）──
/**
 * 一個「擷取時間 ↔ 影片時間」的對照點。暫停、拖曳進度條、倍速都會讓兩條時間軸漂移，
 * 所以定期（以及在 pause/play/seek/ratechange 當下）回報，由 `videoTimeAt()` 內插。
 */
export interface VideoClockSample {
  captureMs: number; // 相對擷取開始
  videoTimeSec: number; // 影片 currentTime
  /** 影片時間每經過 1 秒真實時間前進幾秒；暫停、緩衝、結束為 0，倍速為 playbackRate */
  rate: number;
  /** 拖曳進度條後的第一個點：不要與前一點內插，前一點沿用它的 rate 外推 */
  jump?: boolean;
}

/** content script 回報用：還不知道擷取開始時間，所以帶絕對時間，由 background 換算成 captureMs */
export type VideoClockWireSample = Omit<VideoClockSample, 'captureMs'> & { epochMs: number };

export type NoteKind = 'vocab' | 'grammar' | 'idiom';
export interface NoteItem {
  kind: NoteKind;
  surface: string;
  reading?: string;
  meaning_zh: string;
  level: Level;
  example: string; // 取自轉錄原句
  segmentId: string;
  videoTimeSec?: number; // 可回跳時顯示 [mm:ss] 連結
}
