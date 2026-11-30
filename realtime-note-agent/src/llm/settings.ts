// chrome.storage.local → LLM 設定。service worker（翻譯）與筆記中心（產生筆記）共用，避免兩邊預設值走鐘。
import { GEMINI_TRANSLATE_DEFAULT_MODEL, OLLAMA_DEFAULT_MODEL, OLLAMA_URL } from '../shared/constants';
import type { LlmConfig } from './factory';

export const LLM_STORAGE_KEYS = ['llmProvider', 'ollamaUrl', 'ollamaModel', 'geminiApiKey', 'geminiTranslateModel'] as const;

export interface StoredLlmSettings {
  llmProvider?: LlmConfig['provider'] | 'off';
  ollamaUrl?: string;
  ollamaModel?: string;
  geminiApiKey?: string;
  geminiTranslateModel?: string;
}

/** 回傳 null = 使用者把 LLM 關掉（llmProvider: 'off'） */
export function llmConfigFromStorage(s: StoredLlmSettings): LlmConfig | null {
  if (s.llmProvider === 'off') return null;
  return {
    provider: s.llmProvider ?? 'ollama',
    ollamaUrl: s.ollamaUrl ?? OLLAMA_URL,
    ollamaModel: s.ollamaModel ?? OLLAMA_DEFAULT_MODEL,
    geminiApiKey: s.geminiApiKey ?? '',
    geminiModel: s.geminiTranslateModel ?? GEMINI_TRANSLATE_DEFAULT_MODEL,
  };
}
