// 字幕覆蓋層：注入時機、即時廣播、結束時送字幕軌。
import { describe, expect, it } from 'vitest';
import { Orchestrator, type OrchestratorDeps, type OrchestratorSettings, type Translator } from '../../src/background/orchestrator';
import type { Msg } from '../../src/shared/messages';
import type { OverlayCmd } from '../../src/shared/subtitle-track';
import type { Segment } from '../../src/shared/types';

function setup(opts: { mode?: 'record' | 'realtime'; subtitles?: boolean; injectFails?: boolean; clock?: boolean } = {}) {
  const injected: Array<{ tabId: number; cfg: unknown }> = [];
  const overlay: OverlayCmd[] = [];
  const broadcasts: Msg[] = [];
  const logs: string[] = [];
  const segs: Segment[] = [
    { id: 'a', sessionId: 's', tStartMs: 1000, tEndMs: 3000, text: 'こんにちは', lang: 'ja', translations: { zh: '你好' }, status: 'done' },
  ];
  const translator: Translator = {
    start: async () => undefined,
    submit: () => undefined,
    flush: async () => undefined,
    stop: () => undefined,
    getLatencyStats: () => ({ count: 0, p50: undefined, p95: undefined }),
    getSegments: () => segs,
  };
  const settings: OrchestratorSettings = {
    sourceLang: 'ja',
    targetLang: 'zh',
    stt: 'local-whisper',
    sttSettings: { localWhisperUrl: 'ws://x', geminiApiKey: '', geminiModel: 'm' },
    llm: null,
    mode: opts.mode,
    subtitles: opts.subtitles,
  };
  const deps: OrchestratorDeps = {
    getStreamId: async () => 'sid',
    ensureOffscreen: async () => undefined,
    closeOffscreen: async () => undefined,
    sendToOffscreen: async () => ({ ok: true }),
    startVideoClock: async () => undefined,
    stopVideoClock: async () => undefined,
    async injectOverlay(tabId, cfg) {
      if (opts.injectFails) throw new Error('Cannot access contents of the page');
      injected.push({ tabId, cfg });
    },
    sendOverlay: (_tabId, cmd) => void overlay.push(cmd),
    getTab: async () => ({ url: 'https://example.com', title: 'T' }),
    getSettings: async () => settings,
    createTranslator: () => translator,
    broadcast: (_tabId, msg) => void broadcasts.push(msg),
    setBadge: () => undefined,
    newId: () => 'sess-1',
    now: () => 0,
    log: (...a) => void logs.push(a.map(String).join(' ')),
  };
  const o = new Orchestrator(deps);
  const finalMsg: Msg = {
    t: 'ASR_RESULT',
    sessionId: 'sess-1',
    result: { segmentId: 'a', text: 'こんにちは', lang: 'ja', final: true, tStartMs: 1000, tEndMs: 3000 },
  };
  const partialMsg: Msg = { t: 'ASR_RESULT', sessionId: 'sess-1', result: { ...finalMsg.result, final: false } } as Msg;
  const clockMsg: Msg = {
    t: 'VIDEO_CLOCK',
    sessionId: 'sess-1',
    url: 'u',
    title: 't',
    // 擷取開始（epoch 0）時影片在 100 秒，之後正常播放
    samples: [
      { epochMs: 0, videoTimeSec: 100, rate: 1 },
      { epochMs: 10_000, videoTimeSec: 110, rate: 1 },
    ],
  };
  return { o, injected, overlay, broadcasts, logs, finalMsg, partialMsg, clockMsg, useClock: opts.clock !== false };
}

describe('字幕覆蓋層（orchestrator）', () => {
  it('開始擷取後注入覆蓋層；realtime 模式 live=true', async () => {
    const h = setup({ mode: 'realtime' });
    await h.o.toggle(7);
    expect(h.injected).toEqual([{ tabId: 7, cfg: { sessionId: 'sess-1', targetLang: 'zh', live: true } }]);
  });

  it('record 模式 live=false（錄音時沒有辨識結果）', async () => {
    const h = setup({ mode: 'record' });
    await h.o.toggle(7);
    expect(h.injected[0]?.cfg).toMatchObject({ live: false });
  });

  it('設定關閉字幕：不注入、不廣播、不送字幕軌', async () => {
    const h = setup({ subtitles: false });
    await h.o.toggle(7);
    h.o.handleMessage(h.clockMsg);
    h.o.handleMessage(h.finalMsg);
    await h.o.toggle(7);
    expect(h.injected).toEqual([]);
    expect(h.broadcasts).toEqual([]);
    expect(h.overlay).toEqual([]);
  });

  it('注入失敗（chrome:// 等頁面）不影響擷取，並留下說明', async () => {
    const h = setup({ injectFails: true });
    await h.o.toggle(7);
    expect(h.o.getState()?.phase).toBe('capturing');
    expect(h.logs.some((l) => l.includes('字幕覆蓋層注入失敗'))).toBe(true);
  });

  it('realtime：final 即時廣播給分頁（partial 不廣播）', async () => {
    const h = setup({ mode: 'realtime' });
    await h.o.toggle(7);
    h.o.handleMessage(h.partialMsg);
    h.o.handleMessage(h.finalMsg);
    expect(h.broadcasts).toEqual([h.finalMsg]);
  });

  it('record：處理期間湧入的 final 不廣播（不該在畫面上閃過）', async () => {
    const h = setup({ mode: 'record' });
    await h.o.toggle(7);
    h.o.handleMessage(h.finalMsg);
    expect(h.broadcasts).toEqual([]);
  });

  it('結束時依影片時鐘建字幕軌並送給覆蓋層', async () => {
    const h = setup({ mode: 'realtime' });
    await h.o.toggle(7);
    h.o.handleMessage(h.clockMsg);
    await h.o.toggle(7);
    const track = h.overlay.find((c) => c.cmd === 'TRACK');
    expect(track).toMatchObject({ cmd: 'TRACK', sessionId: 'sess-1' });
    if (track?.cmd !== 'TRACK') throw new Error('no track');
    // 擷取 1–3 秒 ↔ 影片 101–103 秒
    expect(track.cues).toEqual([{ startSec: 101, endSec: 103, text: 'こんにちは', translation: '你好' }]);
  });

  it('沒有影片時鐘（非影片頁）：不送字幕軌，並說明原因', async () => {
    const h = setup({ mode: 'realtime' });
    await h.o.toggle(7);
    await h.o.toggle(7);
    expect(h.overlay).toEqual([]);
    expect(h.logs.some((l) => l.includes('沒有可顯示的字幕軌'))).toBe(true);
  });
});
