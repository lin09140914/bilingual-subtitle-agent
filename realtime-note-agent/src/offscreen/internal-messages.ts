// background → offscreen 的控制訊息。
// 這不是共用契約（src/shared/messages.ts 的 Msg）：stream ID 與 offscreen 生命週期只存在於這兩個環境之間，
// 放在 offscreen 目錄內，不動凍結的契約。offscreen → background 的回報仍使用契約的 Msg。
import type { STTProvider } from '../shared/stt';
import type { SourceLang } from '../shared/types';

export interface SttSettings {
  localWhisperUrl: string;
  geminiApiKey: string;
  geminiModel: string;
  /** 「先錄後處理」模式的離線辨識服務網址 */
  offlineWhisperUrl?: string;
}

export type OffscreenCmd =
  | {
      target: 'offscreen';
      cmd: 'START';
      sessionId: string;
      tabId: number;
      /** tabCapture stream ID：只能用一次、數秒後過期，收到後必須立刻使用 */
      streamId: string;
      sourceLang: SourceLang;
      stt: STTProvider['name'];
      /** record：只錄音，停止時才整段離線辨識；省略 = realtime */
      mode?: 'realtime' | 'record';
      /**
       * offscreen document 只支援 chrome.runtime，讀不到 chrome.storage，
       * 所以由 background 讀設定後隨 START 一起帶過來（金鑰只在內部訊息中傳遞，不寫日誌）。
       */
      sttSettings: SttSettings;
    }
  | { target: 'offscreen'; cmd: 'STOP'; sessionId: string };

export type OffscreenReply = { ok: true } | { ok: false; error: string };

export function isOffscreenCmd(v: unknown): v is OffscreenCmd {
  if (typeof v !== 'object' || v === null) return false;
  const o = v as { target?: unknown; cmd?: unknown };
  return o.target === 'offscreen' && (o.cmd === 'START' || o.cmd === 'STOP');
}
