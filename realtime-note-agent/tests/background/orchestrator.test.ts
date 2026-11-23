import { beforeEach, describe, expect, it } from 'vitest';
import { Orchestrator, type OrchestratorDeps } from '../../src/background/orchestrator';
import type { OffscreenCmd, OffscreenReply } from '../../src/offscreen/internal-messages';
import type { Msg } from '../../src/shared/messages';

function makeDeps(over: Partial<OrchestratorDeps> = {}) {
  const calls: string[] = [];
  const cmds: OffscreenCmd[] = [];
  const badges: Array<[number, string, string]> = [];
  const logs: unknown[][] = [];
  let id = 0;
  const deps: OrchestratorDeps = {
    getStreamId: async (tabId) => {
      calls.push(`streamId:${tabId}`);
      return `stream-${tabId}`;
    },
    ensureOffscreen: async () => void calls.push('ensureOffscreen'),
    closeOffscreen: async () => void calls.push('closeOffscreen'),
    startVideoClock: async (tabId, sessionId) => void calls.push(`videoClock:start:${tabId}:${sessionId}`),
    stopVideoClock: async (tabId) => void calls.push(`videoClock:stop:${tabId}`),
    sendToOffscreen: async (cmd): Promise<OffscreenReply> => {
      cmds.push(cmd);
      calls.push(`offscreen:${cmd.cmd}`);
      return { ok: true };
    },
    getTab: async () => ({ url: 'https://example.com/v', title: 'Video' }),
    getSettings: async () => ({
      sourceLang: 'auto',
      targetLang: 'zh',
      stt: 'local-whisper',
      sttSettings: { localWhisperUrl: 'ws://localhost:8000/asr', geminiApiKey: '', geminiModel: 'm' },
    }),
    setBadge: (tabId, text, kind) => void badges.push([tabId, text, kind]),
    newId: () => `sess-${++id}`,
    now: () => 1000,
    log: (...a) => void logs.push(a),
    ...over,
  };
  return { deps, calls, cmds, badges, logs };
}

const status = (sessionId: string, audio: 'idle' | 'starting' | 'capturing' | 'error', stt: 'idle' | 'connecting' | 'ready' | 'degraded' | 'error', detail?: string): Msg => ({
  t: 'CAPTURE_STATUS',
  sessionId,
  audio,
  stt,
  detail,
});

