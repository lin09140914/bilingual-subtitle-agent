import { describe, expect, it } from 'vitest';
import { handlePopupCmd, isPopupCmd, type PopupHost } from '../../src/background/popup-handler';
import type { SessionPhase } from '../../src/background/orchestrator';

function setup(opts: { failStart?: boolean } = {}) {
  let active: { phase: SessionPhase; tabId: number } | null = null;
  const prefetched = new Map<number, string>();
  const calls: string[] = [];
  const host: PopupHost = {
    getState: () => active,
    async start(tabId) {
      calls.push(`start:${tabId}`);
      if (opts.failStart) throw new Error('boom');
      active = { phase: 'capturing', tabId };
    },
    async stop() {
      calls.push('stop');
      active = null;
    },
  };
  const store = {
    set: (tabId: number, id: string) => void prefetched.set(tabId, id),
    clear: () => prefetched.clear(),
  };
  return { host, store, prefetched, calls };
}

describe('isPopupCmd', () => {
  it('認得三種指令', () => {
    expect(isPopupCmd({ target: 'background', cmd: 'POPUP_GET_STATE' })).toBe(true);
    expect(isPopupCmd({ target: 'background', cmd: 'POPUP_STOP' })).toBe(true);
    expect(isPopupCmd({ target: 'background', cmd: 'POPUP_START', tabId: 3 })).toBe(true);
    expect(isPopupCmd({ target: 'background', cmd: 'POPUP_START', tabId: 3, streamId: 'abc' })).toBe(true);
  });

  it('拒絕格式不對的訊息（含 offscreen 指令與契約訊息）', () => {
    expect(isPopupCmd(null)).toBe(false);
    expect(isPopupCmd({ target: 'offscreen', cmd: 'START' })).toBe(false);
    expect(isPopupCmd({ t: 'ASR_RESULT' })).toBe(false);
    expect(isPopupCmd({ target: 'background', cmd: 'POPUP_START' })).toBe(false); // 缺 tabId
    expect(isPopupCmd({ target: 'background', cmd: 'POPUP_START', tabId: '3' })).toBe(false);
    expect(isPopupCmd({ target: 'background', cmd: 'POPUP_START', tabId: 3, streamId: 7 })).toBe(false);
    expect(isPopupCmd({ target: 'background', cmd: 'RM_RF' })).toBe(false);
  });
});

describe('handlePopupCmd', () => {
  it('沒有擷取時狀態是 idle', async () => {
    const h = setup();
    expect(await handlePopupCmd({ target: 'background', cmd: 'POPUP_GET_STATE' }, h.host, h.store)).toEqual({
      ok: true,
      state: { phase: 'idle', tabId: null },
    });
  });

  it('START：先登記 popup 取得的 streamId，再開始，回報擷取中', async () => {
    const h = setup();
    const r = await handlePopupCmd({ target: 'background', cmd: 'POPUP_START', tabId: 7, streamId: 'sid' }, h.host, h.store);
    expect(h.prefetched.get(7)).toBe('sid');
    expect(h.calls).toEqual(['start:7']);
    expect(r).toEqual({ ok: true, state: { phase: 'capturing', tabId: 7 } });
  });

  it('START 沒帶 streamId：清掉舊的，避免用到過期的 id', async () => {
    const h = setup();
    h.store.set(7, 'old');
    await handlePopupCmd({ target: 'background', cmd: 'POPUP_START', tabId: 7 }, h.host, h.store);
    expect(h.prefetched.size).toBe(0);
  });

  it('START 失敗：回報錯誤並清掉 streamId', async () => {
    const h = setup({ failStart: true });
    const r = await handlePopupCmd({ target: 'background', cmd: 'POPUP_START', tabId: 7, streamId: 'sid' }, h.host, h.store);
    expect(r).toEqual({ ok: false, error: 'boom' });
    expect(h.prefetched.size).toBe(0);
  });

  it('STOP：停止並回到 idle', async () => {
    const h = setup();
    await handlePopupCmd({ target: 'background', cmd: 'POPUP_START', tabId: 7 }, h.host, h.store);
    const r = await handlePopupCmd({ target: 'background', cmd: 'POPUP_STOP' }, h.host, h.store);
    expect(h.calls).toEqual(['start:7', 'stop']);
    expect(r).toEqual({ ok: true, state: { phase: 'idle', tabId: null } });
  });
});
