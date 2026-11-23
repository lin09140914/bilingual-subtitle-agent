// src/shared/messages.ts — 所有跨環境訊息（契約逐字取自規格第 4 節；type guard 為附加實作）
import type { CaptureState } from './audio';
import type { STTProvider, SttState } from './stt';
import type { AsrResult, Lang, Level, NoteItem, Segment, SourceLang, VideoClockWireSample } from './types';

export type Msg =
  | { t: 'CAPTURE_START'; tabId: number; sourceLang: SourceLang; targetLang: Lang; stt: STTProvider['name'] }
  | { t: 'CAPTURE_STOP'; sessionId: string }
  | { t: 'CAPTURE_STATUS'; sessionId: string; audio: CaptureState; stt: SttState; detail?: string }
  | { t: 'VIDEO_CLOCK'; sessionId: string; samples: VideoClockWireSample[]; url: string; title: string } // content → bg（定期回報）
  | { t: 'ASR_RESULT'; sessionId: string; result: AsrResult } // offscreen → bg
  | { t: 'TRANSLATION_UPDATE'; sessionId: string; segments: Segment[] } // bg → content/ui
  | { t: 'NOTES_REQUEST'; sessionId: string; level: Level; langPair: [Lang, Lang] }
  | { t: 'NOTES_PROGRESS'; sessionId: string; done: number; total: number }
  | { t: 'NOTES_READY'; sessionId: string; items: NoteItem[]; markdown: string }
  | { t: 'ERROR'; scope: 'audio' | 'stt' | 'translate' | 'notes'; message: string; retryable: boolean };

const MSG_TYPES: ReadonlySet<string> = new Set([
  'CAPTURE_START',
  'CAPTURE_STOP',
  'CAPTURE_STATUS',
  'VIDEO_CLOCK',
  'ASR_RESULT',
  'TRANSLATION_UPDATE',
  'NOTES_REQUEST',
  'NOTES_PROGRESS',
  'NOTES_READY',
  'ERROR',
]);

/** 最基本的 type guard：確認是帶有已知 `t` 的物件。欄位細節由各接收端自行驗證。 */
export function isMsg(value: unknown): value is Msg {
  if (typeof value !== 'object' || value === null) return false;
  const t = (value as { t?: unknown }).t;
  return typeof t === 'string' && MSG_TYPES.has(t);
}

export function isMsgOfType<T extends Msg['t']>(value: unknown, t: T): value is Extract<Msg, { t: T }> {
  return isMsg(value) && value.t === t;
}
