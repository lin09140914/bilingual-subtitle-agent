import { describe, expect, it } from 'vitest';
import type { NotesInput, NotesResult } from '../../src/agent/pipeline';
import { Orchestrator, type OrchestratorDeps, type Translator } from '../../src/background/orchestrator';
import { LLMError } from '../../src/llm/errors';
import type { Msg } from '../../src/shared/messages';
import type { AsrResult, Segment } from '../../src/shared/types';

const emptyReport = { segments: 0, skippedSegments: 0, chunks: 0, failedChunks: [], dropped: [], filteredByLevel: 0, knownRemoved: 0, duplicatesMerged: 0, degraded: false };
const okResult: NotesResult = {
  items: [{ kind: 'vocab', surface: 'ubiquitous', meaning_zh: '無所不在的', level: 'B2', example: 'x', segmentId: 's1' }],
  markdown: '# notes',
  report: emptyReport,
};

class FakeTranslator implements Translator {
  segments: Segment[] = [];
  async start() {}
  submit(r: AsrResult) {
    this.segments.push({ id: r.segmentId, sessionId: 'sess-1', tStartMs: r.tStartMs, tEndMs: r.tEndMs, text: r.text, lang: r.lang, translations: { zh: `譯:${r.text}` }, status: 'done' });
  }
  async flush() {}
  stop() {}
  getLatencyStats() {
    return { count: 0, p50: undefined, p95: undefined };
  }
  getSegments() {
    return [...this.segments];
  }
}

function setup(opts: { translate?: boolean; sourceLang?: 'auto' | 'en' | 'ja'; runNotes?: OrchestratorDeps['runNotes'] | null } = {}) {
  const logs: unknown[][] = [];
  const broadcasts: Array<[number, Msg]> = [];
  const calls: Array<{ input: NotesInput; videoTimeAt: (ms: number) => number | undefined }> = [];
  const progressSeen: Array<[number, number]> = [];
  const runNotes: OrchestratorDeps['runNotes'] =
    opts.runNotes === null
      ? undefined
      : (opts.runNotes ??
        (async (input, ctx) => {
          calls.push({ input, videoTimeAt: ctx.videoTimeAt });
          ctx.onProgress(1, 2);
          ctx.onProgress(2, 2);
          progressSeen.push([1, 2], [2, 2]);
          return okResult;
        }));
  const deps: OrchestratorDeps = {
    getStreamId: async () => 'sid',
    ensureOffscreen: async () => undefined,
    closeOffscreen: async () => undefined,
    sendToOffscreen: async () => ({ ok: true }),
    startVideoClock: async () => undefined,
    stopVideoClock: async () => undefined,
    getTab: async () => ({ url: 'https://www.youtube.com/watch?v=abc', title: 'Talk' }),
    getSettings: async () => ({
      sourceLang: opts.sourceLang ?? 'en',
      targetLang: 'zh',
      stt: 'local-whisper',
      sttSettings: { localWhisperUrl: 'ws://x', geminiApiKey: '', geminiModel: 'm' },
      llm: opts.translate === false ? null : { provider: 'mock' },
    }),
    createTranslator: (_s, settings) => (settings.llm ? new FakeTranslator() : null),
    broadcast: (tabId, msg) => broadcasts.push([tabId, msg]),
    runNotes,
    setBadge: () => undefined,
    newId: () => 'sess-1',
    now: () => 1000,
    log: (...a) => logs.push(a),
  };
  const o = new Orchestrator(deps);
  const speak = (id: string, text: string, t: number, lang: AsrResult['lang'] = 'en') =>
    o.handleMessage({ t: 'ASR_RESULT', sessionId: 'sess-1', result: { segmentId: id, text, lang, final: true, tStartMs: t, tEndMs: t + 1000 } } satisfies Msg);
  return { o, logs, broadcasts, calls, progressSeen, speak };
}

const ofType = <T extends Msg['t']>(b: Array<[number, Msg]>, t: T) => b.map(([, m]) => m).filter((m): m is Extract<Msg, { t: T }> => m.t === t);
const tick = () => new Promise((r) => setTimeout(r, 0));

