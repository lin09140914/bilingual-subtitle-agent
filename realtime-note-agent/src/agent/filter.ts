// Tool：filter_by_level —— 依學習者程度過濾（CEFR / JLPT 為依據）。
import type { Lang, Level, NoteItem } from '../shared/types';
import { convertLevel, rank, scaleForLang } from './levels';

export interface FilterOptions {
  /**
   * 允許比學習者程度低幾級的項目。預設 0：只留「等於或高於」學習者程度的（低於的視為已會）。
   * 例如 B1 學習者預設保留 B1、B2、C1、C2；設 1 則連 A2 也保留。
   */
  below?: number;
}

/**
 * 學習者的程度和影片語言的尺度不同時（例如 B1 學習者看日文影片），先用粗略對應換算（B1 ≈ N3）。
 * 項目的 level 在抽取時已被轉成該語言的尺度。
 */
export function filterByLevel(
  items: readonly NoteItem[],
  userLevel: Level,
  sourceLang: Lang,
  opts: FilterOptions = {},
): { kept: NoteItem[]; removed: number } {
  const scale = scaleForLang(sourceLang);
  const threshold = rank(convertLevel(userLevel, scale)) - (opts.below ?? 0);
  const kept = items.filter((it) => rank(convertLevel(it.level, scale)) >= threshold);
  return { kept, removed: items.length - kept.length };
}
