// 使用者在 popup 開始前選的設定：模式、影片語言、翻譯目標語言。
// 存在 chrome.storage.local（鍵名與 background 既有的 sourceLang / targetLang 相同），
// 所以 background 不用改讀取邏輯。契約（types.ts）沒動：Lang 仍是 zh/en/ja。
import type { Lang, SourceLang } from './types';

/** realtime：邊看邊翻（串流辨識）；record：先錄音，停止後離線辨識再逐句翻譯 */
export type CaptureMode = 'realtime' | 'record';

export interface UiSettings {
  mode: CaptureMode;
  sourceLang: SourceLang;
  targetLang: Lang;
  /** 在影片上顯示字幕（覆蓋層） */
  subtitles: boolean;
}

export const DEFAULT_UI_SETTINGS: UiSettings = { mode: 'realtime', sourceLang: 'auto', targetLang: 'zh', subtitles: true };

export const MODE_OPTIONS: ReadonlyArray<{ value: CaptureMode; label: string; available: boolean; hint: string }> = [
  { value: 'realtime', label: '即時（邊看邊翻）', available: true, hint: '字幕即時出現；日文背景雜音多時可能延遲或誤辨' },
  { value: 'record', label: '先錄後處理', available: true, hint: '邊看邊錄音，按「停止」後才辨識與翻譯（較準，日文建議）。需先執行 start-offline.ps1' },
];

export const SOURCE_LANG_OPTIONS: ReadonlyArray<{ value: SourceLang; label: string }> = [
  { value: 'auto', label: '自動偵測' },
  { value: 'ja', label: '日文' },
  { value: 'en', label: '英文' },
  { value: 'zh', label: '中文' },
];

export const TARGET_LANG_OPTIONS: ReadonlyArray<{ value: Lang; label: string }> = [
  { value: 'zh', label: '繁體中文' },
  { value: 'en', label: '英文' },
  { value: 'ja', label: '日文' },
];

const MODES = new Set<string>(MODE_OPTIONS.map((o) => o.value));
const SOURCES = new Set<string>(SOURCE_LANG_OPTIONS.map((o) => o.value));
const TARGETS = new Set<string>(TARGET_LANG_OPTIONS.map((o) => o.value));

/** 把儲存區讀到的任意值整理成合法設定；不認得的值退回預設（舊版本或被竄改的資料都不該讓 popup 壞掉） */
export function normalizeUiSettings(raw: Partial<Record<keyof UiSettings, unknown>> | undefined): UiSettings {
  const d = DEFAULT_UI_SETTINGS;
  return {
    mode: typeof raw?.mode === 'string' && MODES.has(raw.mode) ? (raw.mode as CaptureMode) : d.mode,
    sourceLang: typeof raw?.sourceLang === 'string' && SOURCES.has(raw.sourceLang) ? (raw.sourceLang as SourceLang) : d.sourceLang,
    targetLang: typeof raw?.targetLang === 'string' && TARGETS.has(raw.targetLang) ? (raw.targetLang as Lang) : d.targetLang,
    subtitles: typeof raw?.subtitles === 'boolean' ? raw.subtitles : d.subtitles,
  };
}

/** 回傳不能開始的原因；可以開始則回傳 null。 */
export function validateUiSettings(s: UiSettings): string | null {
  const mode = MODE_OPTIONS.find((o) => o.value === s.mode);
  if (!mode?.available) return '這個模式尚未開放，請改選「即時」。';
  if (s.sourceLang !== 'auto' && s.sourceLang === s.targetLang) return '影片語言與翻譯語言相同，不需要翻譯；請改選不同的語言。';
  return null;
}
