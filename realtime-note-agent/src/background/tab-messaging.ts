export interface TabsLike {
  sendMessage(tabId: number, message: unknown): Promise<unknown>;
}

/**
 * 傳訊息給分頁，傳不到就忽略，回傳是否送出。
 *
 * 為什麼不能只 `.catch()`：`chrome.tabs.sendMessage` 對無效的 tabId（< 0、非整數）會「同步丟出例外」
 * （"Error at parameter 'tabId': Value must be at least 0."），`.catch` 接不到。
 * 無效 tabId 會出現在：service worker 重啟後（記憶體裡的 tabId 沒了）、筆記來自歷史紀錄而不是目前這次擷取。
 * 分頁已關閉或沒有接收端（沒注入 content script）則是非同步被拒絕，也一併忽略。
 */
export async function sendToTab(tabs: TabsLike, tabId: number, message: unknown): Promise<boolean> {
  if (!Number.isInteger(tabId) || tabId < 0) return false;
  try {
    await tabs.sendMessage(tabId, message);
    return true;
  } catch {
    return false;
  }
}
