import type { LLMProvider } from '../shared/llm';
import { GeminiProvider } from './gemini-provider';
import { MockLLMProvider } from './mock-provider';
import { OllamaProvider } from './ollama-provider';

/** 純設定物件：換 LLM provider 只改這裡（對應 options 頁的設定），不改程式碼。 */
export interface LlmConfig {
  provider: 'ollama' | 'gemini' | 'mock';
  ollamaUrl?: string;
  ollamaModel?: string;
  geminiApiKey?: string;
  geminiModel?: string;
}

export function createLlmProvider(cfg: LlmConfig): LLMProvider {
  switch (cfg.provider) {
    case 'ollama':
      return new OllamaProvider({ baseUrl: cfg.ollamaUrl, model: cfg.ollamaModel });
    case 'gemini':
      return new GeminiProvider({ apiKey: cfg.geminiApiKey ?? '', model: cfg.geminiModel });
    case 'mock':
      return new MockLLMProvider();
  }
}
