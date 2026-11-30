// 筆記用哪個本機模型：筆記是事後產生的，品質比速度重要；即時翻譯仍用較小的模型。
import { OLLAMA_NOTES_MODEL } from '../shared/constants';

export const NOTES_MODEL_STORAGE_KEY = 'ollamaNotesModel';

/** 讀 Ollama 已安裝的模型名稱；連不上回傳空陣列（之後產生筆記時會有明確的錯誤）。 */
export async function listOllamaModels(baseUrl: string, fetchFn: typeof fetch = (...a) => fetch(...a)): Promise<string[]> {
  try {
    const res = await fetchFn(`${baseUrl.replace(/\/+$/, '')}/api/tags`);
    if (!res.ok) return [];
    const json = (await res.json()) as { models?: Array<{ name?: string }> };
    return (json.models ?? []).map((m) => m.name ?? '').filter(Boolean);
  } catch {
    return [];
  }
}

/** 順序：使用者上次選的（還在的話）→ 建議的筆記模型（有裝的話）→ 翻譯用的模型。 */
export function pickNotesModel(installed: readonly string[], stored: string | undefined, fallback: string): string {
  if (stored && (installed.length === 0 || installed.includes(stored))) return stored;
  return installed.includes(OLLAMA_NOTES_MODEL) ? OLLAMA_NOTES_MODEL : fallback;
}
