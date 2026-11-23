// Knowledge：CEFR / JLPT 程度標準，作為過濾與提示詞的依據。
import type { Lang, Level } from '../shared/types';

export type Scale = 'cefr' | 'jlpt';

export const CEFR: readonly Level[] = ['A1', 'A2', 'B1', 'B2', 'C1', 'C2'];
export const JLPT: readonly Level[] = ['N5', 'N4', 'N3', 'N2', 'N1']; // 由易到難
export const ALL_LEVELS: readonly Level[] = [...CEFR, ...JLPT];

export const LEVEL_DESCRIPTIONS: Record<Level, string> = {
  A1: 'CEFR A1 beginner: very basic everyday words and phrases',
  A2: 'CEFR A2 elementary: common everyday expressions, simple routine topics',
  B1: 'CEFR B1 intermediate: main points of clear standard speech on familiar matters',
  B2: 'CEFR B2 upper-intermediate: complex texts, abstract and technical topics in own field',
  C1: 'CEFR C1 advanced: demanding texts, implicit meaning, fluent and flexible language',
  C2: 'CEFR C2 proficient: virtually everything heard or read, subtle shades of meaning',
  N5: 'JLPT N5: basic hiragana/katakana, about 100 kanji, simple set phrases',
  N4: 'JLPT N4: basic everyday Japanese, about 300 kanji, simple grammar',
  N3: 'JLPT N3: everyday Japanese at a somewhat more difficult level, about 650 kanji',
  N2: 'JLPT N2: everyday and many real-world situations, about 1000 kanji',
  N1: 'JLPT N1: wide range of situations, abstract and logical texts, about 2000 kanji',
};

export function scaleOf(level: Level): Scale {
  return level.startsWith('N') ? 'jlpt' : 'cefr';
}

/** 日文影片用 JLPT；其他語言用 CEFR（中文沒有對應的 Level，以 CEFR 等級的難度估算）。 */
export function scaleForLang(lang: Lang): Scale {
  return lang === 'ja' ? 'jlpt' : 'cefr';
}

export function levelsOf(scale: Scale): readonly Level[] {
  return scale === 'jlpt' ? JLPT : CEFR;
}

/** 在自己那把尺內的難度順序：0 = 最容易。 */
export function rank(level: Level): number {
  return levelsOf(scaleOf(level)).indexOf(level);
}

// 兩把尺沒有官方的一對一對照，這是常見的粗略對應（N1 ≈ C1 以上）。
const JLPT_TO_CEFR: Record<string, Level> = { N5: 'A1', N4: 'A2', N3: 'B1', N2: 'B2', N1: 'C1' };
const CEFR_TO_JLPT: Record<string, Level> = { A1: 'N5', A2: 'N4', B1: 'N3', B2: 'N2', C1: 'N1', C2: 'N1' };

/** 把程度換成另一把尺的對應等級（同一把尺原樣回傳）。 */
export function convertLevel(level: Level, target: Scale): Level {
  if (scaleOf(level) === target) return level;
  return (target === 'cefr' ? JLPT_TO_CEFR[level] : CEFR_TO_JLPT[level]) as Level;
}

export function isLevel(v: unknown): v is Level {
  return typeof v === 'string' && (ALL_LEVELS as readonly string[]).includes(v);
}
