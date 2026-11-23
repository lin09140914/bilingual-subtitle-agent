import { describe, expect, it } from 'vitest';
import { handleHistoryCmd, isHistoryCmd, type HistoryHost } from '../../src/background/history-handler';

const host = (over: Partial<HistoryHost> = {}): HistoryHost => ({
  replayHistory: async () => ({ cues: 3, url: 'https://x', title: 'T' }),
  requestNotes: async () => ({ markdown: '# 筆記', items: [1, 2] }),
  ...over,
});

describe('isHistoryCmd', () => {
  it('認得兩種指令', () => {
    expect(isHistoryCmd({ target: 'background', cmd: 'HISTORY_REPLAY', id: 'a', tabId: 3 })).toBe(true);
    expect(isHistoryCmd({ target: 'background', cmd: 'HISTORY_NOTES', id: 'a', level: 'N3' })).toBe(true);
  });

  it('拒絕格式不對：缺 id、tabId 型別錯、未知等級、其他指令', () => {
    expect(isHistoryCmd({ target: 'background', cmd: 'HISTORY_REPLAY', id: '', tabId: 3 })).toBe(false);
    expect(isHistoryCmd({ target: 'background', cmd: 'HISTORY_REPLAY', id: 'a', tabId: '3' })).toBe(false);
    expect(isHistoryCmd({ target: 'background', cmd: 'HISTORY_NOTES', id: 'a', level: 'Z9' })).toBe(false);
    expect(isHistoryCmd({ target: 'background', cmd: 'POPUP_STOP' })).toBe(false);
    expect(isHistoryCmd({ target: 'offscreen', cmd: 'HISTORY_REPLAY', id: 'a', tabId: 1 })).toBe(false);
    expect(isHistoryCmd(null)).toBe(false);
  });
});

describe('handleHistoryCmd', () => {
  it('REPLAY 成功：回傳字幕條數與紀錄網址', async () => {
    expect(await handleHistoryCmd({ target: 'background', cmd: 'HISTORY_REPLAY', id: 'a', tabId: 3 }, host())).toEqual({
      ok: true,
      kind: 'replay',
      cues: 3,
      url: 'https://x',
      title: 'T',
    });
  });

  it('REPLAY：找不到紀錄、沒有影片時間資料，各給明確說明', async () => {
    const missing = await handleHistoryCmd(
      { target: 'background', cmd: 'HISTORY_REPLAY', id: 'a', tabId: 3 },
      host({ replayHistory: async () => null }),
    );
    expect(missing).toMatchObject({ ok: false, error: expect.stringContaining('找不到') });
    const noClock = await handleHistoryCmd(
      { target: 'background', cmd: 'HISTORY_REPLAY', id: 'a', tabId: 3 },
      host({ replayHistory: async () => ({ cues: 0, url: 'u', title: 't' }) }),
    );
    expect(noClock).toMatchObject({ ok: false, error: expect.stringContaining('沒有影片時間') });
  });

  it('NOTES 成功與失敗；例外轉成錯誤回覆', async () => {
    expect(await handleHistoryCmd({ target: 'background', cmd: 'HISTORY_NOTES', id: 'a', level: 'B1' }, host())).toEqual({
      ok: true,
      kind: 'notes',
      markdown: '# 筆記',
      items: 2,
    });
    expect(
      await handleHistoryCmd({ target: 'background', cmd: 'HISTORY_NOTES', id: 'a', level: 'B1' }, host({ requestNotes: async () => null })),
    ).toMatchObject({ ok: false });
    expect(
      await handleHistoryCmd(
        { target: 'background', cmd: 'HISTORY_NOTES', id: 'a', level: 'B1' },
        host({ requestNotes: async () => Promise.reject(new Error('boom')) }),
      ),
    ).toEqual({ ok: false, error: 'boom' });
  });
});
