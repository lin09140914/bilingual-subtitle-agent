import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pickMainVideo, VideoClockReporter, type VideoLike } from '../../src/overlay/video-clock-core';
import type { VideoClockWireSample } from '../../src/shared/types';

class FakeVideo extends EventTarget implements VideoLike {
  currentTime = 0;
  paused = false;
  ended = false;
  playbackRate = 1;
  readyState = 4;
  fire(type: string) {
    this.dispatchEvent(new Event(type));
  }
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function setup(video: VideoLike | null = new FakeVideo()) {
  const sent: VideoClockWireSample[] = [];
  let current = video;
  let t = 1_000_000;
  const reporter = new VideoClockReporter({
    findVideo: () => current,
    send: (samples) => sent.push(...samples),
    now: () => t,
    intervalMs: 1000,
  });
  return {
    sent,
    reporter,
    setVideo: (v: VideoLike | null) => (current = v),
    tick: async (ms: number) => {
      t += ms;
      await vi.advanceTimersByTimeAsync(ms);
    },
    advanceClock: (ms: number) => (t += ms),
  };
}

describe('VideoClockReporter', () => {
  it('開始時立刻回報一點，之後每秒一點；帶 epochMs、影片時間與速率', async () => {
    const v = new FakeVideo();
    v.currentTime = 10;
    const { sent, reporter, tick } = setup(v);
    reporter.start();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ videoTimeSec: 10, rate: 1, jump: true }); // 第一點視為不連續
    v.currentTime = 11;
    await tick(1000);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual({ epochMs: expect.any(Number), videoTimeSec: 11, rate: 1 });
    reporter.stop();
  });

  it('暫停 / 播放 / 倍速事件當下立刻補一點，暫停時 rate = 0', async () => {
    const v = new FakeVideo();
    const { sent, reporter } = setup(v);
    reporter.start();
    const before = sent.length;
    v.paused = true;
    v.fire('pause');
    expect(sent.at(-1)).toMatchObject({ rate: 0 });
    v.paused = false;
    v.playbackRate = 2;
    v.fire('ratechange');
    expect(sent.at(-1)).toMatchObject({ rate: 2 });
    expect(sent.length).toBe(before + 2);
    reporter.stop();
  });

  it('緩衝中（readyState < 3）視為 rate 0', () => {
    const v = new FakeVideo();
    v.readyState = 2;
    const { sent, reporter } = setup(v);
    reporter.start();
    expect(sent[0]).toMatchObject({ rate: 0 });
    reporter.stop();
  });

  it('拖曳進度條（seeked）的樣本標記 jump', () => {
    const v = new FakeVideo();
    const { sent, reporter } = setup(v);
    reporter.start();
    v.currentTime = 300;
    v.fire('seeked');
    expect(sent.at(-1)).toMatchObject({ videoTimeSec: 300, jump: true });
    reporter.stop();
  });

  it('換了一支影片元素：重新掛事件，第一點標記 jump，舊影片的事件不再觸發回報', async () => {
    const a = new FakeVideo();
    const b = new FakeVideo();
    const { sent, reporter, tick, setVideo } = setup(a);
    reporter.start();
    setVideo(b);
    b.currentTime = 5;
    await tick(1000);
    expect(sent.at(-1)).toMatchObject({ videoTimeSec: 5, jump: true });
    const n = sent.length;
    a.fire('pause');
    expect(sent.length).toBe(n);
    b.fire('pause');
    expect(sent.length).toBe(n + 1);
    reporter.stop();
  });

  it('頁面沒有影片：什麼都不送；之後出現影片才開始送', async () => {
    const { sent, reporter, tick, setVideo } = setup(null);
    reporter.start();
    await tick(3000);
    expect(sent).toHaveLength(0);
    setVideo(new FakeVideo());
    await tick(1000);
    expect(sent.length).toBeGreaterThan(0);
    reporter.stop();
  });

  it('stop 後不再回報，事件也不再觸發；可重複 stop / start', async () => {
    const v = new FakeVideo();
    const { sent, reporter, tick } = setup(v);
    reporter.start();
    reporter.stop();
    reporter.stop();
    const n = sent.length;
    await tick(3000);
    v.fire('pause');
    expect(sent.length).toBe(n);
    reporter.start();
    expect(sent.length).toBe(n + 1);
    reporter.stop();
  });
});

describe('pickMainVideo', () => {
  const vid = (o: { paused: boolean; w: number; h: number; ready?: number }) =>
    ({ paused: o.paused, clientWidth: o.w, clientHeight: o.h, readyState: o.ready ?? 4 }) as HTMLVideoElement;

  it('優先正在播放的，其次面積最大的；尚未載入的忽略', () => {
    const bigPaused = vid({ paused: true, w: 1280, h: 720 });
    const smallPlaying = vid({ paused: false, w: 320, h: 180 });
    const notLoaded = vid({ paused: false, w: 1920, h: 1080, ready: 0 });
    expect(pickMainVideo([bigPaused, smallPlaying, notLoaded])).toBe(smallPlaying);
    expect(pickMainVideo([bigPaused, vid({ paused: true, w: 100, h: 100 })])).toBe(bigPaused);
    expect(pickMainVideo([notLoaded])).toBeNull();
    expect(pickMainVideo([])).toBeNull();
  });
});
