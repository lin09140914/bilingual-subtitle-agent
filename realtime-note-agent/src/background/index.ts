// service worker 入口：把 chrome API 接到 Orchestrator。
import { IndexedDbKnownWords } from '../agent/known-words';
import { runNotesAgent } from '../agent/pipeline';
import { getTabStreamId } from '../audio/tab-capture-bg';
import type { OffscreenReply } from '../offscreen/internal-messages';
import { createLlmProvider, type LlmConfig } from '../llm/factory';
import {
  GEMINI_LIVE_DEFAULT_MODEL,
  GEMINI_TRANSLATE_DEFAULT_MODEL,
  LOCAL_WHISPER_URL,
  OFFLINE_WHISPER_URL,
  OLLAMA_DEFAULT_MODEL,
  OLLAMA_URL,
} from '../shared/constants';
import { TranslationPipeline } from '../translate/pipeline';
import type { Lang, SourceLang } from '../shared/types';
import type { STTProvider } from '../shared/stt';
import { normalizeUiSettings } from '../shared/ui-settings';
import { Orchestrator, type OrchestratorDeps } from './orchestrator';
import { handleHistoryCmd, isHistoryCmd } from './history-handler';
import { IndexedDbHistoryStore } from '../history/store';
import { handlePopupCmd, isPopupCmd } from './popup-handler';

const OFFSCREEN_URL = 'offscreen.html';
const BADGE_COLORS = { ok: '#188038', busy: '#b06000', error: '#c5221f', off: '#5f6368' } as const;

async function hasOffscreen(): Promise<boolean> {
  const contexts = await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT] });
  return contexts.length > 0;
}

/** 已掌握單字（IndexedDB）：service worker 與日後的 side panel 同源，直接共用同一個資料庫 */
const knownWords = new IndexedDbKnownWords();
/** 歷史紀錄（每次擷取結束自動存檔）：popup 同源，直接共用同一個資料庫 */
const historyStore = new IndexedDbHistoryStore();

/** popup 在按鈕點擊當下取得的 streamId（只用一次；沒有或分頁不符就由 service worker 自己取） */
let prefetchedStream: { tabId: number; streamId: string } | null = null;
const prefetched = {
  set(tabId: number, streamId: string) {
    prefetchedStream = { tabId, streamId };
  },
  clear() {
    prefetchedStream = null;
  },
};

