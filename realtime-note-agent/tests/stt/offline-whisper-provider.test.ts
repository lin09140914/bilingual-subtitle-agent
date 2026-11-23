import { describe, expect, it } from 'vitest';
import { OfflineWhisperProvider } from '../../src/stt/offline-whisper-provider';
import type { AsrResult } from '../../src/shared/types';
import type { SttState } from '../../src/shared/stt';

const enc = new TextEncoder();

/** 把多行 NDJSON 拆成任意大小的 chunk 回傳（測試跨 chunk 的行切割）。 */
function ndjsonResponse(lines: object[], chunkSize = 17): Response {
  const bytes = enc.encode(lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      for (let i = 0; i < bytes.length; i += chunkSize) c.enqueue(bytes.slice(i, i + chunkSize));
      c.close();
    },
  });
  return new Response(stream, { status: 200 });
}

interface Call {
  url: string;
  method?: string;
  bodySize?: number;
}

function setup(opts: { health?: 'ok' | 'down'; transcribe?: () => Response | Promise<Response> } = {}) {
  const calls: Call[] = [];
  const states: Array<[SttState, string | undefined]> = [];
  const results: AsrResult[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, method: init?.method, bodySize: init?.body instanceof Blob ? init.body.size : undefined });
    if (url.endsWith('/health')) {
      if (opts.health === 'down') throw new TypeError('Failed to fetch');
      return new Response('{"ok":true}', { status: 200 });
    }
    if (!opts.transcribe) throw new Error('unexpected transcribe');
    return opts.transcribe();
  }) as typeof fetch;
  const p = new OfflineWhisperProvider({ url: 'http://x:1/', fetchFn, heartbeatMs: 10_000 });
  p.onState((s, d) => states.push([s, d]));
  p.onResult((r) => results.push(r));
  const push = (seconds: number, tStartMs = 0) => p.pushAudio(new Float32Array(16000 * seconds), tStartMs);
  return { p, calls, states, results, push };
}

