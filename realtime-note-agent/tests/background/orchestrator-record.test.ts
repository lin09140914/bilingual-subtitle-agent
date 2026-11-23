// 「先錄後處理」模式：START 帶 mode、停止時先停影片時鐘、等待辨識與翻譯完成、狀態說明給 popup。
import { describe, expect, it } from 'vitest';
import { Orchestrator, type OrchestratorDeps, type OrchestratorSettings, type Translator } from '../../src/background/orchestrator';
import type { OffscreenCmd } from '../../src/offscreen/internal-messages';
import type { AsrResult } from '../../src/shared/types';
import type { Msg } from '../../src/shared/messages';

function setup(mode: 'record' | 'realtime' | undefined) {
  const events: string[] = [];
  const cmds: OffscreenCmd[] = [];
  const flushTimeouts: Array<number | undefined> = [];
  const submitted: AsrResult[] = [];
  let releaseStop: (() => void) | null = null;
  let stopGate: Promise<void> | null = null;

  const translator: Translator = {
    start: async () => undefined,
    submit: (r) => void submitted.push(r),
    flush: async (t) => {
      flushTimeouts.push(t);
      events.push('flush');
    },
    stop: () => void events.push('translator.stop'),
    getLatencyStats: () => ({ count: 0, p50: undefined, p95: undefined }),
    getSegments: () => [],
  };
  const settings: OrchestratorSettings = {
    sourceLang: 'ja',
    targetLang: 'zh',
    stt: 'local-whisper',
    sttSettings: { localWhisperUrl: 'ws://x', geminiApiKey: '', geminiModel: 'm', offlineWhisperUrl: 'http://x:8002' },
    llm: null,
    mode,
  };
  const deps: OrchestratorDeps = {
    getStreamId: async () => 'sid',
    ensureOffscreen: async () => undefined,
    closeOffscreen: async () => void events.push('closeOffscreen'),
    async sendToOffscreen(cmd) {
      cmds.push(cmd);
      if (cmd.cmd === 'STOP') {
        events.push('offscreen.STOP');
        if (stopGate) await stopGate; // 模擬離線辨識需要一段時間
      }
      return { ok: true };
    },
    startVideoClock: async () => undefined,
    stopVideoClock: async () => void events.push('stopVideoClock'),
    getTab: async () => ({ url: 'https://example.com', title: 'T' }),
    getSettings: async () => settings,
    createTranslator: () => translator,
    setBadge: () => undefined,
    newId: () => 'sess-1',
    now: () => 0,
    log: () => undefined,
  };
  const o = new Orchestrator(deps);
  const status = (detail?: string): Msg => ({ t: 'CAPTURE_STATUS', sessionId: 'sess-1', audio: 'capturing', stt: 'ready', detail });
  const final = (id: string): Msg => ({
    t: 'ASR_RESULT',
    sessionId: 'sess-1',
    result: { segmentId: id, text: `文${id}`, lang: 'ja', final: true, tStartMs: 0, tEndMs: 1000 },
  });
  return {
    o,
    events,
    cmds,
    flushTimeouts,
    submitted,
    status,
    final,
    holdStop() {
      stopGate = new Promise<void>((r) => (releaseStop = r));
    },
    release: () => releaseStop?.(),
  };
}

describe('先錄後處理（record 模式）', () => {
  it('START 帶 mode: record', async () => {
    const h = setup('record');
    await h.o.toggle(7);
    expect(h.cmds[0]).toMatchObject({ cmd: 'START', mode: 'record' });
  });

  it('沒設定模式 = realtime', async () => {
    const h = setup(undefined);
    await h.o.toggle(7);
    expect(h.cmds[0]).toMatchObject({ cmd: 'START', mode: 'realtime' });
  });

  it('停止：先停影片時鐘，再等 offscreen 辨識完，再等翻譯收尾（等待上限遠大於即時模式的 3 秒）', async () => {
    const h = setup('record');
    await h.o.toggle(7);
    h.o.handleMessage(h.status());
    await h.o.toggle(7);
    expect(h.events.slice(0, 2)).toEqual(['stopVideoClock', 'offscreen.STOP']);
    expect(h.events).toContain('flush');
    expect(h.events.indexOf('offscreen.STOP')).toBeLessThan(h.events.indexOf('flush'));
    expect(h.flushTimeouts[0]).toBeGreaterThan(60_000);
  });

  it('即時模式不變：停止後翻譯收尾等 3 秒、不提前停影片時鐘', async () => {
    const h = setup('realtime');
    await h.o.toggle(7);
    await h.o.toggle(7);
    expect(h.events[0]).toBe('offscreen.STOP');
    expect(h.flushTimeouts[0]).toBe(3000);
  });

  it('辨識進行中（停止處理中）：狀態是 stopping、帶辨識進度說明；結果送進翻譯', async () => {
    const h = setup('record');
    await h.o.toggle(7);
    h.o.handleMessage(h.status('錄音中'));
    expect(h.o.getState()).toMatchObject({ phase: 'capturing', mode: 'record', detail: '錄音中' });

    h.holdStop();
    const stopping = h.o.stop();
    await Promise.resolve();
    await Promise.resolve();
    // offscreen 在處理期間持續回報進度與結果
    h.o.handleMessage(h.status('辨識中 40%（共 600 秒音訊）'));
    h.o.handleMessage(h.final('a'));
    h.o.handleMessage(h.final('b'));
    expect(h.o.getState()).toMatchObject({ phase: 'stopping', mode: 'record', detail: '辨識中 40%（共 600 秒音訊）' });
    expect(h.submitted.map((r) => r.segmentId)).toEqual(['a', 'b']);

    h.release();
    await stopping;
    expect(h.o.getState()).toBeNull();
  });

  it('沒有擷取時 getState 是 null', () => {
    expect(setup('record').o.getState()).toBeNull();
  });
});