const deps: OrchestratorDeps = {
  history: historyStore,

  async getStreamId(tabId) {
    const p = prefetchedStream;
    prefetchedStream = null;
    if (p && p.tabId === tabId) return p.streamId;
    return getTabStreamId(tabId);
  },

  async ensureOffscreen() {
    if (await hasOffscreen()) return;
    await chrome.offscreen.createDocument({
      url: OFFSCREEN_URL,
      reasons: [chrome.offscreen.Reason.USER_MEDIA],
      justification: '擷取分頁音訊並在本機轉成文字；原始音訊不離開此文件。',
    });
  },

  async closeOffscreen() {
    if (await hasOffscreen()) await chrome.offscreen.closeDocument();
  },

  sendToOffscreen: (cmd) => chrome.runtime.sendMessage(cmd) as Promise<OffscreenReply>,

  async startVideoClock(tabId, sessionId) {
    // 先把 sessionId 放到各 frame 的全域，再注入回報器（兩次呼叫共用同一個 isolated world）
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: (id: string) => {
        (globalThis as unknown as { __noteAgentSessionId?: string }).__noteAgentSessionId = id;
      },
      args: [sessionId],
    });
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ['video-clock-reporter.js'],
    });
  },

  async injectOverlay(tabId, cfg) {
    // 先把設定放到各 frame 的全域，再注入覆蓋層（同一個 isolated world）
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: (c: { sessionId: string; targetLang: string; live: boolean }) => {
        (globalThis as unknown as { __noteAgentOverlayConfig?: unknown }).__noteAgentOverlayConfig = c;
      },
      args: [cfg],
    });
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ['subtitle-overlay.js'],
    });
  },

  sendOverlay(tabId, cmd) {
    chrome.tabs.sendMessage(tabId, cmd).catch(() => undefined);
  },

  async stopVideoClock(tabId) {
    // 沒有注入過（非影片頁）時沒有接收端，會丟「Receiving end does not exist」，忽略即可
    await chrome.tabs.sendMessage(tabId, { target: 'video-clock', cmd: 'STOP' }).catch(() => undefined);
  },

  async getTab(tabId) {
    const t = await chrome.tabs.get(tabId);
    return { url: t.url, title: t.title };
  },

  async getSettings() {
    const defaults = {
      sourceLang: 'auto' as SourceLang,
      targetLang: 'zh' as Lang,
      stt: 'local-whisper' as STTProvider['name'],
      mode: 'realtime' as const,
      subtitles: true,
      sttSettings: {
        localWhisperUrl: LOCAL_WHISPER_URL,
        offlineWhisperUrl: OFFLINE_WHISPER_URL,
        geminiApiKey: '',
        geminiModel: GEMINI_LIVE_DEFAULT_MODEL,
      },
      llm: {
        provider: 'ollama',
        ollamaUrl: OLLAMA_URL,
        ollamaModel: OLLAMA_DEFAULT_MODEL,
        geminiApiKey: '',
        geminiModel: GEMINI_TRANSLATE_DEFAULT_MODEL,
      } as LlmConfig | null,
    };
    // 設定讀不到不應該讓擷取失敗：退回預設值並留下明確的警告
    try {
      if (!chrome.storage?.local) {
        console.warn('[note-agent] chrome.storage 不可用，改用預設設定。請確認 manifest 有 storage 權限，並在 chrome://extensions 按「重新載入」。');
        return defaults;
      }
      const s = (await chrome.storage.local.get([
        'mode',
        'subtitles',
        'sourceLang',
        'targetLang',
        'sttProvider',
        'localWhisperUrl',
        'offlineWhisperUrl',
        'geminiApiKey',
        'geminiModel',
        'llmProvider',
        'ollamaUrl',
        'ollamaModel',
        'geminiTranslateModel',
      ])) as {
        mode?: string;
        subtitles?: unknown;
        offlineWhisperUrl?: string;
        sourceLang?: SourceLang;
        targetLang?: Lang;
        sttProvider?: STTProvider['name'];
        localWhisperUrl?: string;
        geminiApiKey?: string;
        geminiModel?: string;
        llmProvider?: LlmConfig['provider'] | 'off';
        ollamaUrl?: string;
        ollamaModel?: string;
        geminiTranslateModel?: string;
      };
      return {
        sourceLang: s.sourceLang ?? defaults.sourceLang,
        targetLang: s.targetLang ?? defaults.targetLang,
        mode: normalizeUiSettings({ mode: s.mode }).mode,
        subtitles: normalizeUiSettings({ subtitles: s.subtitles }).subtitles,
        stt: s.sttProvider ?? defaults.stt,
        sttSettings: {
          localWhisperUrl: s.localWhisperUrl ?? defaults.sttSettings.localWhisperUrl,
          offlineWhisperUrl: s.offlineWhisperUrl ?? OFFLINE_WHISPER_URL,
          geminiApiKey: s.geminiApiKey ?? '',
          geminiModel: s.geminiModel ?? defaults.sttSettings.geminiModel,
        },
        llm:
          s.llmProvider === 'off'
            ? null
            : ({
                provider: s.llmProvider ?? 'ollama',
                ollamaUrl: s.ollamaUrl ?? OLLAMA_URL,
                ollamaModel: s.ollamaModel ?? OLLAMA_DEFAULT_MODEL,
                geminiApiKey: s.geminiApiKey ?? '',
                geminiModel: s.geminiTranslateModel ?? GEMINI_TRANSLATE_DEFAULT_MODEL,
              } as LlmConfig),
      };
    } catch (e) {
      console.warn('[note-agent] 讀取設定失敗，改用預設設定：', e instanceof Error ? e.message : e);
      return defaults;
    }
  },

  createTranslator(session, settings, cb) {
    const llm = settings.llm;
    if (!llm) return null; // 設定為「不翻譯」
    const provider = createLlmProvider(llm);
    return new TranslationPipeline({
      provider,
      sessionId: session.id,
      targetLang: session.targetLang,
      // 雲端免費額度有每分鐘上限，拉開呼叫間隔；本機 Ollama 不需要
      minIntervalMs: llm.provider === 'gemini' ? 1500 : 0,
      // 先錄後處理：辨識結果一次湧進來，不能因為排隊超過上限而丟掉最舊的句子
      maxBacklog: settings.mode === 'record' ? Number.MAX_SAFE_INTEGER : undefined,
      onUpdate: cb.onUpdate,
      onError: cb.onError,
    });
  },

  broadcast(tabId, msg) {
    // 給該分頁的 content script（覆蓋層）與 popup / side panel；沒有接收端時會 reject，忽略即可
    chrome.tabs.sendMessage(tabId, msg).catch(() => undefined);
    chrome.runtime.sendMessage(msg).catch(() => undefined);
  },

  async runNotes(input, ctx) {
    const llm = (await deps.getSettings()).llm;
    if (!llm) throw new Error('LLM 設定為「關閉」（llmProvider: off），無法產生筆記。');
    return runNotesAgent(input, {
      llm: createLlmProvider(llm),
      known: knownWords,
      videoTimeAt: ctx.videoTimeAt,
      onProgress: ctx.onProgress,
    });
  },

  setBadge(tabId, text, kind) {
    // 分頁可能已被關閉（例如擷取中關分頁觸發的停止）：徽章設定失敗是預期情況，忽略即可
    chrome.action.setBadgeText({ tabId, text }).catch(() => undefined);
    chrome.action.setBadgeBackgroundColor({ tabId, color: BADGE_COLORS[kind] }).catch(() => undefined);
  },

  newId: () => crypto.randomUUID(),
  now: () => Date.now(),
  log: (...args) => console.log('[note-agent]', ...args),
};

const orchestrator = new Orchestrator(deps);

// 開發用（service worker Console）：
//   __noteAgent.videoTimeAt(10000)            擷取第 10 秒對應影片第幾秒
//   await __noteAgent.requestNotes('B1')       對最近一次擷取產生筆記（英文 B1）；再 copy(__noteAgent.lastNotes.markdown)
//   await __knownWords.markKnown('en','word')  標記已掌握；__knownWords.list() 查看
const dev = globalThis as unknown as { __noteAgent: Orchestrator; __knownWords: IndexedDbKnownWords };
dev.__noteAgent = orchestrator;
dev.__knownWords = knownWords;

// 點圖示會開 popup（manifest 的 default_popup），開始／停止由 popup 的按鈕發起；
// tabCapture.getMediaStreamId 需要使用者操作，所以 popup 在按鈕點擊當下先取 streamId 再傳來。

chrome.tabs.onRemoved.addListener((tabId) => {
  void orchestrator.onTabRemoved(tabId);
});

chrome.runtime.onMessage.addListener((message: unknown, _sender, sendResponse) => {
  if (isHistoryCmd(message)) {
    void handleHistoryCmd(message, orchestrator).then(sendResponse);
    return true;
  }
  if (isPopupCmd(message)) {
    void handlePopupCmd(message, orchestrator, prefetched).then(sendResponse);
    return true; // 非同步回覆
  }
  orchestrator.handleMessage(message);
  return false;
});
