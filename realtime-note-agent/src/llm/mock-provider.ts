import type { LLMProvider, LLMRequest, LLMResponse } from '../shared/llm';

export interface MockLLMOptions {
  /** 每次呼叫的人工延遲（毫秒） */
  latencyMs?: number;
  /** 自訂回應；預設把 user JSON 內的每一行加上 `[zh]` 前綴 */
  handler?: (req: LLMRequest, callIndex: number) => string;
  /** 依序消耗的失敗腳本：有值就丟出該錯誤，null 表示這次成功 */
  failures?: Array<Error | null>;
}

/** 測試用 LLM：可注入延遲與失敗，並記錄所有呼叫。 */
export class MockLLMProvider implements LLMProvider {
  readonly name = 'mock';
  readonly calls: LLMRequest[] = [];
  failures: Array<Error | null>;

  constructor(private readonly opts: MockLLMOptions = {}) {
    this.failures = [...(opts.failures ?? [])];
  }

  async generate(req: LLMRequest): Promise<LLMResponse> {
    const index = this.calls.length;
    this.calls.push(req);
    if (this.opts.latencyMs) {
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, this.opts.latencyMs);
        req.signal?.addEventListener('abort', () => {
          clearTimeout(t);
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        });
      });
    }
    const failure = this.failures.shift();
    if (failure) throw failure;
    return { text: this.opts.handler ? this.opts.handler(req, index) : defaultTranslate(req), tokensIn: 10, tokensOut: 10 };
  }
}

function defaultTranslate(req: LLMRequest): string {
  const { lines } = JSON.parse(req.user) as { lines: string[] };
  return JSON.stringify(lines.map((l) => `[zh]${l}`));
}
