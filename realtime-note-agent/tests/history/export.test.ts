import { describe, expect, it } from 'vitest';
import { cuesOf, formatSrt, formatTranscript, safeFileName, srtTime } from '../../src/history/export';
import type { HistoryRecord } from '../../src/history/store';
import type { Segment } from '../../src/shared/types';

const seg = (id: string, s: number, e: number, text: string, tr?: string): Segment => ({
  id,
  sessionId: 'x',
  tStartMs: s * 1000,
  tEndMs: e * 1000,
  text,
  lang: 'ja',
  translations: tr ? { zh: tr } : {},
  status: tr ? 'done' : 'failed',
});

const base = (over: Partial<HistoryRecord> = {}): HistoryRecord => ({
  id: 'x',
  url: 'https://example.com/v',
  title: '測試影片',
  startedAt: new Date(2026, 10, 16, 21, 30).getTime(),
  endedAt: 0,
  sourceLang: 'ja',
  targetLang: 'zh',
  mode: 'realtime',
  segmentCount: 2,
  segments: [seg('a', 1, 3, 'こんにちは', '你好'), seg('b', 4, 6, '知ってますよ')],
  // 擷取開始時影片在 100 秒，之後正常播放
  clock: [
    { captureMs: 0, videoTimeSec: 100, rate: 1 },
    { captureMs: 10_000, videoTimeSec: 110, rate: 1 },
  ],
  ...over,
});

describe('srtTime', () => {
  it('秒 → HH:MM:SS,mmm', () => {
    expect(srtTime(0)).toBe('00:00:00,000');
    expect(srtTime(61.5)).toBe('00:01:01,500');
    expect(srtTime(3723.007)).toBe('01:02:03,007');
    expect(srtTime(-5)).toBe('00:00:00,000');
  });
});

describe('formatSrt', () => {
  it('譯文在上、原文在下；沒有譯文只放原文；編號從 1 開始，條與條以空行分隔', () => {
    const srt = formatSrt(base());
    expect(srt).toBe(
      ['1', '00:01:41,000 --> 00:01:43,000', '你好', 'こんにちは', '', '2', '00:01:44,000 --> 00:01:46,000', '知ってますよ', ''].join('\n'),
    );
  });

  it('沒有影片時鐘 → null（無法對應影片時間）', () => {
    expect(formatSrt(base({ clock: [] }))).toBeNull();
  });
});

describe('cuesOf', () => {
  it('與字幕軌相同的換算', () => {
    expect(cuesOf(base())[0]).toEqual({ startSec: 101, endSec: 103, text: 'こんにちは', translation: '你好' });
  });
});

describe('formatTranscript', () => {
  it('標題、網址、語言；每句一行原文、下一行縮排譯文；有影片時間就標 [mm:ss]', () => {
    const t = formatTranscript(base());
    expect(t).toContain('# 測試影片');
    expect(t).toContain('- 網址：https://example.com/v');
    expect(t).toContain('- 語言：ja → zh（即時）');
    expect(t).toContain('[01:41] こんにちは\n    你好');
    expect(t).toContain('[01:44] 知ってますよ');
    expect(t).not.toContain('[01:44] 知ってますよ\n    '); // 沒譯文就不留空的譯文行
  });

  it('沒有影片時鐘：不標時間；先錄後處理標示模式；無標題用網址', () => {
    const t = formatTranscript(base({ clock: [], mode: 'record', title: '' }));
    expect(t).toContain('# https://example.com/v');
    expect(t).toContain('先錄後處理');
    expect(t).not.toMatch(/\[\d\d:\d\d\]/);
  });

  it('依時間排序', () => {
    const t = formatTranscript(base({ segments: [seg('b', 4, 6, '後'), seg('a', 1, 3, '先')] }));
    expect(t.indexOf('先')).toBeLessThan(t.indexOf('後'));
  });
});

describe('safeFileName', () => {
  it('去掉檔名不允許的字元、合併空白、限制長度', () => {
    expect(safeFileName('a/b:c*d?"e"<f>|g', 'x')).toBe('a b c d e f g');
    expect(safeFileName('x'.repeat(200), 'f')).toHaveLength(60);
  });
  it('空字串用備用名', () => {
    expect(safeFileName('  ', 'fallback')).toBe('fallback');
    expect(safeFileName('///', 'fallback')).toBe('fallback');
  });
});
