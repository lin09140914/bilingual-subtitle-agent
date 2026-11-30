import { describe, expect, it } from 'vitest';
import { sendToTab, type TabsLike } from '../../src/background/tab-messaging';

/** 模擬 chrome.tabs.sendMessage：對無效 tabId「同步丟出例外」（真實 Chrome 的行為），而不是回傳被拒絕的 Promise */
function chromeLikeTabs(openTabs: number[]): TabsLike & { sent: Array<[number, unknown]> } {
  const sent: Array<[number, unknown]> = [];
  return {
    sent,
    sendMessage(tabId: number, message: unknown) {
      if (!(tabId >= 0)) {
        throw new Error("Error in invocation of tabs.sendMessage(integer tabId, any message, optional object options, optional function callback): Error at parameter 'tabId': Value must be at least 0.");
      }
      if (!openTabs.includes(tabId)) return Promise.reject(new Error('Could not establish connection. Receiving end does not exist.'));
      sent.push([tabId, message]);
      return Promise.resolve(undefined);
    },
  };
}

describe('sendToTab', () => {
  it('有效分頁：送出並回傳 true', async () => {
    const tabs = chromeLikeTabs([7]);
    expect(await sendToTab(tabs, 7, { t: 'x' })).toBe(true);
    expect(tabs.sent).toEqual([[7, { t: 'x' }]]);
  });

  it('tabId = -1（service worker 重啟後 / 歷史紀錄的筆記）：不呼叫 chrome、不丟例外、回傳 false', async () => {
    const tabs = chromeLikeTabs([7]);
    await expect(sendToTab(tabs, -1, { t: 'x' })).resolves.toBe(false);
    expect(tabs.sent).toEqual([]);
  });

  it('證明舊寫法會出事：同步例外接不住 .catch', () => {
    const tabs = chromeLikeTabs([]);
    // 舊寫法：tabs.sendMessage(-1, m).catch(...) —— 在 .catch 之前就已經丟出
    expect(() => tabs.sendMessage(-1, {}).catch(() => undefined)).toThrow(/Value must be at least 0/);
  });

  it('其他無效值（NaN、小數、負數、undefined 強轉）也都忽略', async () => {
    const tabs = chromeLikeTabs([1]);
    for (const bad of [Number.NaN, 1.5, -5, Number.POSITIVE_INFINITY, undefined as unknown as number]) {
      await expect(sendToTab(tabs, bad, {})).resolves.toBe(false);
    }
    expect(tabs.sent).toEqual([]);
  });

  it('分頁已關閉 / 沒有接收端（非同步被拒絕）：回傳 false，不丟例外', async () => {
    await expect(sendToTab(chromeLikeTabs([]), 99, {})).resolves.toBe(false);
  });

  it('tabId = 0 是合法的（不是「沒有」）', async () => {
    const tabs = chromeLikeTabs([0]);
    expect(await sendToTab(tabs, 0, 'hi')).toBe(true);
  });
});