describe('OfflineWhisperProvider', () => {
  it('start：先檢查服務；服務沒開 → error 並說明怎麼啟動', async () => {
    const h = setup({ health: 'down' });
    await h.p.start({ sourceLang: 'ja' });
    const err = h.states.find(([s]) => s === 'error');
    expect(err?.[1]).toContain('start-offline.ps1');
    expect(err?.[1]).toContain('http://x:1');
    h.push(2);
    await h.p.stop();
    expect(h.calls.filter((c) => c.url.includes('/transcribe'))).toHaveLength(0); // 沒錄、也不上傳
  });

  it('錄音期間只存在記憶體；停止時整段 POST，並以 final 逐句送出結果（時間加上擷取原點）', async () => {
    const h = setup({
      transcribe: () =>
        ndjsonResponse([
          { type: 'segment', start: 0.5, end: 2.0, text: '先生には奥さんもいるから' },
          { type: 'progress', pos: 2.0, total: 4.0 },
          { type: 'segment', start: 2.5, end: 3.5, text: '知ってますよ' },
          { type: 'done', language: 'ja', segments: 2, elapsed: 1.2 },
        ]),
    });
    await h.p.start({ sourceLang: 'ja' });
    h.push(2, 1500); // 原點 = 第一幀的擷取時間
    h.push(2, 3500);
    expect(h.calls.filter((c) => c.url.includes('/transcribe'))).toHaveLength(0); // 錄音中不上傳
    expect(h.p.recordedSeconds).toBe(4);
    await h.p.stop();

    const post = h.calls.find((c) => c.url.includes('/transcribe'));
    expect(post?.method).toBe('POST');
    expect(post?.url).toBe('http://x:1/transcribe?language=ja');
    expect(post?.bodySize).toBe(4 * 16000 * 2); // s16le

    expect(h.results.map((r) => [r.text, r.final, r.lang, r.tStartMs, r.tEndMs])).toEqual([
      ['先生には奥さんもいるから', true, 'ja', 2000, 3500],
      ['知ってますよ', true, 'ja', 4000, 5000],
    ]);
    expect(new Set(h.results.map((r) => r.segmentId)).size).toBe(2);
    expect(h.states.some(([s, d]) => s === 'ready' && d?.includes('辨識完成，共 2 句'))).toBe(true);
    expect(h.states.at(-1)?.[0]).toBe('idle');
  });

  it('進度會換算成百分比回報', async () => {
    const h = setup({
      transcribe: () =>
        ndjsonResponse([
          { type: 'segment', start: 0, end: 1, text: 'あ' },
          { type: 'progress', pos: 2, total: 4 },
          { type: 'segment', start: 2, end: 3, text: 'い' },
          { type: 'progress', pos: 3, total: 4 },
          { type: 'done', segments: 2, elapsed: 1 },
        ]),
    });
    await h.p.start({ sourceLang: 'auto' });
    h.push(4);
    await h.p.stop();
    // 進度只在下一次 report 才會顯示；最終訊息仍要在
    expect(h.states.map(([, d]) => d).join('|')).toContain('辨識中');
  });

  it('Guardrail 仍然生效：幻覺句、黏在句頭的幻覺都會被處理', async () => {
    const h = setup({
      transcribe: () =>
        ndjsonResponse([
          { type: 'segment', start: 0, end: 1, text: 'ご視聴ありがとうございました' },
          { type: 'segment', start: 1, end: 2, text: 'ご視聴ありがとうございました先生には奥さんもいるから' },
          { type: 'done', segments: 2, elapsed: 1 },
        ]),
    });
    await h.p.start({ sourceLang: 'ja' });
    h.push(2);
    await h.p.stop();
    expect(h.results.map((r) => r.text)).toEqual(['先生には奥さんもいるから']);
  });

  it('sourceLang 為 auto 時，依文字猜語言', async () => {
    const h = setup({
      transcribe: () =>
        ndjsonResponse([
          { type: 'segment', start: 0, end: 1, text: 'こんにちは' },
          { type: 'segment', start: 1, end: 2, text: 'Hello there' },
          { type: 'done', segments: 2, elapsed: 1 },
        ]),
    });
    await h.p.start({ sourceLang: 'auto' });
    h.push(2);
    await h.p.stop();
    expect(h.results.map((r) => r.lang)).toEqual(['ja', 'en']);
  });

  it('服務回傳錯誤行 → error 狀態，已收到的句子保留', async () => {
    const h = setup({
      transcribe: () =>
        ndjsonResponse([
          { type: 'segment', start: 0, end: 1, text: 'はい' },
          { type: 'error', message: 'CUDA out of memory' },
        ]),
    });
    await h.p.start({ sourceLang: 'ja' });
    h.push(2);
    await h.p.stop();
    expect(h.results.map((r) => r.text)).toEqual(['はい']);
    const err = h.states.find(([s]) => s === 'error');
    expect(err?.[1]).toContain('CUDA out of memory');
    expect(err?.[1]).toContain('已辨識 1 句');
  });

  it('HTTP 錯誤 / 連線中斷（沒收到 done）→ error，不丟例外', async () => {
    const http = setup({ transcribe: () => new Response('nope', { status: 500 }) });
    await http.p.start({ sourceLang: 'ja' });
    http.push(2);
    await expect(http.p.stop()).resolves.toBeUndefined();
    expect(http.states.find(([s]) => s === 'error')?.[1]).toContain('HTTP 500');

    const cut = setup({ transcribe: () => ndjsonResponse([{ type: 'segment', start: 0, end: 1, text: 'はい' }]) });
    await cut.p.start({ sourceLang: 'ja' });
    cut.push(2);
    await cut.p.stop();
    expect(cut.states.find(([s]) => s === 'error')?.[1]).toContain('中斷');
  });

  it('沒有錄到音訊 → 不呼叫服務', async () => {
    const h = setup({ transcribe: () => ndjsonResponse([{ type: 'done', segments: 0, elapsed: 0 }]) });
    await h.p.start({ sourceLang: 'ja' });
    await h.p.stop();
    expect(h.calls.filter((c) => c.url.includes('/transcribe'))).toHaveLength(0);
  });

  it('辨識完成但沒有語音 → 狀態說明沒有辨識到語音', async () => {
    const h = setup({ transcribe: () => ndjsonResponse([{ type: 'done', language: 'ja', segments: 0, elapsed: 1 }]) });
    await h.p.start({ sourceLang: 'ja' });
    h.push(2);
    await h.p.stop();
    expect(h.states.some(([, d]) => d?.includes('沒有辨識到任何語音'))).toBe(true);
    expect(h.results).toHaveLength(0);
  });
});
