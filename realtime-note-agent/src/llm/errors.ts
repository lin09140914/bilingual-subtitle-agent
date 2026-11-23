export type LLMErrorKind =
  | 'rate-limit' // 429（每分鐘限制）：稍後重試
  | 'quota' // 額度用盡（例如每日額度）：短時間內重試無用
  | 'auth' // key 無效 / 未設定
  | 'unreachable' // 連不上（Ollama 沒開）
  | 'forbidden-origin' // Ollama 拒絕擴充功能的 Origin（OLLAMA_ORIGINS）
  | 'model-missing' // 模型不存在
  | 'server' // 5xx
  | 'aborted';

export class LLMError extends Error {
  constructor(
    readonly kind: LLMErrorKind,
    message: string,
    readonly opts: { retryAfterMs?: number; status?: number } = {},
  ) {
    super(message);
    this.name = 'LLMError';
  }

  get retryAfterMs(): number | undefined {
    return this.opts.retryAfterMs;
  }

  /** 暫時性錯誤：值得用退避重試同一批 */
  get transient(): boolean {
    return this.kind === 'rate-limit' || this.kind === 'server';
  }

  /** 回報給使用者時的 retryable：使用者什麼都不改、等一下可能就會好 */
  get userRetryable(): boolean {
    return this.kind === 'rate-limit' || this.kind === 'quota' || this.kind === 'unreachable' || this.kind === 'server';
  }
}

/** 回傳內容不是預期的 JSON 陣列 / 長度不符時丟出，由管線決定要不要重試 */
export class TranslationFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TranslationFormatError';
  }
}

export function isAbortError(e: unknown): boolean {
  return e instanceof Error && (e.name === 'AbortError' || e.name === 'TimeoutError');
}
