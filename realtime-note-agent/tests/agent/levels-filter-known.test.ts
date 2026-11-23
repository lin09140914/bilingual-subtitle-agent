import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import { filterByLevel } from '../../src/agent/filter';
import {
  dropKnownWords,
  IndexedDbKnownWords,
  InMemoryKnownWords,
  knownKey,
  normalizeSurface,
  type KnownWordsStore,
} from '../../src/agent/known-words';
import { convertLevel, isLevel, rank, scaleForLang, scaleOf } from '../../src/agent/levels';
import type { Lang, Level, NoteItem } from '../../src/shared/types';

const item = (surface: string, level: Level, extra: Partial<NoteItem> = {}): NoteItem => ({
  kind: 'vocab',
  surface,
  meaning_zh: '義',
  level,
  example: `${surface} here`,
  segmentId: 's1',
  ...extra,
});

describe('levels（Knowledge：CEFR / JLPT）', () => {
  it('尺度與難度順序：CEFR A1<…<C2，JLPT N5<…<N1', () => {
    expect(scaleOf('B1')).toBe('cefr');
    expect(scaleOf('N3')).toBe('jlpt');
    expect(rank('A1')).toBeLessThan(rank('C2'));
    expect(rank('N5')).toBeLessThan(rank('N1'));
    expect(['A1', 'A2', 'B1', 'B2', 'C1', 'C2'].map((l) => rank(l as Level))).toEqual([0, 1, 2, 3, 4, 5]);
    expect(['N5', 'N4', 'N3', 'N2', 'N1'].map((l) => rank(l as Level))).toEqual([0, 1, 2, 3, 4]);
  });

  it('日文用 JLPT，其他語言用 CEFR', () => {
    expect(scaleForLang('ja')).toBe('jlpt');
    expect(scaleForLang('en')).toBe('cefr');
    expect(scaleForLang('zh')).toBe('cefr');
  });

  it('兩把尺的粗略對應（同尺原樣回傳）', () => {
    expect(convertLevel('B1', 'jlpt')).toBe('N3');
    expect(convertLevel('N2', 'cefr')).toBe('B2');
    expect(convertLevel('C2', 'jlpt')).toBe('N1');
    expect(convertLevel('N1', 'cefr')).toBe('C1');
    expect(convertLevel('B2', 'cefr')).toBe('B2');
  });

  it('isLevel', () => {
    expect(isLevel('B2')).toBe(true);
    expect(isLevel('N1')).toBe(true);
    expect(isLevel('HSK3')).toBe(false);
    expect(isLevel(3)).toBe(false);
  });
});

describe('Tool：filter_by_level', () => {
  const items = [item('a', 'A1'), item('b', 'A2'), item('c', 'B1'), item('d', 'B2'), item('e', 'C1')];

  it('預設：保留「等於或高於」學習者程度的（B1 → B1、B2、C1）', () => {
    const r = filterByLevel(items, 'B1', 'en');
    expect(r.kept.map((x) => x.surface)).toEqual(['c', 'd', 'e']);
    expect(r.removed).toBe(2);
  });

  it('below 允許多保留幾級較容易的', () => {
    expect(filterByLevel(items, 'B1', 'en', { below: 1 }).kept.map((x) => x.surface)).toEqual(['b', 'c', 'd', 'e']);
  });

  it('A1 學習者全部保留；C1 學習者只留最難的', () => {
    expect(filterByLevel(items, 'A1', 'en').kept).toHaveLength(5);
    expect(filterByLevel(items, 'C1', 'en').kept.map((x) => x.surface)).toEqual(['e']);
  });

  it('日文：JLPT 由易到難，N3 學習者保留 N3、N2、N1', () => {
    const ja = [item('x', 'N5'), item('y', 'N4'), item('z', 'N3'), item('w', 'N2'), item('v', 'N1')];
    expect(filterByLevel(ja, 'N3', 'ja').kept.map((i) => i.surface)).toEqual(['z', 'w', 'v']);
  });

  it('學習者程度與影片語言的尺度不同：先粗略對應（B1 看日文 ≈ N3）', () => {
    const ja = [item('x', 'N4'), item('z', 'N3'), item('v', 'N1')];
    expect(filterByLevel(ja, 'B1', 'ja').kept.map((i) => i.surface)).toEqual(['z', 'v']);
  });
});

describe('known_words（Memory）', () => {
  it('正規化：大小寫、全形、頭尾標點、多餘空白', () => {
    expect(normalizeSurface('  "Ubiquitous!" ')).toBe('ubiquitous');
    expect(normalizeSurface('ＡＢＣ')).toBe('abc');
    expect(normalizeSurface('cut   down')).toBe('cut down');
    expect(knownKey('en', 'Ubiquitous')).toBe('en:ubiquitous');
  });

  const stores: Array<[string, () => KnownWordsStore]> = [
    ['InMemoryKnownWords', () => new InMemoryKnownWords(() => 1234)],
    ['IndexedDbKnownWords（fake-indexeddb）', () => new IndexedDbKnownWords(new IDBFactory(), () => 1234)],
  ];

  describe.each(stores)('%s', (_name, make) => {
    it('標記 / 查詢 / 取消，大小寫與標點不影響比對', async () => {
      const s = make();
      expect(await s.isKnown('en', 'ubiquitous')).toBe(false);
      await s.markKnown('en', 'Ubiquitous');
      expect(await s.isKnown('en', 'ubiquitous')).toBe(true);
      expect(await s.isKnown('en', ' "UBIQUITOUS!" ')).toBe(true);
      await s.unmarkKnown('en', 'ubiquitous');
      expect(await s.isKnown('en', 'ubiquitous')).toBe(false);
    });

    it('不同語言互不影響；list 可依語言過濾；記錄種類與時間', async () => {
      const s = make();
      await s.markKnown('en', 'run', 'vocab');
      await s.markKnown('ja', '走る', 'vocab');
      await s.markKnown('en', 'cut down on', 'idiom');
      expect(await s.isKnown('ja', 'run')).toBe(false);
      expect((await s.list('en')).map((w) => w.surface).sort()).toEqual(['cut down on', 'run']);
      expect(await s.list()).toHaveLength(3);
      expect((await s.list('ja'))[0]).toMatchObject({ key: 'ja:走る', kind: 'vocab', markedAt: 1234 });
    });

    it('重複標記不會產生兩筆', async () => {
      const s = make();
      await s.markKnown('en', 'Run');
      await s.markKnown('en', 'run');
      expect(await s.list('en')).toHaveLength(1);
    });

    it('Tool：lookup_known_words 剔除已掌握的項目', async () => {
      const s = make();
      await s.markKnown('en', 'bottleneck');
      const r = await dropKnownWords([item('Bottleneck', 'B2'), item('latency', 'B2')], s, 'en' as Lang);
      expect(r.kept.map((x) => x.surface)).toEqual(['latency']);
      expect(r.removed).toBe(1);
    });
  });

  it('IndexedDB：資料在重新開啟同一個資料庫後仍在（真的有存下來）', async () => {
    const factory = new IDBFactory();
    const a = new IndexedDbKnownWords(factory);
    await a.markKnown('en', 'persist');
    a.close();
    const b = new IndexedDbKnownWords(factory);
    expect(await b.isKnown('en', 'persist')).toBe(true);
  });
});