describe('Orchestrator × 筆記', () => {
  it('擷取結束後仍可產生筆記：句子含譯文、帶入程度與語言對', async () => {
    const h = setup();
    await h.o.toggle(7);
    h.speak('a', 'Smartphones are ubiquitous.', 0);
    h.speak('b', 'We cache data.', 2000);
    await h.o.stop();

    const r = await h.o.requestNotes('B1');
    expect(r).toBe(okResult);
    const input = h.calls[0]?.input;
    expect(input).toMatchObject({ level: 'B1', langPair: ['en', 'zh'], session: { id: 'sess-1', title: 'Talk' } });
    expect(input?.segments.map((s) => [s.id, s.translations.zh])).toEqual([['a', '譯:Smartphones are ubiquitous.'], ['b', '譯:We cache data.']]);
    expect(h.o.lastNotes).toBe(okResult);
  });

  it('擷取進行中也能產生筆記', async () => {
    const h = setup();
    await h.o.toggle(7);
    h.speak('a', 'Hello there.', 0);
    expect(await h.o.requestNotes('A2')).toBe(okResult);
    expect(h.calls[0]?.input.segments).toHaveLength(1);
    expect(h.o.activeTabId).toBe(7); // 沒有因為產生筆記而停止擷取
  });

  it('不翻譯（llm 關閉）時，筆記用 final 句子（沒有譯文）', async () => {
    const h = setup({ translate: false });
    await h.o.toggle(7);
    h.speak('a', 'Hello there.', 0);
    await h.o.stop();
    await h.o.requestNotes('B1');
    expect(h.calls[0]?.input.segments[0]).toMatchObject({ id: 'a', text: 'Hello there.', status: 'done', translations: {} });
  });

  it('NOTES_REQUEST 訊息觸發：廣播 NOTES_PROGRESS 與 NOTES_READY 到該分頁', async () => {
    const h = setup();
    await h.o.toggle(7);
    h.speak('a', 'Hello there.', 0);
    h.o.handleMessage({ t: 'NOTES_REQUEST', sessionId: 'sess-1', level: 'B1', langPair: ['en', 'zh'] });
    await tick();
    expect(ofType(h.broadcasts, 'NOTES_PROGRESS').map((m) => [m.done, m.total])).toEqual([[1, 2], [2, 2]]);
    expect(ofType(h.broadcasts, 'NOTES_READY')).toEqual([{ t: 'NOTES_READY', sessionId: 'sess-1', items: okResult.items, markdown: '# notes' }]);
    expect(h.broadcasts.every(([tab]) => tab === 7)).toBe(true);
  });

  it('影片時間：以快照時的時鐘內插（停止後仍可用）', async () => {
    const h = setup();
    await h.o.toggle(7);
    h.o.handleMessage({ t: 'CAPTURE_STATUS', sessionId: 'sess-1', audio: 'capturing', stt: 'ready' }); // 擷取時間軸 0 = epoch 1000
    h.o.handleMessage({ t: 'VIDEO_CLOCK', sessionId: 'sess-1', url: 'u', title: 't', samples: [
      { epochMs: 1000, videoTimeSec: 100, rate: 1, jump: true },
      { epochMs: 6000, videoTimeSec: 105, rate: 1 },
    ] });
    h.speak('a', 'Hello there.', 0);
    await h.o.stop();
    await h.o.requestNotes('B1');
    const vt = h.calls[0]?.videoTimeAt;
    expect(vt?.(2000)).toBeCloseTo(102);
  });

  it('來源語言設為 auto：用逐字稿中最常出現的語言決定學習語言', async () => {
    const h = setup({ sourceLang: 'auto' });
    await h.o.toggle(7);
    h.speak('a', '今日はいい天気です。', 0, 'ja');
    h.speak('b', 'これはペンです。', 2000, 'ja');
    h.speak('c', 'Hello.', 4000, 'en');
    await h.o.stop();
    await h.o.requestNotes('N3');
    expect(h.calls[0]?.input.langPair).toEqual(['ja', 'zh']);
  });

  it('明確指定 langPair 時以它為準', async () => {
    const h = setup();
    await h.o.toggle(7);
    h.speak('a', 'Hello.', 0);
    await h.o.requestNotes('B1', ['en', 'ja']);
    expect(h.calls[0]?.input.langPair).toEqual(['en', 'ja']);
  });

  describe('錯誤一律回報 ERROR(notes)，不丟例外、不假裝成功', () => {
    it('設定錯誤（LLMError）：訊息原樣帶出，retryable 依種類', async () => {
      const h = setup({ runNotes: async () => { throw new LLMError('forbidden-origin', '請設定 OLLAMA_ORIGINS'); } });
      await h.o.toggle(7);
      h.speak('a', 'Hello.', 0);
      expect(await h.o.requestNotes('B1')).toBeNull();
      expect(ofType(h.broadcasts, 'ERROR')).toEqual([{ t: 'ERROR', scope: 'notes', message: '請設定 OLLAMA_ORIGINS', retryable: false }]);
      expect(ofType(h.broadcasts, 'NOTES_READY')).toHaveLength(0);
    });

    it('額度用盡等「稍後可再試」的錯誤 retryable: true', async () => {
      const h = setup({ runNotes: async () => { throw new LLMError('quota', '額度用盡'); } });
      await h.o.toggle(7);
      h.speak('a', 'Hello.', 0);
      await h.o.requestNotes('B1');
      expect(ofType(h.broadcasts, 'ERROR')[0]).toMatchObject({ retryable: true });
    });

    it('一般錯誤', async () => {
      const h = setup({ runNotes: async () => { throw new Error('boom'); } });
      await h.o.toggle(7);
      h.speak('a', 'Hello.', 0);
      await h.o.requestNotes('B1');
      expect(ofType(h.broadcasts, 'ERROR')[0]).toMatchObject({ scope: 'notes', message: 'boom', retryable: false });
    });

    it('沒有任何擷取紀錄 / session 不存在 / 沒有逐字稿 / 沒設定筆記功能', async () => {
      const none = setup();
      expect(await none.o.requestNotes('B1')).toBeNull();

      const wrong = setup();
      await wrong.o.toggle(7);
      wrong.speak('a', 'Hello.', 0);
      wrong.o.handleMessage({ t: 'NOTES_REQUEST', sessionId: 'old-session', level: 'B1', langPair: ['en', 'zh'] });
      await tick();
      expect(ofType(wrong.broadcasts, 'ERROR')[0]?.message).toContain('找不到');

      const empty = setup();
      await empty.o.toggle(7);
      expect(await empty.o.requestNotes('B1')).toBeNull();
      expect(ofType(empty.broadcasts, 'ERROR')[0]?.message).toContain('沒有任何逐字稿');

      const unset = setup({ runNotes: null });
      await unset.o.toggle(7);
      unset.speak('a', 'Hello.', 0);
      expect(await unset.o.requestNotes('B1')).toBeNull();
      expect(ofType(unset.broadcasts, 'ERROR')[0]?.message).toContain('尚未設定');
    });
  });
});
