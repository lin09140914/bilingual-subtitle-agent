// 筆記中心頁面：設定程度、選筆記資料夾、從歷史紀錄產生筆記。
// 在一般分頁裡跑（不是 popup / service worker）：資料夾選擇器需要頁面，產生筆記要數十秒也不會被中斷。
import { loadLevels, saveLevel, LEVEL_LABELS_ZH } from '../agent/level-settings';
import { levelsOf, scaleForLang } from '../agent/levels';
import { IndexedDbKnownWords } from '../agent/known-words';
import { safeFileName } from '../history/export';
import { IndexedDbHistoryStore } from '../history/store';
import { createLlmProvider } from '../llm/factory';
import { LLM_STORAGE_KEYS, llmConfigFromStorage, type StoredLlmSettings } from '../llm/settings';
import type { Lang, Level } from '../shared/types';
import { DirectoryVault, ensurePermission, type DirectoryHandleLike } from '../vault/fs';
import { clearVaultHandle, loadVaultHandle, saveVaultHandle } from '../vault/handle-store';
import { IndexedDbLexicon } from '../vault/lexicon';
import { rebuildWordList, syncStatuses } from '../vault/save';
import { OLLAMA_DEFAULT_MODEL, OLLAMA_URL } from '../shared/constants';
import { generateNotesForRecord } from './generate';
import { listOllamaModels, NOTES_MODEL_STORAGE_KEY, pickNotesModel } from './model';

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`notes.html 缺少 #${id}`);
  return el as T;
};

const history = new IndexedDbHistoryStore();
const known = new IndexedDbKnownWords();
const lexicon = new IndexedDbLexicon();
let folder: DirectoryHandleLike | null = null;
let busy = false;

function status(id: 'folderStatus' | 'genStatus', text: string, kind: '' | 'ok' | 'error' = ''): void {
  const el = $(id);
  el.textContent = text;
  el.className = `status ${kind}`;
}
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

function setBusy(v: boolean): void {
  busy = v;
  for (const id of ['go', 'pick', 'forget', 'sync']) $<HTMLButtonElement>(id).disabled = v;
}

async function initLevels(): Promise<void> {
  const levels = await loadLevels(chrome.storage.local);
  for (const lang of ['en', 'ja', 'zh'] as const satisfies readonly Lang[]) {
    const select = $<HTMLSelectElement>(`level-${lang}`);
    select.replaceChildren(
      ...levelsOf(scaleForLang(lang)).map((l) => new Option(LEVEL_LABELS_ZH[l], l, false, l === levels[lang])),
    );
    select.addEventListener('change', () => void saveLevel(chrome.storage.local, lang, select.value as Level));
  }
}

function renderFolder(): void {
  $('folderName').textContent = folder ? folder.name : '尚未選擇（只下載）';
  $('forget').hidden = !folder;
  $('sync').hidden = !folder;
}

async function pickFolder(): Promise<void> {
  const picker = (window as unknown as { showDirectoryPicker?: (o: object) => Promise<DirectoryHandleLike> }).showDirectoryPicker;
  if (!picker) return status('folderStatus', '這個瀏覽器不支援選擇資料夾，請使用新版 Chrome。', 'error');
  if (busy) return;
  // 選擇與儲存完成前鎖住按鈕：否則緊接著按「產生筆記」會用到舊的（或沒有的）資料夾
  setBusy(true);
  try {
    const handle = await picker.call(window, { id: 'note-agent-vault', mode: 'readwrite' });
    await saveVaultHandle(handle);
    folder = handle;
    renderFolder();
    status('folderStatus', '已設定。之後的筆記會寫進這個資料夾。', 'ok');
  } catch (e) {
    if (e instanceof Error && e.name === 'AbortError') return; // 使用者按取消
    status('folderStatus', `無法使用這個資料夾：${errorText(e)}`, 'error');
  } finally {
    setBusy(false);
  }
}

async function onSync(): Promise<void> {
  if (!folder || busy) return;
  // 授權提示必須在點擊的當下要求
  if (!(await ensurePermission(folder, true))) return status('folderStatus', '沒有取得資料夾的寫入權限。', 'error');
  setBusy(true);
  try {
    const deps = { fs: new DirectoryVault(folder), lexicon, known };
    const marked = await syncStatuses(deps);
    const total = await rebuildWordList(deps);
    status('folderStatus', `單字表已更新：共 ${total} 個詞，本次新標記已掌握 ${marked} 個。`, 'ok');
  } catch (e) {
    status('folderStatus', `同步失敗：${errorText(e)}`, 'error');
  } finally {
    setBusy(false);
  }
}

async function initRecords(): Promise<void> {
  const select = $<HTMLSelectElement>('record');
  const entries = await history.list();
  const wanted = new URLSearchParams(location.search).get('id');
  select.replaceChildren(
    ...entries.map(
      (e) =>
        new Option(
          `${new Date(e.startedAt).toLocaleString('zh-TW', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })} · ${e.title || e.url || '（無標題）'}（${e.segmentCount} 句）`,
          e.id,
          false,
          e.id === wanted,
        ),
    ),
  );
  if (entries.length === 0) {
    $<HTMLButtonElement>('go').disabled = true;
    status('genStatus', '還沒有任何擷取紀錄。先在影片分頁擷取一次。');
  }
}

