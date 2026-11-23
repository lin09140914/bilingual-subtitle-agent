import { OLLAMA_DEFAULT_MODEL, OLLAMA_KEEP_ALIVE, OLLAMA_URL } from '../shared/constants';
import type { LLMProvider, LLMRequest, LLMResponse } from '../shared/llm';
import { isAbortError, LLMError } from './errors';

export interface OllamaOptions {
  baseUrl?: string;
  model?: string;
  keepAlive?: string;
  fetchFn?: typeof fetch;
}

/**
 * 本機 Ollama（`/api/chat`）。實測重點（2026-11-14，ollama 0.40.16、qwen3.5）：
 * - `think: false` 必須帶，否則 thinking 模型會先想很久
 * - `format` 直接收 JSON schema，長度/型別會被約束（管線仍會驗證）
 * - 擴充功能的 Origin 預設被擋（HTTP 403）→ 需要設定 OLLAMA_ORIGINS=chrome-extension://*
 * - 冷啟動載入模型約 12–16 秒 → 提供 warmup()
 */
export class OllamaProvider implements LLMProvider {
  readonly name: string;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly keepAlive: string;
  private readonly fetchFn: typeof fetch;

  constructor(opts: OllamaOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? OLLAMA_URL).replace(/\/+$/, '');
    this.model = opts.model ?? OLLAMA_DEFAULT_MODEL;
    this.keepAlive = opts.keepAlive ?? OLLAMA_KEEP_ALIVE;
    this.fetchFn = opts.fetchFn ?? ((...a) => fetch(...a));
    this.name = `ollama:${this.model}`;
  }

  async generate(req: LLMRequest): Promise<LLMResponse> {
    const json = await this.chat(
      [
        { role: 'system', content: req.system },
        { role: 'user', content: req.user },
      ],
      { format: req.jsonSchema, signal: req.signal },
    );
    return {
      text: json.message?.content ?? '',
      tokensIn: json.prompt_eval_count,
      tokensOut: json.eval_count,
    };
  }

  /** 先把模型載入 VRAM（不產生有意義的輸出），讓第一句翻譯不用等冷啟動。 */
  async warmup(signal?: AbortSignal): Promise<void> {
    await this.chat([{ role: 'user', content: 'ok' }], { numPredict: 1, signal });
  }

  private async chat(
    messages: Array<{ role: 'system' | 'user'; content: string }>,
    o: { format?: object; numPredict?: number; signal?: AbortSignal },
  ): Promise<{ message?: { content?: string }; prompt_eval_count?: number; eval_count?: number }> {
    let res: Response;
    try {
      res = await this.fetchFn(`${this.baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: o.signal,
        body: JSON.stringify({
          model: this.model,
          messages,
          stream: false,
          think: false,
          keep_alive: this.keepAlive,
          ...(o.format ? { format: o.format } : {}),
          options: { temperature: 0, ...(o.numPredict ? { num_predict: o.numPredict } : {}) },
        }),
      });
    } catch (e) {
      if (isAbortError(e)) throw new LLMError('aborted', '請求已取消');
      throw new LLMError(
        'unreachable',
        `無法連線到 Ollama（${this.baseUrl}）。請確認 Ollama 正在執行（開啟 Ollama 應用程式，或執行 ollama serve）。`,
      );
    }

    if (!res.ok) throw await this.toError(res);
    return (await res.json()) as { message?: { content?: string }; prompt_eval_count?: number; eval_count?: number };
  }

  private async toError(res: Response): Promise<LLMError> {
    const body = await res.text().catch(() => '');
    const status = res.status;
    if (status === 403) {
      return new LLMError(
        'forbidden-origin',
        'Ollama 拒絕了擴充功能的連線（403）。請把環境變數 OLLAMA_ORIGINS 設為 chrome-extension://*，然後完全結束並重新啟動 Ollama（說明見 docs/ollama.md）。',
        { status },
      );
    }
    if (status === 404) {
      return new LLMError('model-missing', `Ollama 找不到模型 ${this.model}。請先執行：ollama pull ${this.model}`, { status });
    }
    if (status === 429) return new LLMError('rate-limit', 'Ollama 忙碌中（429），稍後重試。', { status });
    return new LLMError('server', `Ollama 回應錯誤（HTTP ${status}）${body ? `：${body.slice(0, 200)}` : ''}`, { status });
  }
}
