// src/shared/audio.ts — Track A 實作（契約逐字取自規格第 4 節）
export type CaptureState = 'idle' | 'starting' | 'capturing' | 'error';
export interface AudioSource {
  start(opts: { tabId: number }): Promise<void>;
  stop(): Promise<void>;
  /** pcm: 16kHz mono Float32；tCaptureMs 相對擷取開始 */
  onFrame(cb: (pcm: Float32Array, tCaptureMs: number) => void): void;
  onState(cb: (s: CaptureState, detail?: string) => void): void;
}
