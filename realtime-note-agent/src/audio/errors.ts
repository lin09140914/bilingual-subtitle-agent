export type CaptureErrorKind = 'no-permission' | 'no-audio' | 'busy' | 'unknown';

const USER_MESSAGES: Record<CaptureErrorKind, string> = {
  'no-permission': '沒有擷取此分頁的權限：請在目標分頁上點擴充功能圖示後再開始（chrome:// 等瀏覽器內建頁面無法擷取）。',
  'no-audio': '此分頁沒有可擷取的音訊：請確認影片正在播放且沒有被靜音。',
  busy: '此分頁的音訊已被占用：可能已在擷取中，或有其他擴充功能/工具正在擷取，請先停止後再試。',
  unknown: '音訊擷取失敗。',
};

export class CaptureError extends Error {
  constructor(
    readonly kind: CaptureErrorKind,
    readonly original?: unknown,
  ) {
    super(USER_MESSAGES[kind]);
    this.name = 'CaptureError';
  }
}

/** 把 chrome.tabCapture / getUserMedia 的各種錯誤歸類成可給使用者看的種類。 */
export function classifyCaptureError(err: unknown): CaptureError {
  if (err instanceof CaptureError) return err;
  const name = err instanceof Error ? err.name : '';
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();

  if (
    msg.includes('active stream') ||
    msg.includes('already') ||
    msg.includes('in use') ||
    name === 'NotReadableError' ||
    msg.includes('could not start')
  ) {
    return new CaptureError('busy', err);
  }
  if (
    name === 'NotAllowedError' ||
    msg.includes('not been invoked') ||
    msg.includes('activetab') ||
    msg.includes('cannot be captured') ||
    msg.includes('permission')
  ) {
    return new CaptureError('no-permission', err);
  }
  if (name === 'NotFoundError' || msg.includes('no audio')) {
    return new CaptureError('no-audio', err);
  }
  return new CaptureError('unknown', err);
}

/** 放進 CaptureState 'error' 的 detail 字串：`<kind>: <訊息>`，UI 可依前綴分類。 */
export function formatCaptureDetail(e: CaptureError): string {
  return `${e.kind}: ${e.message}`;
}
