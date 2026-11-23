import { describe, expect, it } from 'vitest';
import { Orchestrator, type OrchestratorDeps } from '../../src/background/orchestrator';
import type { Msg } from '../../src/shared/messages';

function setup(over: Partial<OrchestratorDeps> = {}) {
  const calls: string[] = [];
  let clock = 10_000; // 假的 Date.now()
  const deps: OrchestratorDeps = {
    getStreamId: async () => 'sid',
    ensureOffscreen: async () => undefined,
    closeOffscreen: async () => undefined,
    sendToOffscreen: async () => ({ ok: true }),
    startVideoClock: async (tabId, sessionId) => void calls.push(`start:${tabId}:${sessionId}`),
    stopVideoClock: async (tabId) => void calls.push(`stop:${tabId}`),
    getTab: async () => ({ url: 'https://example.com/a', title: 'A' }),
    getSettings: async () => ({
      sourceLang: 'auto',
      targetLang: 'zh',
      stt: 'local-whisper',
      sttSettings: { localWhisperUrl: 'ws://x', geminiApiKey: '', geminiModel: 'm' },
    }),
    setBadge: () => undefined,
    newId: () => 'sess-1',
    now: () => clock,
    log: () => undefined,
    ...over,
  };
  return { o: new Orchestrator(deps), calls, setNow: (v: number) => (clock = v) };
}

const capturing = (): Msg => ({ t: 'CAPTURE_STATUS', sessionId: 'sess-1', audio: 'capturing', stt: 'ready' });
const wire = (epochMs: number, videoTimeSec: number, rate = 1, jump = false): Msg => ({
  t: 'VIDEO_CLOCK',
  sessionId: 'sess-1',
  samples: [{ epochMs, videoTimeSec, rate, ...(jump ? { jump: true } : {}) }],
  url: 'https://www.youtube.com/watch?v=abc',
  title: 'Real Title',
});

describe('Orchestrator × 影片時鐘', () => {
  it('擷取成功後注入回報器；停止時通知回報器停止', async () => {
    const { o, calls } = setup();
    await o.toggle(7);
    expect(calls).toContain('start:7:sess-1');
    await o.toggle(7);
    expect(calls).toContain('stop:7');
  });

  it('注入失敗（非影片頁/權限不足）不影響擷取', async () => {
    const { o } = setup({
      startVideoClock: async () => {
        throw new Error('Cannot access contents of the page');
      },
    });
    await o.toggle(7);
    expect(o.activeTabId).toBe(7);
  });

  it('以「開始擷取」那一刻當 0，把 epochMs 換成 captureMs 並內插', async () => {
    const { o, setNow } = setup();
    await o.toggle(7);
    setNow(20_000);
    o.handleMessage(capturing()); // 擷取時間軸 0 = epoch 20_000
    o.handleMessage(wire(20_000, 100, 1, true));
    o.handleMessage(wire(21_000, 101));
    o.handleMessage(wire(22_000, 102));
    expect(o.videoTimeAt(500)).toBeCloseTo(100.5);
    expect(o.videoTimeAt(1500)).toBeCloseTo(101.5);
    expect(o.getSession()?.videoTimeAtStartSec).toBeCloseTo(100);
  });

  it('暫停期間：擷取時間繼續走，影片時間停住（對應 spike #10）', async () => {
    const { o, setNow } = setup();
    await o.toggle(7);
    setNow(0);
    o.handleMessage(capturing());
    o.handleMessage(wire(5000, 5));
    o.handleMessage(wire(6000, 6, 0)); // 暫停在 6 秒
    o.handleMessage(wire(15_000, 6, 0));
    o.handleMessage(wire(16_000, 6, 1)); // 繼續播放
    o.handleMessage(wire(17_000, 7));
    expect(o.videoTimeAt(10_000)).toBeCloseTo(6);
    expect(o.videoTimeAt(16_500)).toBeCloseTo(6.5);
  });

  it('更新 session 的網址與標題（SPA 換頁後以回報為準）', async () => {
    const { o, setNow } = setup();
    await o.toggle(7);
    setNow(0);
    o.handleMessage(capturing());
    o.handleMessage(wire(0, 0));
    expect(o.getSession()).toMatchObject({ url: 'https://www.youtube.com/watch?v=abc', title: 'Real Title' });
  });

  it('忽略其他 session 的回報；沒有任何回報時 videoTimeAt 為 undefined', async () => {
    const { o } = setup();
    await o.toggle(7);
    o.handleMessage({ ...(wire(0, 50) as Extract<Msg, { t: 'VIDEO_CLOCK' }>), sessionId: 'old' });
    expect(o.videoTimeAt(0)).toBeUndefined();
    expect(o.getSession()?.videoTimeAtStartSec).toBeUndefined();
  });

  it('停止後 videoTimeAt 為 undefined', async () => {
    const { o } = setup();
    await o.toggle(7);
    await o.toggle(7);
    expect(o.videoTimeAt(0)).toBeUndefined();
  });
});
