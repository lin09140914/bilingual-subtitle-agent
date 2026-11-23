import { GEMINI_API_BASE, GEMINI_TRANSLATE_DEFAULT_MODEL } from '../shared/constants';
import type { LLMProvider, LLMRequest, LLMResponse } from '../shared/llm';
import { isAbortError, LLMError } from './errors';

export interface GeminiOptions {
  /** 由設定提供；絕不寫進日誌或錯誤訊息 */
  apiKey: string | (() => string);
  model?: string;
  baseUrl?: string;
  fetchFn?: typeof fetch;
}

interface GeminiErrorBody {
  error?: { code?: number; message?: string; status?: string; details?: Array<{ retryDelay?: string }> };
}

/** "12s" / "0.5s" → 毫秒 */
function parseRetryDelay(s: string | undefined): number | undefined {
  const m = /^(\d+(?:\.\d+)?)s$/.exec(s ?? '');
  return m ? Math.round(Number(m[1]) * 1000) : undefined;
}

/**
 * Gemini `generateContent`（REST）。**尚未用真實 key 驗證**：
 * 文件擷取只確認了 `POST /v1beta/models/{model}:generateContent`、`responseMimeType` 與回應路徑
 * `candidates[].content.parts[].text`、`usageMetadata.promptTokenCount/candidatesTokenCount`；
 * 驗證 header 用 `x-goog-api-key`（文件的其他端點使用同樣方式），請求本體的完整 schema 與免費層額度都未在文件中確認。
 * 不傳 responseSchema（文件未確認該欄位），改靠提示詞要求格式 + 管線驗證與重試。
 */
export class GeminiProvider implements LLMProvider {
  readonly name: string;
  private readonly model: string;
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly opts: GeminiOptions) {
    this.model = opts.model ?? GEMINI_TRANSLATE_DEFAULT_MODEL;
    this.baseUrl = (opts.baseUrl ?? GEMINI_API_BASE).replace(/\/+$/, '');
    this.fetchFn = opts.fetchFn ?? ((...a) => fetch(...a));
    this.name = `gemini:${this.model}`;
  }

  private key(): string {
    return (typeof this.opts.apiKey === 'function' ? this.opts.apiKey() : this.opts.apiKey).trim();
  }

  private redact(text: string): string {
    const k = this.key();
    return k ? text.split(k).join('***') : text;
  }

  async generate(req: LLMRequest): Promise<LLMResponse> {
    const key = this.key();
    if (!key) throw new LLMError('auth', '尚未設定 Gemini API key，請到設定頁填入。');

    let res: Response;
    try {
      res = await this.fetchFn(`${this.baseUrl}/v1beta/models/${encodeURIComponent(this.model)}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
        signal: req.signal,
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: req.system }] },
          contents: [{ role: 'user', parts: [{ text: req.user }] }],
          generationConfig: { temperature: 0, ...(req.jsonSchema ? { responseMimeType: 'application/json' } : {}) },
        }),
      });
    } catch (e) {
      if (isAbortError(e)) throw new LLMError('aborted', '請求已取消');
      throw new LLMError('unreachable', '無法連線到 Gemini，請檢查網路。');
    }

    if (!res.ok) throw await this.toError(res);

    const json = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
    };
    const text = (json.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? '').join('');
    return { text, tokensIn: json.usageMetadata?.promptTokenCount, tokensOut: json.usageMetadata?.candidatesTokenCount };
  }

  private async toError(res: Response): Promise<LLMError> {
    const status = res.status;
    let body: GeminiErrorBody = {};
    try {
      body = (await res.json()) as GeminiErrorBody;
    } catch {
      /* 不是 JSON */
    }
    const msg = this.redact(body.error?.message ?? '');
    const retryAfterMs =
      parseRetryDelay(body.error?.details?.find((d) => d.retryDelay)?.retryDelay) ??
      (Number(res.headers.get('retry-after')) > 0 ? Number(res.headers.get('retry-after')) * 1000 : undefined);

    if (status === 429) {
      // 每日額度用盡等待很久才會恢復；每分鐘限制稍後就好
      const daily = /per day|daily|quota/i.test(msg) && !/per minute/i.test(msg);
      return daily
        ? new LLMError('quota', 'Gemini 免費額度已用盡，請稍後再試，或改用本機 Ollama。', { status, retryAfterMs })
        : new LLMError('rate-limit', 'Gemini 請求過於頻繁（429），稍後自動重試。', { status, retryAfterMs });
    }
    if (status === 401 || status === 403 || (status === 400 && /api key/i.test(msg))) {
      return new LLMError('auth', 'Gemini 拒絕了請求：請檢查 API key 是否有效、所選模型是否可用。', { status });
    }
    if (status === 404) return new LLMError('model-missing', `Gemini 找不到模型 ${this.model}。`, { status });
    return new LLMError('server', `Gemini 回應錯誤（HTTP ${status}）${msg ? `：${msg.slice(0, 200)}` : ''}`, { status });
  }
}
