import { describe, expect, it } from 'vitest';
import { LLMError } from '../../src/llm/errors';
import { GeminiProvider } from '../../src/llm/gemini-provider';
import { OllamaProvider } from '../../src/llm/ollama-provider';

interface Call {
  url: string;
  init: RequestInit;
  body: Record<string, unknown>;
}

function fakeFetch(respond: (call: Call) => Response | Error) {
  const calls: Call[] = [];
  const fn = (async (url: string | URL | Request, init?: RequestInit) => {
    const call: Call = { url: String(url), init: init ?? {}, body: JSON.parse(String(init?.body ?? '{}')) };
    calls.push(call);
    const r = respond(call);
    if (r instanceof Error) throw r;
    return r;
  }) as typeof fetch;
  return { fn, calls };
}

const json = (obj: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', ...headers } });

describe('OllamaProvider', () => {
  const schema = { type: 'array', items: { type: 'string' } };

  it('請求：關閉 thinking、非串流、帶 JSON schema、temperature 0、keep_alive；回傳文字與 token 數', async () => {
    const { fn, calls } = fakeFetch(() =>
      json({ message: { content: '["你好"]' }, prompt_eval_count: 42, eval_count: 7 }),
    );
    const p = new OllamaProvider({ model: 'qwen3.5:4b', fetchFn: fn });
    const r = await p.generate({ system: 'sys', user: 'usr', jsonSchema: schema });

    expect(r).toEqual({ text: '["你好"]', tokensIn: 42, tokensOut: 7 });
    expect(calls[0]?.url).toBe('http://localhost:11434/api/chat');
    expect(calls[0]?.body).toMatchObject({
      model: 'qwen3.5:4b',
      stream: false,
      think: false,
      format: schema,
      keep_alive: '30m',
      options: { temperature: 0 },
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'usr' },
      ],
    });
  });

  it('沒有 jsonSchema 時不帶 format', async () => {
    const { fn, calls } = fakeFetch(() => json({ message: { content: 'x' } }));
    await new OllamaProvider({ fetchFn: fn }).generate({ system: 's', user: 'u' });
    expect(calls[0]?.body).not.toHaveProperty('format');
  });

  it('網址結尾的斜線會被正規化', async () => {
    const { fn, calls } = fakeFetch(() => json({ message: { content: 'x' } }));
    await new OllamaProvider({ baseUrl: 'http://127.0.0.1:11434///', fetchFn: fn }).generate({ system: 's', user: 'u' });
    expect(calls[0]?.url).toBe('http://127.0.0.1:11434/api/chat');
  });

  it('403 → forbidden-origin，訊息教使用者設定 OLLAMA_ORIGINS（真機實測會遇到）', async () => {
    const { fn } = fakeFetch(() => new Response('', { status: 403 }));
    const err = await new OllamaProvider({ fetchFn: fn }).generate({ system: 's', user: 'u' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LLMError);
    expect(err).toMatchObject({ kind: 'forbidden-origin' });
    expect((err as LLMError).message).toContain('OLLAMA_ORIGINS');
    expect((err as LLMError).message).toContain('chrome-extension://*');
    expect((err as LLMError).userRetryable).toBe(false);
  });

  it('404 → model-missing，提示 ollama pull', async () => {
    const { fn } = fakeFetch(() => new Response('{"error":"model not found"}', { status: 404 }));
    const err = (await new OllamaProvider({ model: 'foo:1b', fetchFn: fn })
      .generate({ system: 's', user: 'u' })
      .catch((e: unknown) => e)) as LLMError;
    expect(err.kind).toBe('model-missing');
    expect(err.message).toContain('ollama pull foo:1b');
  });

  it('連不上 → unreachable，提示啟動 Ollama；可重試', async () => {
    const { fn } = fakeFetch(() => new TypeError('fetch failed'));
    const err = (await new OllamaProvider({ fetchFn: fn }).generate({ system: 's', user: 'u' }).catch((e: unknown) => e)) as LLMError;
    expect(err.kind).toBe('unreachable');
    expect(err.message).toContain('Ollama');
    expect(err.userRetryable).toBe(true);
  });

  it('AbortError → aborted；500 → server；429 → rate-limit', async () => {
    const abort = Object.assign(new Error('x'), { name: 'AbortError' });
    const a = fakeFetch(() => abort);
    await expect(new OllamaProvider({ fetchFn: a.fn }).generate({ system: 's', user: 'u' })).rejects.toMatchObject({ kind: 'aborted' });
    const s = fakeFetch(() => new Response('boom', { status: 500 }));
    await expect(new OllamaProvider({ fetchFn: s.fn }).generate({ system: 's', user: 'u' })).rejects.toMatchObject({ kind: 'server' });
    const r = fakeFetch(() => new Response('', { status: 429 }));
    await expect(new OllamaProvider({ fetchFn: r.fn }).generate({ system: 's', user: 'u' })).rejects.toMatchObject({ kind: 'rate-limit' });
  });

  it('warmup：只產生 1 個 token 把模型載入', async () => {
    const { fn, calls } = fakeFetch(() => json({ message: { content: 'o' } }));
    await new OllamaProvider({ fetchFn: fn }).warmup();
    expect(calls[0]?.body).toMatchObject({ options: { num_predict: 1 }, think: false });
  });
});

