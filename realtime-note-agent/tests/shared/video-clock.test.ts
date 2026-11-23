import { describe, expect, it } from 'vitest';
import type { VideoClockSample } from '../../src/shared/types';
import { formatMmSs, insertVideoClockSample, videoTimeAt } from '../../src/shared/video-clock';

const s = (captureMs: number, videoTimeSec: number, rate = 1, jump = false): VideoClockSample => ({
  captureMs,
  videoTimeSec,
  rate,
  ...(jump ? { jump: true } : {}),
});

describe('videoTimeAt', () => {
  it('沒有樣本（非影片頁）→ undefined', () => {
    expect(videoTimeAt([], 1000)).toBeUndefined();
  });

  it('正常播放：樣本之間線性內插', () => {
    const clock = [s(0, 100), s(1000, 101), s(2000, 102)];
    expect(videoTimeAt(clock, 500)).toBeCloseTo(100.5);
    expect(videoTimeAt(clock, 1500)).toBeCloseTo(101.5);
  });

  it('暫停：影片時間停在原處，不隨擷取時間前進（spike 實測的情境）', () => {
    // 擷取 6s 時暫停在影片 6s，擷取 16s 時繼續播放
    const clock = [s(5000, 5), s(6000, 6, 0), s(7000, 6, 0), s(15000, 6, 0), s(16000, 6, 1), s(17000, 7)];
    expect(videoTimeAt(clock, 10_000)).toBeCloseTo(6);
    expect(videoTimeAt(clock, 16_500)).toBeCloseTo(6.5);
    // 若沒有定期回報而只用「開始時間 + 擷取時間」，10 秒處會算成 10 秒，差 4 秒
  });

  it('倍速：2 倍速時影片時間前進較快', () => {
    const clock = [s(0, 0, 2), s(1000, 2, 2), s(2000, 4, 2)];
    expect(videoTimeAt(clock, 1500)).toBeCloseTo(3);
    expect(videoTimeAt(clock, 2500)).toBeCloseTo(5); // 最後一點之後依 rate 外推
  });

  it('拖曳進度條：jump 點不與前一點內插，前一段沿用前一點的速率', () => {
    // 擷取 3s 時從影片 3s 拖到 60s（在 jump 點之前不能被拉向 60）
    const clock = [s(2000, 2), s(3000, 3), s(3200, 60, 1, true), s(4200, 61)];
    expect(videoTimeAt(clock, 3100)).toBeCloseTo(3.1); // jump 之前仍是舊位置
    expect(videoTimeAt(clock, 3700)).toBeCloseTo(60.5); // jump 之後
  });

  it('第一個樣本之前：依第一點的速率往回推，不會小於 0', () => {
    expect(videoTimeAt([s(2000, 10)], 500)).toBeCloseTo(8.5);
    expect(videoTimeAt([s(2000, 1)], 0)).toBe(0);
    expect(videoTimeAt([s(2000, 10, 0)], 0)).toBe(10); // 一開始就暫停
  });

  it('最後一點之後太久沒有更新 → undefined（不亂外推）', () => {
    const clock = [s(0, 0), s(1000, 1)];
    expect(videoTimeAt(clock, 3000)).toBeCloseTo(3);
    expect(videoTimeAt(clock, 7000)).toBeUndefined();
  });

  it('同一個 captureMs 的重複樣本不會除以零', () => {
    expect(videoTimeAt([s(1000, 1), s(1000, 1)], 1000)).toBe(1);
  });
});

describe('insertVideoClockSample', () => {
  it('依時間排序插入，同一 captureMs 取代舊的，不改動原陣列', () => {
    const base = [s(0, 0), s(2000, 2)];
    const out = insertVideoClockSample(insertVideoClockSample(base, s(1000, 1)), s(1000, 1.5));
    expect(out.map((x) => [x.captureMs, x.videoTimeSec])).toEqual([[0, 0], [1000, 1.5], [2000, 2]]);
    expect(base).toHaveLength(2);
  });
});

describe('insertVideoClockSample：同一毫秒的樣本', () => {
  it('後到的樣本不會蓋掉 jump 標記（seeked 與 playing 同一毫秒，真機實測遇到的情況）', () => {
    const afterSeek = insertVideoClockSample([s(1000, 10)], s(2000, 300, 0, true));
    const merged = insertVideoClockSample(afterSeek, s(2000, 300, 1)); // 同一毫秒的 playing
    expect(merged.find((x) => x.captureMs === 2000)).toEqual({ captureMs: 2000, videoTimeSec: 300, rate: 1, jump: true });
    // 內插：jump 之前仍沿用舊位置，不被拉向 300
    expect(videoTimeAt(merged, 1500)).toBeCloseTo(10.5);
  });

  it('後到的樣本內容（rate、影片時間）以新的為準', () => {
    const out = insertVideoClockSample([s(1000, 5, 0)], s(1000, 5.1, 1));
    expect(out).toEqual([s(1000, 5.1, 1)]);
  });
});

describe('formatMmSs', () => {
  it.each([
    [0, '00:00'],
    [42.9, '00:42'],
    [3599, '59:59'],
    [3600, '1:00:00'],
    [-5, '00:00'],
  ])('%s → %s', (sec, text) => {
    expect(formatMmSs(sec)).toBe(text);
  });
});
