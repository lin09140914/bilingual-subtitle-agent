// popup：開始前選模式／影片語言／翻譯語言，按鈕開始或停止目前分頁的擷取。
import type { PopupCmd, PopupReply, PopupState } from '../background/popup-handler';
import { initHistory } from './history';
import {
  MODE_OPTIONS,
  SOURCE_LANG_OPTIONS,
  TARGET_LANG_OPTIONS,
  normalizeUiSettings,
  validateUiSettings,
  type UiSettings,
} from '../shared/ui-settings';

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`popup.html 缺少 #${id}`);
  return el as T;
};

const STORAGE_KEYS = ['mode', 'sourceLang', 'targetLang', 'subtitles'] as const;

let settings: UiSettings = normalizeUiSettings(undefined);
let state: PopupState = { phase: 'idle', tabId: null };
let currentTabId: number | null = null;
let busy = false;

function setMsg(text: string, kind: '' | 'error' | 'ok' = ''): void {
  const el = $('msg');
  el.textContent = text;
  el.className = kind;
}

async function ask(cmd: PopupCmd): Promise<PopupReply> {
  try {
    return (await chrome.runtime.sendMessage(cmd)) as PopupReply;
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

async function load(): Promise<void> {
  try {
    settings = normalizeUiSettings((await chrome.storage.local.get([...STORAGE_KEYS])) as Partial<UiSettings>);
  } catch {
    // 讀不到就用預設值，不影響使用
  }
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  currentTabId = tab?.id ?? null;
  const r = await ask({ target: 'background', cmd: 'POPUP_GET_STATE' });
  if (r.ok) state = r.state;
}

function save(): void {
  chrome.storage.local.set({ ...settings }).catch(() => undefined);
}

const capturingHere = (): boolean =>
  state.tabId === currentTabId && (state.phase === 'starting' || state.phase === 'capturing');

/** 已按停止、正在辨識／翻譯（先錄後處理模式會持續數十秒到數分鐘） */
const processingHere = (): boolean => state.tabId === currentTabId && state.phase === 'stopping';

function render(): void {
  // 模式
  const modes = $('modes');
  modes.querySelectorAll('.mode').forEach((n) => n.remove());
  for (const o of MODE_OPTIONS) {
    const row = document.createElement('label');
    row.className = 'mode' + (o.available ? '' : ' disabled');
    const input = document.createElement('input');
    input.type = 'radio';
    input.name = 'mode';
    input.value = o.value;
    input.checked = settings.mode === o.value;
    input.disabled = !o.available || capturingHere();
    input.addEventListener('change', () => {
      settings = { ...settings, mode: o.value };
      save();
      render();
    });
    const text = document.createElement('span');
    text.textContent = o.label;
    const hint = document.createElement('small');
    hint.textContent = o.hint;
    text.append(hint);
    row.append(input, text);
    modes.append(row);
  }

  fillSelect($('source') as HTMLSelectElement, SOURCE_LANG_OPTIONS, settings.sourceLang, (v) => {
    settings = { ...settings, sourceLang: v as UiSettings['sourceLang'] };
  });
  fillSelect($('target') as HTMLSelectElement, TARGET_LANG_OPTIONS, settings.targetLang, (v) => {
    settings = { ...settings, targetLang: v as UiSettings['targetLang'] };
  });

  const subs = $('subs') as HTMLInputElement;
  subs.checked = settings.subtitles;
  subs.onchange = () => {
    settings = { ...settings, subtitles: subs.checked };
    save();
  };

  const problem = validateUiSettings(settings);
  const warn = $('warn');
  warn.hidden = !problem || capturingHere();
  warn.textContent = problem ?? '';

  const go = $('go') as HTMLButtonElement;
  const processing = processingHere();
  const running = capturingHere() || processing;
  go.textContent = busy || processing ? '處理中…' : running ? '停止' : '開始';
  go.className = running && !processing ? 'stop' : '';
  go.disabled = busy || processing || currentTabId === null || (!running && problem !== null);
  ($('source') as HTMLSelectElement).disabled = running;
  ($('target') as HTMLSelectElement).disabled = running;
  subs.disabled = running;

  if (processing) {
    setMsg(state.detail ?? '辨識與翻譯中…（結果顯示在 service worker Console）');
  } else if (!busy) {
    if (state.phase === 'error' && state.tabId === currentTabId) setMsg('上次啟動失敗，請看 service worker Console 的錯誤；調整後可再按「開始」。', 'error');
    else if (running) {
      setMsg(
        state.mode === 'record'
          ? '錄音中。按「停止」後才會辨識與翻譯（結果顯示在 service worker Console）。'
          : '擷取中。字幕結果目前顯示在 service worker Console。',
        'ok',
      );
    } else if (currentTabId === null) setMsg('找不到目前分頁。', 'error');
  }
}

function fillSelect(
  el: HTMLSelectElement,
  options: ReadonlyArray<{ value: string; label: string }>,
  value: string,
  onChange: (v: string) => void,
): void {
  el.replaceChildren(
    ...options.map((o) => {
      const opt = document.createElement('option');
      opt.value = o.value;
      opt.textContent = o.label;
      opt.selected = o.value === value;
      return opt;
    }),
  );
  el.onchange = () => {
    onChange(el.value);
    save();
    render();
  };
}

async function onGo(): Promise<void> {
  if (busy || currentTabId === null) return;
  busy = true;
  setMsg('');
  render();
  try {
    if (capturingHere()) {
      const r = await ask({ target: 'background', cmd: 'POPUP_STOP' });
      if (r.ok) state = r.state;
      else setMsg(`停止失敗：${r.error}`, 'error');
      return;
    }
    const problem = validateUiSettings(settings);
    if (problem) {
      setMsg(problem, 'error');
      return;
    }
    save();
    // 在按鈕點擊的當下取 streamId（需要使用者操作）；失敗就交給 service worker 再試一次
    let streamId: string | undefined;
    try {
      streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: currentTabId });
    } catch (e) {
      console.warn('[note-agent] popup 取得 streamId 失敗，改由 service worker 取得：', e);
    }
    setMsg('啟動中…');
    const r = await ask({ target: 'background', cmd: 'POPUP_START', tabId: currentTabId, streamId });
    if (r.ok) {
      state = r.state;
      setMsg(state.phase === 'error' ? '啟動失敗，請看 service worker Console。' : '已開始。', state.phase === 'error' ? 'error' : 'ok');
    } else {
      setMsg(`啟動失敗：${r.error}`, 'error');
    }
  } finally {
    busy = false;
    render();
  }
}

$('go').addEventListener('click', () => void onGo());
$('notesPage').addEventListener('click', () => void chrome.tabs.create({ url: chrome.runtime.getURL('notes.html') }));

// 辨識／翻譯進行中（或啟動中）時定期更新進度；其他時候不輪詢
async function poll(): Promise<void> {
  if (!busy && state.phase !== 'starting' && state.phase !== 'stopping') return;
  const r = await ask({ target: 'background', cmd: 'POPUP_GET_STATE' });
  if (r.ok) {
    state = r.state;
    render();
  }
}
setInterval(() => void poll(), 2000);
initHistory({ getTabId: () => currentTabId, setMsg });
void load().then(render);