describe('GeminiProvider', () => {
  const KEY = 'SECRET-GEMINI-KEY';
  const ok = () =>
    json({
      candidates: [{ content: { parts: [{ text: '["你' }, { text: '好"]' }] } }],
      usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 5 },
    });

  it('請求：路徑、x-goog-api-key、systemInstruction、JSON 模式；回應文字串接與 token 數', async () => {
    const { fn, calls } = fakeFetch(ok);
    const p = new GeminiProvider({ apiKey: KEY, model: 'gemini-test', fetchFn: fn });
    const r = await p.generate({ system: 'sys', user: 'usr', jsonSchema: { type: 'array' } });

    expect(r).toEqual({ text: '["你好"]', tokensIn: 30, tokensOut: 5 });
    expect(calls[0]?.url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-test:generateContent');
    expect((calls[0]?.init.headers as Record<string, string>)['x-goog-api-key']).toBe(KEY);
    expect(calls[0]?.url).not.toContain(KEY); // 金鑰不放網址
    expect(calls[0]?.body).toMatchObject({
      systemInstruction: { parts: [{ text: 'sys' }] },
      contents: [{ role: 'user', parts: [{ text: 'usr' }] }],
      generationConfig: { responseMimeType: 'application/json' },
    });
  });

  it('沒有 key → auth 錯誤，且不發出請求', async () => {
    const { fn, calls } = fakeFetch(ok);
    await expect(new GeminiProvider({ apiKey: '  ', fetchFn: fn }).generate({ system: 's', user: 'u' })).rejects.toMatchObject({
      kind: 'auth',
    });
    expect(calls).toHaveLength(0);
  });

  it('429 每分鐘限制 → rate-limit，並讀取 retryDelay', async () => {
    const { fn } = fakeFetch(() =>
      json(
        { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded for requests per minute', details: [{ retryDelay: '12s' }] } },
        429,
      ),
    );
    const err = (await new GeminiProvider({ apiKey: KEY, fetchFn: fn }).generate({ system: 's', user: 'u' }).catch((e: unknown) => e)) as LLMError;
    expect(err.kind).toBe('rate-limit');
    expect(err.retryAfterMs).toBe(12_000);
    expect(err.transient).toBe(true);
  });

  it('429 每日額度 → quota（不是暫時性錯誤）', async () => {
    const { fn } = fakeFetch(() =>
      json({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'You exceeded your current quota (per day)' } }, 429),
    );
    const err = (await new GeminiProvider({ apiKey: KEY, fetchFn: fn }).generate({ system: 's', user: 'u' }).catch((e: unknown) => e)) as LLMError;
    expect(err.kind).toBe('quota');
    expect(err.transient).toBe(false);
    expect(err.userRetryable).toBe(true);
  });

  it('401/403/400 API key invalid → auth；404 → model-missing；5xx → server', async () => {
    const status = (s: number, message = '') => fakeFetch(() => json({ error: { message } }, s)).fn;
    const gen = (s: number, m?: string) =>
      new GeminiProvider({ apiKey: KEY, fetchFn: status(s, m) }).generate({ system: 's', user: 'u' });
    await expect(gen(403)).rejects.toMatchObject({ kind: 'auth' });
    await expect(gen(400, 'API key not valid')).rejects.toMatchObject({ kind: 'auth' });
    await expect(gen(404)).rejects.toMatchObject({ kind: 'model-missing' });
    await expect(gen(503)).rejects.toMatchObject({ kind: 'server' });
  });

  it('伺服器訊息若回顯 API key，錯誤訊息中會被遮蔽', async () => {
    const { fn } = fakeFetch(() => json({ error: { message: `bad request for key ${KEY}` } }, 500));
    const err = (await new GeminiProvider({ apiKey: KEY, fetchFn: fn }).generate({ system: 's', user: 'u' }).catch((e: unknown) => e)) as LLMError;
    expect(err.message).not.toContain(KEY);
    expect(err.message).toContain('***');
  });
});
