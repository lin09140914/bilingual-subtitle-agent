// popup 的「歷史紀錄」區塊：列出過去的擷取，可載入字幕、匯出 SRT／逐字稿、產生筆記、刪除。
// 列表與匯出直接讀 IndexedDB（與 service worker 同源）；注入分頁與呼叫 LLM 必須由 service worker 做。
import { scaleForLang } from '../agent/levels';
import type { HistoryCmd, HistoryReply } from '../background/history-handler';
import { formatSrt, formatTranscript, safeFileName } from '../history/export';
import { IndexedDbHistoryStore, type HistoryEntry } from '../history/store';
import type { Lang, Level } from '../shared/types';

export interface HistoryUiDeps {
  getTabId(): number | null;
  setMsg(text: string, kind?: '' | 'error' | 'ok'): void;
}

const pad = (n: number): string => String(n).padStart(2, '0');
const fmtDate = (ms: number): string => {
  const d = new Date(ms);
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
const MODE_LABEL = { realtime: '即時', record: '先錄後處理' } as const;

function download(name: string, text: string, mime: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: `${mime};charset=utf-8` }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

async function askBg(cmd: HistoryCmd): Promise<HistoryReply> {
  try {
    return (await chrome.runtime.sendMessage(cmd)) as HistoryReply;
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export function initHistory(deps: HistoryUiDeps): { refresh(): Promise<void> } {
  const store = new IndexedDbHistoryStore();
  const details = document.getElementById('hist') as HTMLDetailsElement;
  const body = document.getElementById('histBody') as HTMLElement;
  const count = document.getElementById('histCount') as HTMLElement;
  let confirming: string | null = null; // 正在等第二次點擊確認刪除的項目 id（'*' = 全部）
  let confirmTimer: ReturnType<typeof setTimeout> | null = null;

  const arm = (key: string): void => {
    confirming = key;
    if (confirmTimer) clearTimeout(confirmTimer);
    confirmTimer = setTimeout(() => {
      confirming = null;
      void refresh();
    }, 3000);
  };

  function button(label: string, onClick: () => void, cls = ''): HTMLButtonElement {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `mini ${cls}`.trim();
    b.textContent = label;
    b.addEventListener('click', onClick);
    return b;
  }

  async function currentTabUrl(): Promise<string | undefined> {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return tab?.url;
  }

  async function onReplay(e: HistoryEntry): Promise<void> {
    const tabId = deps.getTabId();
    if (tabId === null) return deps.setMsg('找不到目前分頁。', 'error');
    deps.setMsg('載入字幕中…');
    const r = await askBg({ target: 'background', cmd: 'HISTORY_REPLAY', id: e.id, tabId });
    if (!r.ok || r.kind !== 'replay') return deps.setMsg(r.ok ? '回應格式不對。' : r.error, 'error');
    const tabUrl = await currentTabUrl();
    const same = !!tabUrl && !!r.url && tabUrl === r.url;
    deps.setMsg(
      `已載入 ${r.cues} 條字幕。${same ? '' : '注意：目前分頁網址與這筆紀錄不同，請確認是同一支影片，否則時間會對不上。'}把影片拖回開頭重看即可。`,
      same ? 'ok' : '',
    );
  }

  async function onExport(e: HistoryEntry, kind: 'srt' | 'txt'): Promise<void> {
    const rec = await store.get(e.id);
    if (!rec) return deps.setMsg('找不到這筆紀錄。', 'error');
    const name = safeFileName(rec.title, rec.id.slice(0, 8));
    if (kind === 'srt') {
      const srt = formatSrt(rec);
      if (!srt) return deps.setMsg('這筆紀錄沒有影片時間資料，無法匯出 SRT；請改匯出文字。', 'error');
      download(`${name}.srt`, srt, 'application/x-subrip');
    } else {
      download(`${name}.md`, formatTranscript(rec), 'text/markdown');
    }
    deps.setMsg('已匯出（看瀏覽器的下載）。', 'ok');
  }

  async function onNotes(e: HistoryEntry): Promise<void> {
    const rec = await store.get(e.id);
    if (!rec) return deps.setMsg('找不到這筆紀錄。', 'error');
    // 學習的語言：設定非自動就用它，否則取逐字稿中最多的語言；日文用 N3，其他用 B1
    const counts = new Map<Lang, number>();
    for (const s of rec.segments) counts.set(s.lang, (counts.get(s.lang) ?? 0) + 1);
    const lang: Lang = rec.sourceLang !== 'auto' ? rec.sourceLang : ([...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'en');
    const level: Level = scaleForLang(lang) === 'jlpt' ? 'N3' : 'B1';
    deps.setMsg(`產生筆記中（程度 ${level}，通常要數十秒，請不要關掉這個視窗）…`);
    const r = await askBg({ target: 'background', cmd: 'HISTORY_NOTES', id: e.id, level });
    if (!r.ok || r.kind !== 'notes') return deps.setMsg(r.ok ? '回應格式不對。' : r.error, 'error');
    download(`${safeFileName(rec.title, rec.id.slice(0, 8))}-筆記.md`, r.markdown, 'text/markdown');
    deps.setMsg(`筆記完成：${r.items} 項，已匯出。`, 'ok');
  }

  async function onDelete(e: HistoryEntry): Promise<void> {
    if (confirming !== e.id) {
      arm(e.id);
      return void refresh();
    }
    confirming = null;
    await store.delete(e.id);
    await refresh();
  }

  async function onClear(): Promise<void> {
    if (confirming !== '*') {
      arm('*');
      return void refresh();
    }
    confirming = null;
    await store.clear();
    await refresh();
  }

  async function refresh(): Promise<void> {
    let entries: HistoryEntry[];
    try {
      entries = await store.list();
    } catch (e) {
      body.textContent = `讀取歷史紀錄失敗：${e instanceof Error ? e.message : String(e)}`;
      return;
    }
    count.textContent = entries.length > 0 ? `（${entries.length}）` : '';
    if (entries.length === 0) {
      body.textContent = '還沒有紀錄。每次擷取結束都會自動存在這裡。';
      return;
    }
    body.replaceChildren(
      ...entries.map((e) => {
        const row = document.createElement('div');
        row.className = 'hrow';
        const title = document.createElement('div');
        title.className = 'htitle';
        title.textContent = e.title || e.url || '（無標題）';
        title.title = e.url;
        const meta = document.createElement('div');
        meta.className = 'hmeta';
        meta.textContent = `${fmtDate(e.startedAt)} · ${e.sourceLang}→${e.targetLang} · ${MODE_LABEL[e.mode]} · ${e.segmentCount} 句`;
        const actions = document.createElement('div');
        actions.className = 'hactions';
        actions.append(
          button('載入字幕', () => void onReplay(e)),
          button('SRT', () => void onExport(e, 'srt')),
          button('文字', () => void onExport(e, 'txt')),
          button('筆記', () => void onNotes(e)),
          button(confirming === e.id ? '確定刪除？' : '刪除', () => void onDelete(e), 'danger'),
        );
        row.append(title, meta, actions);
        return row;
      }),
      button(confirming === '*' ? '確定全部刪除？' : '全部刪除', () => void onClear(), 'danger wide'),
    );
  }

  details.addEventListener('toggle', () => {
    if (details.open) void refresh();
  });
  void store.list().then((l) => (count.textContent = l.length > 0 ? `（${l.length}）` : ''), () => undefined);
  return { refresh };
}
