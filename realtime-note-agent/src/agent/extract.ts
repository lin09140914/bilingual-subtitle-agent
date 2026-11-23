// Tool：extract_candidates —— 對一個區塊呼叫 LLM，驗證結構（失敗重試 ≤ 2 次，再失敗降級），再做內容落地檢查。
import { isAbortError, LLMError } from '../llm/errors';
import type { LLMProvider } from '../shared/llm';
import type { Lang, Level, NoteItem } from '../shared/types';
import { buildExtractSchema, buildExtractSystem, buildExtractUser } from './prompt';
import type { CleanSegment } from './sanitize';
import { ExtractionFormatError, groundItems, parseExtraction, type DroppedItem } from './validate';

export interface ExtractContext {
  llm: LLMProvider;
  level: Level;
  sourceLang: Lang;
  /** 結構驗證失敗時的重試次數（規格：≤ 2） */
  maxRetries?: number;
  /** 暫時性 LLM 錯誤（429/5xx）的重試次數 */
  transientRetries?: number;
  maxItems?: number;
  sleep?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
}

export type ExtractOutcome =
  | { ok: true; items: NoteItem[]; dropped: DroppedItem[]; attempts: number }
  /** 降級：這個區塊放棄（跳過並記錄），整個流程繼續 */
  | { ok: false; reason: string; attempts: number };

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * 設定錯誤（沒開 Ollama、403、key 錯誤、額度用盡）會直接丟出 LLMError：
 * 每個區塊都會同樣失敗，繼續跑沒有意義，由上層中止並回報。
 */
export async function extractCandidates(chunk: readonly CleanSegment[], ctx: ExtractContext): Promise<ExtractOutcome> {
  const maxRetries = ctx.maxRetries ?? 2;
  const transientRetries = ctx.transientRetries ?? 2;
  const sleep = ctx.sleep ?? defaultSleep;
  let lastError = '';
  let transientUsed = 0;
  let attempts = 0;

  for (let format = 0; format <= maxRetries; ) {
    attempts++;
    try {
      const resp = await ctx.llm.generate({
        system: buildExtractSystem({ level: ctx.level, sourceLang: ctx.sourceLang, maxItems: ctx.maxItems ?? 12, lastError: lastError || undefined }),
        user: buildExtractUser(chunk, ctx.level),
        jsonSchema: buildExtractSchema(ctx.sourceLang),
        signal: ctx.signal,
      });
      const raw = parseExtraction(resp.text);
      const { items, dropped } = groundItems(raw, chunk, ctx.sourceLang);
      return { ok: true, items, dropped, attempts };
    } catch (e) {
      if (e instanceof ExtractionFormatError) {
        lastError = e.message;
        format++;
        continue;
      }
      if (isAbortError(e)) throw new LLMError('aborted', '已取消');
      if (e instanceof LLMError && e.transient && transientUsed < transientRetries) {
        transientUsed++;
        await sleep(e.retryAfterMs ?? 1000 * 2 ** (transientUsed - 1));
        continue; // 暫時性錯誤不算格式重試
      }
      throw e;
    }
  }
  return { ok: false, reason: `回傳格式連續 ${maxRetries + 1} 次不符：${lastError}`, attempts };
}
