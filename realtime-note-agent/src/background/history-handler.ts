// popup ↔ background：歷史紀錄中「必須由 service worker 做」的操作（注入分頁、呼叫 LLM）。
// 列表、刪除、匯出由 popup 直接讀寫 IndexedDB（同源），不經過這裡。
import { ALL_LEVELS } from '../agent/levels';
import type { Level } from '../shared/types';

export type HistoryCmd =
  | { target: 'background'; cmd: 'HISTORY_REPLAY'; id: string; tabId: number }
  | { target: 'background'; cmd: 'HISTORY_NOTES'; id: string; level: Level };

export type HistoryReply =
  | { ok: true; kind: 'replay'; cues: number; url: string; title: string }
  | { ok: true; kind: 'notes'; markdown: string; items: number }
  | { ok: false; error: string };

export function isHistoryCmd(m: unknown): m is HistoryCmd {
  if (typeof m !== 'object' || m === null) return false;
  const o = m as { target?: unknown; cmd?: unknown; id?: unknown; tabId?: unknown; level?: unknown };
  if (o.target !== 'background' || typeof o.id !== 'string' || o.id === '') return false;
  if (o.cmd === 'HISTORY_REPLAY') return typeof o.tabId === 'number';
  if (o.cmd === 'HISTORY_NOTES') return typeof o.level === 'string' && (ALL_LEVELS as readonly string[]).includes(o.level);
  return false;
}

export interface HistoryHost {
  replayHistory(id: string, tabId: number): Promise<{ cues: number; url: string; title: string } | null>;
  requestNotes(level: Level, langPair?: undefined, sessionId?: string): Promise<{ markdown: string; items: unknown[] } | null>;
}

export async function handleHistoryCmd(cmd: HistoryCmd, host: HistoryHost): Promise<HistoryReply> {
  try {
    if (cmd.cmd === 'HISTORY_REPLAY') {
      const r = await host.replayHistory(cmd.id, cmd.tabId);
      if (!r) return { ok: false, error: '找不到這筆紀錄（可能已被刪除）。' };
      if (r.cues === 0) return { ok: false, error: '這筆紀錄沒有影片時間資料（不是在影片頁擷取的），無法在影片上顯示字幕；可以改用匯出文字。' };
      return { ok: true, kind: 'replay', ...r };
    }
    const n = await host.requestNotes(cmd.level, undefined, cmd.id);
    if (!n) return { ok: false, error: '無法產生筆記（找不到紀錄、沒有句子，或 LLM 沒有回應）；細節請看 service worker Console。' };
    return { ok: true, kind: 'notes', markdown: n.markdown, items: n.items.length };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
