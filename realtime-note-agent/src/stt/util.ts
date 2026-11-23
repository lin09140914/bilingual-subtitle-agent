import type { Lang, SourceLang } from '../shared/types';

/** Float32（-1..1）→ 16-bit little-endian PCM（WhisperLiveKit `--pcm-input` 與 Gemini Live 都吃這個格式） */
export function floatToInt16(pcm: Float32Array): Int16Array {
  const out = new Int16Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) {
    const s = Math.max(-1, Math.min(1, pcm[i] as number));
    out[i] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
  }
  return out;
}

export function int16ToBase64(samples: Int16Array): string {
  const bytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

/** 指數退避：base * 2^attempt，上限 max，加 0~25% 抖動 */
export function backoffDelay(attempt: number, baseMs: number, maxMs: number, random: () => number = Math.random): number {
  const raw = Math.min(maxMs, baseMs * 2 ** attempt);
  return Math.round(raw * (1 + 0.25 * random()));
}

/** ISO 語言碼 → 本專案支援的 Lang；不支援回傳 undefined */
export function toLang(code: string | undefined | null): Lang | undefined {
  const c = (code ?? '').toLowerCase();
  if (c.startsWith('zh') || c === 'yue' || c === 'cmn') return 'zh';
  if (c.startsWith('ja')) return 'ja';
  if (c.startsWith('en')) return 'en';
  return undefined;
}

/** 依文字的文字系統粗略猜語言（供沒有語言標記的來源使用）。 */
export function guessLang(text: string): Lang {
  if (/[぀-ヿ]/.test(text)) return 'ja'; // 假名
  if (/[一-鿿]/.test(text)) return 'zh';
  return 'en';
}

export function resolveLang(detected: string | undefined | null, sourceLang: SourceLang, text: string): Lang {
  if (sourceLang !== 'auto') return sourceLang;
  return toLang(detected) ?? guessLang(text);
}