function download(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

async function onGenerate(): Promise<void> {
  if (busy) return;
  const id = $<HTMLSelectElement>('record').value;
  if (!id) return;
  const target = folder; // 固定用按下當下的資料夾
  // 先鎖住按鈕，避免等授權提示時被重複點擊或換資料夾
  setBusy(true);
  try {
    // 授權提示必須在點擊的當下要求，所以放在任何耗時操作之前
    if (target && !(await ensurePermission(target, true))) {
      throw new Error('沒有取得資料夾的寫入權限。請再按一次並允許，或改為只下載。');
    }
    const record = await history.get(id);
    if (!record) throw new Error('找不到這筆紀錄（可能已被刪除）。');
    const stored = (await chrome.storage.local.get([...LLM_STORAGE_KEYS])) as StoredLlmSettings;
    const llm = llmConfigFromStorage(stored);
    if (!llm) throw new Error('LLM 設定為「關閉」（llmProvider: off），無法產生筆記。');
    const chosen = $<HTMLSelectElement>('model').value;
    const out = await generateNotesForRecord(record, {
      llm: createLlmProvider(llm.provider === 'ollama' && chosen ? { ...llm, ollamaModel: chosen } : llm),
      known,
      lexicon,
      levels: await loadLevels(chrome.storage.local),
      fs: target ? new DirectoryVault(target) : null,
      onStage: (t) => status('genStatus', t),
    });
    const r = out.result.report;
    const lines = [`完成（${out.level}）：收錄 ${out.result.items.length} 個詞。`];
    if (out.saved) {
      lines.push(`新詞 ${out.saved.newWords}、以前學過 ${out.saved.reviewedWords}（只放連結）；單字表共 ${out.saved.totalWords} 個。`);
      lines.push(`筆記：${out.saved.sessionNote}`);
      if (out.saved.renamed > 0) lines.push(`有 ${out.saved.renamed} 個詞的名稱不能當檔名，改用代號命名。`);
    } else {
      download(`${safeFileName(record.title, record.id.slice(0, 8))}-筆記.md`, out.result.markdown);
      lines.push(
        out.saveError
          ? `寫入資料夾失敗：${out.saveError}\n分析結果已改為下載成單一檔案；資料夾裡可能只有部分檔案。再按一次「產生筆記」會沿用已寫好的詞。`
          : '尚未選擇資料夾，已下載成單一檔案。',
      );
    }
    if (r.degraded) lines.push(`注意：有 ${r.failedChunks.length} 段分析失敗被跳過，內容不完整。`);
    if (r.enrichment && r.enrichment.failed > 0) {
      lines.push(`有 ${r.enrichment.failed} 個詞沒有取得用法／例句${r.enrichment.error ? `（${r.enrichment.error}）` : ''}。`);
    }
    status('genStatus', lines.join('\n'), out.saveError ? 'error' : r.degraded ? '' : 'ok');
  } catch (e) {
    status('genStatus', errorText(e), 'error');
  } finally {
    setBusy(false);
  }
}

async function initModels(): Promise<void> {
  const stored = (await chrome.storage.local.get([...LLM_STORAGE_KEYS, NOTES_MODEL_STORAGE_KEY])) as StoredLlmSettings & {
    ollamaNotesModel?: string;
  };
  const llm = llmConfigFromStorage(stored);
  if (llm?.provider !== 'ollama') return; // 用 Gemini 或關閉時不顯示
  const translateModel = llm.ollamaModel ?? OLLAMA_DEFAULT_MODEL;
  const installed = await listOllamaModels(llm.ollamaUrl ?? OLLAMA_URL);
  const chosen = pickNotesModel(installed, stored.ollamaNotesModel, translateModel);
  const names = installed.includes(chosen) ? installed : [chosen, ...installed];
  const select = $<HTMLSelectElement>('model');
  select.replaceChildren(...names.map((n) => new Option(n, n, false, n === chosen)));
  select.addEventListener('change', () => void chrome.storage.local.set({ [NOTES_MODEL_STORAGE_KEY]: select.value }));
  $('modelRow').hidden = false;
}

async function init(): Promise<void> {
  $('pick').addEventListener('click', () => void pickFolder());
  $('forget').addEventListener('click', () => {
    void clearVaultHandle().then(() => {
      folder = null;
      renderFolder();
      status('folderStatus', '之後只下載成單一檔案（資料夾裡既有的檔案不會被刪除）。');
    });
  });
  $('sync').addEventListener('click', () => void onSync());
  $('go').addEventListener('click', () => void onGenerate());
  await initLevels();
  folder = await loadVaultHandle().catch(() => null);
  renderFolder();
  await initRecords();
  await initModels();
}

void init().catch((e: unknown) => status('genStatus', `頁面初始化失敗：${errorText(e)}`, 'error'));
