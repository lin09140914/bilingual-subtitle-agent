// popup ↔ background 的內部訊息（不屬於凍結契約 messages.ts，只在擴充功能內部使用）。
import type { CaptureMode } from '../shared/ui-settings';
import type { SessionPhase } from './orchestrator';

export type PopupCmd =
  | { target: 'background'; cmd: 'POPUP_GET_STATE' }
  /** streamId 由 popup 在使用者按下按鈕的當下取得（可省略，省略時由 background 自己取） */
  | { target: 'background'; cmd: 'POPUP_START'; tabId: number; streamId?: string }
  | { target: 'background'; cmd: 'POPUP_STOP' };

export interface PopupState {
  phase: 'idle' | SessionPhase;
  tabId: number | null;
  mode?: CaptureMode;
  /** offscreen 回報的狀態說明，例如「辨識中 45%」 */
  detail?: string;
}

export type PopupReply = { ok: true; state: PopupState } | { ok: false; error: string };

export function isPopupCmd(m: unknown): m is PopupCmd {
  if (typeof m !== 'object' || m === null) return false;
  const o = m as { target?: unknown; cmd?: unknown; tabId?: unknown; streamId?: unknown };
  if (o.target !== 'background') return false;
  if (o.cmd === 'POPUP_GET_STATE' || o.cmd === 'POPUP_STOP') return true;
  return (
    o.cmd === 'POPUP_START' &&
    typeof o.tabId === 'number' &&
    (o.streamId === undefined || typeof o.streamId === 'string')
  );
}

export interface PopupHost {
  getState(): { phase: SessionPhase; tabId: number; mode?: CaptureMode; detail?: string } | null;
  start(tabId: number): Promise<void>;
  stop(): Promise<void>;
}

/**
 * 處理 popup 指令。`prefetched` 由 background 的 getStreamId 取用：popup 在按鈕點擊當下取得的 streamId，
 * 比 service worker 事後再取更不容易被「需要使用者操作」的限制擋下。
 */
export async function handlePopupCmd(
  cmd: PopupCmd,
  host: PopupHost,
  prefetched: { set(tabId: number, streamId: string): void; clear(): void },
): Promise<PopupReply> {
  const snapshot = (): PopupState => {
    const s = host.getState();
    return s ? { phase: s.phase, tabId: s.tabId, mode: s.mode, detail: s.detail } : { phase: 'idle', tabId: null };
  };
  try {
    switch (cmd.cmd) {
      case 'POPUP_GET_STATE':
        return { ok: true, state: snapshot() };
      case 'POPUP_START':
        if (cmd.streamId) prefetched.set(cmd.tabId, cmd.streamId);
        else prefetched.clear();
        await host.start(cmd.tabId);
        return { ok: true, state: snapshot() };
      case 'POPUP_STOP':
        await host.stop();
        return { ok: true, state: snapshot() };
    }
  } catch (e) {
    prefetched.clear();
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
