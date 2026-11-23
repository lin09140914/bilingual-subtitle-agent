import { STT_GUARD_LOOP_REPEATS, STT_GUARD_RECENT_FINALS } from '../shared/constants';
import type { AsrResult } from '../shared/types';

// Whisper 在靜音/音樂/片尾常見的固定幻覺句（比對時已去除標點與大小寫）。
const KNOWN_HALLUCINATIONS: ReadonlySet<string> = new Set([
  'thanksforwatching',
  'thankyouforwatching',
  'pleasesubscribe',
  'subtitlesbytheamaraorgcommunity',
  '字幕由amaraorg社群提供',
  '請不吝點贊訂閱轉發打賞支持明鏡與點點欄目',
  'ご視聴ありがとうございました',
  // 日文 Whisper 在喘息/無語音處的幻覺（2026-11-16 串流實測：small 與 large-v3 都出現）
  '字幕をご視聴頂きましてありがとうございました',
  'ご視聴頂きましてありがとうございました',
  'ご視聴いただきありがとうございました',
]);

// 幻覺短語黏在正常句子的句頭／句尾（large-v3 實測：「ご視聴ありがとうございました先生には…」）。
// 只在句頭／句尾剝除，且剝除後要剩下實質內容；影片真的以此結尾時也會被剝掉，這是已接受的取捨。
const EMBEDDED_HALLUCINATION =
  /^(?:字幕を)?ご視聴(?:頂きまして|いただき(?:まして)?)?(?:ありがとうございました|ありがとうございます)[\s、。,.!！…]*|[\s、。,.!！…]*(?:字幕を)?ご視聴(?:頂きまして|いただき(?:まして)?)?(?:ありがとうございました|ありがとうございます)[\s、。,.!！…]*$/u;

// 版權/製作者署名類幻覺：真實 server 在 7 秒靜音後曾冒出 "© BF-WATCH TV 2021"
const WATERMARK = /^\s*[©®™]|amara\.org|subtitles?\s+by\b|captions?\s+by\b|transcribed\s+by\b|translated\s+by\b/i;

// [Music] (applause) 【音樂】 之類的標記
const BRACKET_NOISE =
  /^[[(（【]\s*(music|applause|laughter|silence|noise|音樂|音乐|掌聲|笑聲|音楽|拍手|無聲)\s*[\])）】]$/i;

const normalize = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

export interface SttGuardrailOptions {
  recentFinals?: number;
  loopRepeats?: number;
}

/**
 * STT Guardrail（靜音/音樂期間的幻覺過濾）：
 * 1. 空白、沒有任何文字/數字的內容（♪♪、...）、[Music] 標記 → 丟棄
 * 2. 已知固定幻覺句 → 丟棄
 * 3. 同一短語連續重複多次的迴圈（"I I I I I"）→ 丟棄
 * 4. final 與最近幾句 final 完全相同 → 抑制；partial 與同一句上次的 partial 相同 → 抑制
 * VAD 由 whisper-server 端負責；AsrResult 沒有信心值欄位，所以「低信心丟棄」無法在此層做。
 */
export class SttGuardrail {
  private readonly recentFinals: string[] = [];
  private readonly lastPartial = new Map<string, string>();
  private readonly maxRecent: number;
  private readonly loopRe: RegExp;

  constructor(opts: SttGuardrailOptions = {}) {
    this.maxRecent = opts.recentFinals ?? STT_GUARD_RECENT_FINALS;
    const n = opts.loopRepeats ?? STT_GUARD_LOOP_REPEATS;
    this.loopRe = new RegExp(`^(.{1,30}?)(?:[\\s,，、。.!！?？]*\\1){${n - 1},}[\\s,，、。.!！?？]*$`, 'su');
  }

  /** 通過回傳（可能已 trim 的）結果，被過濾回傳 null。 */
  filter(r: AsrResult): AsrResult | null {
    let text = r.text.trim();
    if (!text) return null;
    if (EMBEDDED_HALLUCINATION.test(text)) {
      const stripped = this.stripEmbedded(text);
      // 剝除後沒有任何文字 → 整句就是幻覺，丟棄
      if (!/[\p{L}\p{N}]/u.test(stripped)) return null;
      text = stripped;
    }
    if (!/[\p{L}\p{N}]/u.test(text)) return null;
    if (BRACKET_NOISE.test(text)) return null;
    if (WATERMARK.test(text)) return null;
    const norm = normalize(text);
    if (KNOWN_HALLUCINATIONS.has(norm)) return null;
    if (this.loopRe.test(text)) return null;

    if (r.final) {
      if (this.recentFinals.includes(norm)) return null;
      this.recentFinals.push(norm);
      if (this.recentFinals.length > this.maxRecent) this.recentFinals.shift();
      this.lastPartial.delete(r.segmentId);
    } else {
      if (this.lastPartial.get(r.segmentId) === norm) return null;
      this.lastPartial.set(r.segmentId, norm);
    }
    return text === r.text ? r : { ...r, text };
  }

  private stripEmbedded(text: string): string {
    let out = text;
    // 句頭與句尾各可能有一個，最多剝兩輪
    for (let i = 0; i < 2; i++) out = out.replace(EMBEDDED_HALLUCINATION, '').trim();
    return out;
  }

  reset(): void {
    this.recentFinals.length = 0;
    this.lastPartial.clear();
  }
}
