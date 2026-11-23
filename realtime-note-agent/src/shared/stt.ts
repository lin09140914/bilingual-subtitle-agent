// src/shared/stt.ts — Track B 實作（契約逐字取自規格第 4 節）
import type { AsrResult, SourceLang } from './types';

export type SttState = 'idle' | 'connecting' | 'ready' | 'degraded' | 'error';
export interface STTProvider {
  readonly name: 'local-whisper' | 'gemini-live' | 'browser-whisper' | 'mock';
  start(opts: { sourceLang: SourceLang }): Promise<void>;
  pushAudio(pcm: Float32Array, tCaptureMs: number): void;
  stop(): Promise<void>;
  onResult(cb: (r: AsrResult) => void): void;
  onState(cb: (s: SttState, detail?: string) => void): void;
}
