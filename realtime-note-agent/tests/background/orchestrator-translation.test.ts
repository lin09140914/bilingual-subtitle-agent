import { describe, expect, it } from 'vitest';
import { Orchestrator, type OrchestratorDeps, type Translator } from '../../src/background/orchestrator';
import type { Msg } from '../../src/shared/messages';
import type { AsrResult, Segment } from '../../src/shared/types';

class FakeTranslator implements Translator {
  submitted: AsrResult[] = [];
  events: string[] = [];
  started = false;
  constructor(readonly cb: { onUpdate(s: Segment[]): void; onError(e: { message: string; retryable: boolean }): void }) {}
  async start() {
    this.started = true;
    this.events.push('start');
  }
  submit(r: AsrResult) {
    this.submitted.push(r);
  }
  async flush() {
    this.events.push('flush');
  }
  stop() {
    this.events.push('stop');
  }
  getLatencyStats() {
    return { count: 2, p50: 500, p95: 900 };
  }
  getSegments(): Segment[] {
    return [];
  }
}

function setup(llm: 'on' | 'off' = 'on') {
  const logs: unknown[][] = [];
  const broadcasts: Array<[number, Msg]> = [];
  const calls: string[] = [];
  let translator: FakeTranslator | null = null;
  const deps: OrchestratorDeps = {
    getStreamId: async () => 'sid',
    ensureOffscreen: async () => undefined,
    closeOffscreen: async () => undefined,
    sendToOffscreen: async (cmd) => {
      calls.push(`offscreen:${cmd.cmd}`);
      return { ok: true };
    },
    startVideoClock: async () => undefined,
    stopVideoClock: async () => undefined,
    getTab: async () => ({ url: 'https://example.com', title: 'T' }),
    getSettings: async () => ({
      sourceLang: 'auto',
      targetLang: 'zh',
      stt: 'local-whisper',
      sttSettings: { localWhisperUrl: 'ws://x', geminiApiKey: '', geminiModel: 'm' },
      llm: llm === 'on' ? { provider: 'mock' } : null,
    }),
    createTranslator: (_session, settings, cb) => {
      if (!settings.llm) return null;
      translator = new FakeTranslator(cb);
      return translator;
    },
    broadcast: (tabId, msg) => broadcasts.push([tabId, msg]),
    setBadge: () => undefined,
    newId: () => 'sess-1',
    now: () => 0,
    log: (...a) => logs.push(a),
  };
  return { o: new Orchestrator(deps), logs, broadcasts, calls, tr: () => translator };
}

const asr = (segmentId: string, text: string, final: boolean): Msg => ({
  t: 'ASR_RESULT',
  sessionId: 'sess-1',
  result: { segmentId, text, lang: 'en', final, tStartMs: 0, tEndMs: 1000 },
});
const seg = (id: string, text: string, status: Segment['status'], zh?: string): Segment => ({
  id,
  sessionId: 'sess-1',
  tStartMs: 0,
  tEndMs: 1000,
  text,
  lang: 'en',
  translations: zh === undefined ? {} : { zh },
  status,
});

describe('Orchestrator × 翻譯管線', () => {
  it('開始擷取時建立並預熱翻譯管線', async () => {
    const h = setup();
    await h.o.toggle(7);
    expect(h.tr()?.started).toBe(true);
  });

  it('只有 final 進翻譯，partial 不會', async () => {
    const h = setup();
    await h.o.toggle(7);
    h.o.handleMessage(asr('a', 'Hel', false));
    h.o.handleMessage(asr('a', 'Hello.', true));
    expect(h.tr()?.submitted.map((r) => r.text)).toEqual(['Hello.']);
  });

  it('譯文更新：印 log、廣播 TRANSLATION_UPDATE 給該分頁', async () => {
    const h = setup();
    await h.o.toggle(7);
    const segs = [seg('a', 'Hello.', 'done', '你好。')];
    h.tr()?.cb.onUpdate(segs);
    expect(h.logs.some((l) => l[0] === '[翻譯]' && String(l[1]).includes('Hello.  →  你好。'))).toBe(true);
    expect(h.broadcasts).toEqual([[7, { t: 'TRANSLATION_UPDATE', sessionId: 'sess-1', segments: segs }]]);
  });

  it('同一句譯文不重複印 log；失敗的句子印一次「只顯示原文」', async () => {
    const h = setup();
    await h.o.toggle(7);
    const done = [seg('a', 'Hello.', 'done', '你好。')];
    h.tr()?.cb.onUpdate(done);
    h.tr()?.cb.onUpdate(done);
    h.tr()?.cb.onUpdate([seg('b', 'Bad.', 'failed')]);
    h.tr()?.cb.onUpdate([seg('b', 'Bad.', 'failed')]);
    expect(h.logs.filter((l) => l[0] === '[翻譯]')).toHaveLength(1);
    expect(h.logs.filter((l) => l[0] === '[翻譯失敗，只顯示原文]')).toHaveLength(1);
  });

  it('翻譯錯誤：廣播 ERROR(translate) 並帶 retryable', async () => {
    const h = setup();
    await h.o.toggle(7);
    h.tr()?.cb.onError({ message: '請設定 OLLAMA_ORIGINS', retryable: false });
    expect(h.broadcasts.at(-1)).toEqual([7, { t: 'ERROR', scope: 'translate', message: '請設定 OLLAMA_ORIGINS', retryable: false }]);
  });

  it('停止時：先讓尾端 final 進翻譯並 flush，再關閉管線，並記錄延遲統計', async () => {
    const h = setup();
    await h.o.toggle(7);
    const stopping = h.o.stop();
    // STOP 回覆之前/之後送達的最後一句 final 仍要送進翻譯
    h.o.handleMessage(asr('z', 'Last one.', true));
    await stopping;
    expect(h.tr()?.submitted.map((r) => r.text)).toEqual(['Last one.']);
    expect(h.tr()?.events).toEqual(['start', 'flush', 'stop']);
    expect(h.logs.some((l) => String(l[0]).includes('p50 500ms') && String(l[0]).includes('p95 900ms'))).toBe(true);
  });

  it('設定為不翻譯（llm = null）：不建立管線，擷取照常', async () => {
    const h = setup('off');
    await h.o.toggle(7);
    expect(h.tr()).toBeNull();
    h.o.handleMessage(asr('a', 'Hello.', true)); // 不會出錯
    expect(h.o.activeTabId).toBe(7);
  });
});
