// 歷史紀錄：每次擷取結束自動存檔、再開始新的擷取不會覆蓋舊的、可從歷史產生筆記／重載字幕。
import { describe, expect, it } from 'vitest';
import { Orchestrator, type OrchestratorDeps, type Translator } from '../../src/background/orchestrator';
import { InMemoryHistoryStore, type HistoryRecord, type HistoryStore } from '../../src/history/store';
import type { Msg } from '../../src/shared/messages';
import type { NotesInput, NotesResult } from '../../src/agent/pipeline';
import type { OverlayCmd } from '../../src/shared/subtitle-track';
import type { Segment } from '../../src/shared/types';

interface Opts {
  store?: HistoryStore;
  segmentsFor?: (sessionId: string) => Segment[];
  saveFails?: boolean;
}

function makeDeps(opts: Opts = {}) {
  const store = opts.store ?? new InMemoryHistoryStore();
  let n = 0;
  let clock = 0; // 第一次 now() 回傳 1000 = 第一個 session 的 startedAt
  const logs: string[] = [];
  const injected: unknown[] = [];
  const overlay: OverlayCmd[] = [];
  const notesInputs: NotesInput[] = [];
  let currentSession = '';
  const translator: Translator = {
    start: async () => undefined,
    submit: () => undefined,
    flush: async () => undefined,
    stop: () => undefined,
    getLatencyStats: () => ({ count: 0, p50: undefined, p95: undefined }),
    getSegments: () => (opts.segmentsFor ?? defaultSegments)(currentSession),
  };
  const history: HistoryStore = opts.saveFails
    ? { ...store, save: async () => Promise.reject(new Error('QuotaExceededError')), list: () => store.list(), get: (id) => store.get(id), delete: (id) => store.delete(id), clear: () => store.clear() }
    : store;
  const deps: OrchestratorDeps = {
    history,
    getStreamId: async () => 'sid',
    ensureOffscreen: async () => undefined,
    closeOffscreen: async () => undefined,
    sendToOffscreen: async () => ({ ok: true }),
    startVideoClock: async () => undefined,
    stopVideoClock: async () => undefined,
    injectOverlay: async (_tab, cfg) => void injected.push(cfg),
    sendOverlay: (_tab, cmd) => void overlay.push(cmd),
    getTab: async () => ({ url: 'https://example.com/watch?v=1', title: '測試影片' }),
    getSettings: async () => ({
      sourceLang: 'ja',
      targetLang: 'zh',
      stt: 'local-whisper',
      sttSettings: { localWhisperUrl: 'ws://x', geminiApiKey: '', geminiModel: 'm' },
      llm: null,
      mode: 'realtime',
    }),
    createTranslator: (session) => {
      currentSession = session.id;
      return translator;
    },
    runNotes: async (input): Promise<NotesResult> => {
      notesInputs.push(input);
      return {
        items: [],
        markdown: '# notes',
        report: { skippedSegments: 0, filteredByLevel: 0, knownRemoved: 0, duplicatesMerged: 0, dropped: [], failedChunks: [], chunks: 1 } as unknown as NotesResult['report'],
      };
    },
    setBadge: () => undefined,
    newId: () => `sess-${++n}`,
    now: () => (clock += 1000),
    log: (...a) => void logs.push(a.map(String).join(' ')),
  };
  return { deps, store, logs, injected, overlay, notesInputs };
}

const defaultSegments = (sessionId: string): Segment[] => [
  { id: 'a', sessionId, tStartMs: 1000, tEndMs: 3000, text: 'こんにちは', lang: 'ja', translations: { zh: '你好' }, status: 'done' },
];

const clockMsg = (sessionId: string): Msg => ({
  t: 'VIDEO_CLOCK',
  sessionId,
  url: 'https://example.com/watch?v=1',
  title: '測試影片',
  samples: [
    { epochMs: 1000, videoTimeSec: 100, rate: 1 }, // = 擷取時間 0
    { epochMs: 11_000, videoTimeSec: 110, rate: 1 },
  ],
});

