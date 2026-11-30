// 使用者的程度設定：每種語言分開（看英文影片用 CEFR、日文用 JLPT）。存在 chrome.storage.local 的 `levels`。
import type { Lang, Level } from '../shared/types';
import { levelsOf, scaleForLang } from './levels';

export type LevelSettings = Record<Lang, Level>;

export const LEVELS_STORAGE_KEY = 'levels';
export const DEFAULT_LEVELS: LevelSettings = { en: 'B1', ja: 'N3', zh: 'B1' };

/** 讓使用者自己對號入座的中文說明 */
export const LEVEL_LABELS_ZH: Record<Level, string> = {
  A1: 'A1　入門：只懂最基本的單字和招呼',
  A2: 'A2　初級：聽得懂簡單的日常對話',
  B1: 'B1　中級：熟悉話題能抓到重點（約多益 550–780）',
  B2: 'B2　中高級：能跟上多數影片與專業話題（約多益 785–940）',
  C1: 'C1　高級：能理解言外之意、長篇複雜內容',
  C2: 'C2　精通：幾乎都聽得懂',
  N5: 'N5　入門：假名與約 100 個漢字',
  N4: 'N4　初級：基本日常會話，約 300 漢字',
  N3: 'N3　中級：日常日語大致理解，約 650 漢字',
  N2: 'N2　中高級：新聞與一般情境，約 1000 漢字',
  N1: 'N1　高級：抽象、邏輯性內容，約 2000 漢字',
};

/** 儲存區讀到的任意值整理成合法設定；不認得或尺度不對的值退回預設。 */
export function normalizeLevels(raw: unknown): LevelSettings {
  const o = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  const pick = (lang: Lang): Level => {
    const v = o[lang];
    return typeof v === 'string' && (levelsOf(scaleForLang(lang)) as readonly string[]).includes(v) ? (v as Level) : DEFAULT_LEVELS[lang];
  };
  return { en: pick('en'), ja: pick('ja'), zh: pick('zh') };
}

export interface KeyValueStorage {
  get(key: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}

export async function loadLevels(storage: KeyValueStorage): Promise<LevelSettings> {
  try {
    return normalizeLevels((await storage.get(LEVELS_STORAGE_KEY))[LEVELS_STORAGE_KEY]);
  } catch {
    return { ...DEFAULT_LEVELS };
  }
}

export async function saveLevel(storage: KeyValueStorage, lang: Lang, level: Level): Promise<LevelSettings> {
  const next = normalizeLevels({ ...(await loadLevels(storage)), [lang]: level });
  await storage.set({ [LEVELS_STORAGE_KEY]: next });
  return next;
}