describe('Orchestrator', () => {
  let h: ReturnType<typeof makeDeps>;
  let o: Orchestrator;
  beforeEach(() => {
    h = makeDeps();
    o = new Orchestrator(h.deps);
  });

  it('點圖示開始：先取 stream ID，再開 offscreen，再送 START（stream ID 交給 offscreen）', async () => {
    await o.toggle(7);
    expect(h.calls).toEqual(['streamId:7', 'ensureOffscreen', 'offscreen:START', 'videoClock:start:7:sess-1']);
    expect(h.cmds[0]).toMatchObject({ cmd: 'START', tabId: 7, streamId: 'stream-7', sessionId: 'sess-1', sourceLang: 'auto', stt: 'local-whisper' });
    expect(h.badges.at(-1)).toEqual([7, 'ON', 'ok']);
    expect(o.activeTabId).toBe(7);
  });

  it('再點一次同一分頁：停止、關 offscreen、清徽章', async () => {
    await o.toggle(7);
    await o.toggle(7);
    expect(h.calls.slice(-3)).toEqual(['offscreen:STOP', 'videoClock:stop:7', 'closeOffscreen']);
    expect(h.badges.at(-1)).toEqual([7, '', 'off']);
    expect(o.activeTabId).toBeNull();
  });

  it('改點另一個分頁：先停掉前一個，每次都重新取得 stream ID', async () => {
    await o.toggle(7);
    await o.toggle(8);
    expect(h.calls.filter((c) => c.startsWith('streamId'))).toEqual(['streamId:7', 'streamId:8']);
    expect(h.cmds.map((c) => c.cmd)).toEqual(['START', 'STOP', 'START']);
    expect(o.activeTabId).toBe(8);
  });

  it('取得 stream ID 失敗：徽章 ERR、不開 offscreen、狀態回到可再試', async () => {
    h = makeDeps({
      getStreamId: async () => {
        throw new Error('Extension has not been invoked for the current page (see activeTab permission). Chrome pages cannot be captured.');
      },
    });
    o = new Orchestrator(h.deps);
    await o.toggle(3);
    expect(h.badges.at(-1)).toEqual([3, 'ERR', 'error']);
    expect(h.calls).not.toContain('ensureOffscreen');
    expect(h.logs.flat().join(' ')).toContain('no-permission');
    // 再點一次可以重新嘗試（不卡在錯誤狀態）
    h.deps.getStreamId = async () => 'ok';
    await o.toggle(3);
    expect(h.badges.at(-1)).toEqual([3, 'ON', 'ok']);
  });

  it('offscreen 回報啟動失敗：徽章 ERR，並清理 offscreen', async () => {
    h = makeDeps({ sendToOffscreen: async (cmd) => (cmd.cmd === 'START' ? { ok: false, error: 'Cannot capture a tab with an active stream.' } : { ok: true }) });
    o = new Orchestrator(h.deps);
    await o.toggle(5);
    expect(h.badges.at(-1)).toEqual([5, 'ERR', 'error']);
    expect(h.calls).toContain('closeOffscreen');
    expect(h.logs.flat().join(' ')).toContain('busy');
  });

  it('分頁被關閉：自動停止；其他分頁關閉不影響', async () => {
    await o.toggle(7);
    await o.onTabRemoved(99);
    expect(o.activeTabId).toBe(7);
    await o.onTabRemoved(7);
    expect(o.activeTabId).toBeNull();
  });

  it('依 STT 狀態調整徽章：error → STT、degraded → …、ready → ON', async () => {
    await o.toggle(7);
    o.handleMessage(status('sess-1', 'capturing', 'error', '請先啟動 whisper-server'));
    expect(h.badges.at(-1)).toEqual([7, 'STT', 'error']);
    o.handleMessage(status('sess-1', 'capturing', 'degraded'));
    expect(h.badges.at(-1)).toEqual([7, '…', 'busy']);
    o.handleMessage(status('sess-1', 'capturing', 'ready'));
    expect(h.badges.at(-1)).toEqual([7, 'ON', 'ok']);
    o.handleMessage(status('sess-1', 'error', 'ready', 'busy: ...'));
    expect(h.badges.at(-1)).toEqual([7, 'ERR', 'error']);
  });

  it('忽略其他 session 的訊息與非本專案訊息', async () => {
    await o.toggle(7);
    const before = h.badges.length;
    expect(o.handleMessage(status('old-session', 'error', 'error'))).toBe(true);
    expect(h.badges.length).toBe(before);
    expect(o.handleMessage({ hello: 'world' })).toBe(false);
    expect(o.handleMessage('x')).toBe(false);
  });

  it('transcript：同一句的 partial 被 final 取代，final 不被較晚到的 partial 覆蓋，依時間排序', async () => {
    await o.toggle(7);
    const r = (segmentId: string, text: string, final: boolean, t: number): Msg => ({
      t: 'ASR_RESULT',
      sessionId: 'sess-1',
      result: { segmentId, text, lang: 'en', final, tStartMs: t, tEndMs: t + 500 },
    });
    o.handleMessage(r('b', 'Second', true, 2000));
    o.handleMessage(r('a', 'Fir', false, 0));
    o.handleMessage(r('a', 'First.', true, 0));
    o.handleMessage(r('a', 'Fi', false, 0)); // 亂序的舊 partial
    expect(o.getTranscript().map((x) => [x.text, x.final])).toEqual([
      ['First.', true],
      ['Second', true],
    ]);
  });

  it('UI 送 CAPTURE_STOP 可停止目前 session', async () => {
    await o.toggle(7);
    o.handleMessage({ t: 'CAPTURE_STOP', sessionId: 'sess-1' } satisfies Msg);
    await new Promise((r) => setTimeout(r, 0));
    expect(o.activeTabId).toBeNull();
  });
});
