import { classifyCaptureError } from './errors';

/**
 * 在 service worker 內取得 tabCapture stream ID。
 * 必須在使用者操作擴充功能（點圖示等）之後呼叫；取得後要立刻交給 offscreen document（用一次即失效、數秒後過期）。
 */
export function getTabStreamId(tabId: number): Promise<string> {
  return new Promise((resolve, reject) => {
    chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, (streamId) => {
      const err = chrome.runtime.lastError;
      if (err || !streamId) {
        reject(classifyCaptureError(new Error(err?.message ?? 'no stream id')));
        return;
      }
      resolve(streamId);
    });
  });
}