describe('歷史紀錄存檔（orchestrator）', () => {
  it('擷取結束自動存檔：標題、網址、語言、模式、逐字稿與譯文、影片時鐘', async () => {
    const h = makeDeps();
    const o = new Orchestrator(h.deps);
    await o.toggle(7);
    o.handleMessage(clockMsg('sess-1'));
    await o.toggle(7);

    const list = await h.store.list();
    expect(list).toHaveLength(1);
    const rec = (await h.store.get('sess-1')) as HistoryRecord;
    expect(rec).toMatchObject({
      id: 'sess-1',
      url: 'https://example.com/watch?v=1',
      title: '測試影片',
      sourceLang: 'ja',
      targetLang: 'zh',
      mode: 'realtime',
      segmentCount: 1,
    });
    expect(rec.segments[0]?.translations.zh).toBe('你好');
    expect(rec.clock.length).toBeGreaterThan(0);
    expect(rec.endedAt).toBeGreaterThan(rec.startedAt);
    expect(h.logs.some((l) => l.includes('已存進歷史紀錄'))).toBe(true);
  });

  it('再開始新的擷取不會覆蓋舊的（兩筆都在，新的在前）', async () => {
    const h = makeDeps();
    const o = new Orchestrator(h.deps);
    await o.toggle(7);
    await o.toggle(7); // 第一次結束
    await o.toggle(7); // 誤按：又開始第二次
    await o.toggle(7);
    expect((await h.store.list()).map((e) => e.id)).toEqual(['sess-2', 'sess-1']);
    expect((await h.store.get('sess-1'))?.segments).toHaveLength(1);
  });

  it('沒有任何句子 → 不存', async () => {
    const h = makeDeps({ segmentsFor: () => [] });
    const o = new Orchestrator(h.deps);
    await o.toggle(7);
    await o.toggle(7);
    expect(await h.store.list()).toEqual([]);
  });

  it('存檔失敗不影響結束流程，只留錯誤說明；最近一次的結果仍在記憶體', async () => {
    const h = makeDeps({ saveFails: true });
    const o = new Orchestrator(h.deps);
    await o.toggle(7);
    await o.toggle(7);
    expect(o.getState()).toBeNull();
    expect(h.logs.some((l) => l.includes('[錯誤:history]') && l.includes('QuotaExceededError'))).toBe(true);
    const r = await o.requestNotes('N3');
    expect(r).not.toBeNull(); // 走記憶體裡的 lastFinished
  });
});

describe('從歷史紀錄產生筆記', () => {
  it('指定舊的 session id：即使之後又開始了新的擷取，仍用當時的逐字稿', async () => {
    const h = makeDeps();
    const o = new Orchestrator(h.deps);
    await o.toggle(7);
    await o.toggle(7); // sess-1 結束
    await o.toggle(7);
    await o.toggle(7); // sess-2 結束，lastFinished 現在是 sess-2
    const r = await o.requestNotes('N3', undefined, 'sess-1');
    expect(r).not.toBeNull();
    expect(h.notesInputs.at(-1)?.session.id).toBe('sess-1');
    expect(h.notesInputs.at(-1)?.segments[0]?.text).toBe('こんにちは');
  });

  it('service worker 重啟（記憶體是空的）後，不指定 id 就用歷史紀錄最新的一筆', async () => {
    const store = new InMemoryHistoryStore();
    const first = makeDeps({ store });
    const o1 = new Orchestrator(first.deps);
    await o1.toggle(7);
    await o1.toggle(7);

    const second = makeDeps({ store }); // 新的 Orchestrator = 記憶體清空
    const o2 = new Orchestrator(second.deps);
    const r = await o2.requestNotes('N3');
    expect(r).not.toBeNull();
    expect(second.notesInputs[0]?.session).toMatchObject({ id: 'sess-1', title: '測試影片', targetLang: 'zh' });
  });

  it('找不到紀錄 → 回報錯誤，不呼叫 LLM', async () => {
    const h = makeDeps();
    const o = new Orchestrator(h.deps);
    expect(await o.requestNotes('N3', undefined, 'nope')).toBeNull();
    expect(h.notesInputs).toEqual([]);
  });
});

describe('重載字幕（replayHistory）', () => {
  it('把歷史紀錄的字幕軌載入指定分頁：先注入（live=false），再送 TRACK', async () => {
    const h = makeDeps();
    const o = new Orchestrator(h.deps);
    await o.toggle(7);
    o.handleMessage(clockMsg('sess-1'));
    await o.toggle(7);
    h.injected.length = 0;
    h.overlay.length = 0;

    const r = await o.replayHistory('sess-1', 9);
    expect(r).toMatchObject({ cues: 1, url: 'https://example.com/watch?v=1', title: '測試影片' });
    expect(h.injected).toEqual([{ sessionId: 'sess-1', targetLang: 'zh', live: false }]);
    const track = h.overlay[0];
    expect(track).toMatchObject({ cmd: 'TRACK', sessionId: 'sess-1' });
    if (track?.cmd === 'TRACK') expect(track.cues).toEqual([{ startSec: 101, endSec: 103, text: 'こんにちは', translation: '你好' }]);
  });

  it('找不到 → null；沒有影片時鐘 → cues 0 且不注入', async () => {
    const h = makeDeps();
    const o = new Orchestrator(h.deps);
    expect(await o.replayHistory('nope', 9)).toBeNull();
    await o.toggle(7);
    await o.toggle(7); // 沒有 VIDEO_CLOCK
    h.injected.length = 0;
    expect(await o.replayHistory('sess-1', 9)).toMatchObject({ cues: 0 });
    expect(h.injected).toEqual([]);
  });
});
