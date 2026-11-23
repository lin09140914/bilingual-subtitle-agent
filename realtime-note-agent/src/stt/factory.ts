import type { STTProvider } from '../shared/stt';
import { GeminiLiveProvider } from './gemini-live-provider';
import { LocalWhisperProvider } from './local-whisper-provider';
import { MockSttProvider, type MockSttEvent } from './mock-stt-provider';
import { OfflineWhisperProvider } from './offline-whisper-provider';

/** 純設定物件：換 STT provider 只改這裡（對應 options 頁的設定），不改程式碼。 */
export interface SttConfig {
  provider: STTProvider['name'];
  localWhisperUrl?: string;
  geminiApiKey?: string;
  geminiModel?: string;
  mockEvents?: readonly MockSttEvent[];
  /** record：先錄後處理（離線辨識）；省略或 realtime：串流 */
  mode?: 'realtime' | 'record';
  offlineWhisperUrl?: string;
}

export function createSttProvider(cfg: SttConfig): STTProvider {
  switch (cfg.provider) {
    case 'local-whisper':
      if (cfg.mode === 'record') return new OfflineWhisperProvider({ url: cfg.offlineWhisperUrl });
      return new LocalWhisperProvider({ url: cfg.localWhisperUrl });
    case 'gemini-live':
      return new GeminiLiveProvider({ apiKey: cfg.geminiApiKey ?? '', model: cfg.geminiModel });
    case 'mock':
      return new MockSttProvider(cfg.mockEvents ?? []);
    case 'browser-whisper':
      throw new Error('瀏覽器內 Whisper（browser-whisper）尚未實作（stretch 項目）。');
  }
}
