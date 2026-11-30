import { describe, expect, it } from 'vitest';
import { buildCues, CUE_MAX_SEC, CUE_MIN_SEC } from '../../src/shared/subtitle-track';
import type { Segment } from '../../src/shared/types';

const seg = (id: string, startS: number, endS: number, text: string, tr?: string, lang: Segment['lang'] = 'ja'): Segment => ({
  id,
  sessionId: 's',
  tStartMs: startS * 1000,
  tEndMs: endS * 1000,
  text,
  lang,
  translations: tr ? { zh: tr } : {},
  status: tr ? 'done' : 'pending',
});

/** 影片時間 = 擷取時間 + 100 秒（例如使用者從影片 100 秒處開始擷取） */
const offset100 = (ms: number): number => ms / 1000 + 100;

describe('buildCues', () => {
  it('擷取時間換成影片時間，帶譯文', () => {
    const cues = buildCues([seg('a', 1, 3, 'こんにちは', '你好')], offset100, 'zh');
    expect(cues).toEqual([{ startSec: 101, endSec: 103, text: 'こんにちは', translation: '你好' }]);
  });

  it('沒有譯文（翻譯失敗）或譯文與原文相同（本來就是目標語言）→ 不帶 translation', () => {
    const cues = buildCues([seg('a', 1, 3, 'はい'), seg('b', 4, 6, '你好', '你好', 'zh')], offset100, 'zh');
    expect(cues.map((c) => 'translation' in c)).toEqual([false, false]);
  });

  it('換不出影片時間（沒有影片時鐘）的句子略過；只有一端換得出來也保留', () => {
    const none = () => undefined;
    expect(buildCues([seg('a', 1, 3, 'はい')], none, 'zh')).toEqual([]);
    const onlyEnd = (ms: number) => (ms >= 3000 ? ms / 1000 : undefined);
    const cues = buildCues([seg('a', 1, 3, 'はい')], onlyEnd, 'zh');
    expect(cues).toHaveLength(1);
    expect(cues[0]?.endSec).toBeGreaterThan(cues[0]?.startSec ?? 0);
  });

  it('起訖超過上限（辨識起點在長停頓處偏早）：以結尾為準，只取最後 CUE_MAX_SEC 秒', () => {
    const cues = buildCues([seg('a', 22, 64, 'よくないとか言って')], (ms) => ms / 1000, 'zh');
    expect(cues[0]).toMatchObject({ startSec: 64 - CUE_MAX_SEC, endSec: 64 });
  });

  it('太短的延長到最短顯示時間', () => {
    const cues = buildCues([seg('a', 10, 10.2, 'あ')], (ms) => ms / 1000, 'zh');
    expect((cues[0]?.endSec ?? 0) - (cues[0]?.startSec ?? 0)).toBeCloseTo(CUE_MIN_SEC, 5);
  });

  it('依時間排序，且前一條在下一條開始前結束（不重疊）', () => {
    const cues = buildCues([seg('b', 5, 9, 'いいえ'), seg('a', 1, 6, 'はい')], (ms) => ms / 1000, 'zh');
    expect(cues.map((c) => c.text)).toEqual(['はい', 'いいえ']);
    expect(cues[0]?.endSec).toBeLessThanOrEqual(cues[1]?.startSec ?? 0);
  });

  it('空白文字略過', () => {
    expect(buildCues([seg('a', 1, 2, '   ')], (ms) => ms / 1000, 'zh')).toEqual([]);
  });

  it('影片倒退（拖曳進度條）造成 end < start 時交換，不產生負長度', () => {
    const weird = (ms: number) => (ms === 1000 ? 50 : 45);
    const cues = buildCues([seg('a', 1, 2, 'はい')], weird, 'zh');
    expect(cues[0]?.startSec).toBe(45);
    expect(cues[0]?.endSec).toBe(50);
  });
});
