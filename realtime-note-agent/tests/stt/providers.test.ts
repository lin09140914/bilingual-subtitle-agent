import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SttState } from '../../src/shared/stt';
import type { AsrResult } from '../../src/shared/types';
import { GeminiLiveProvider } from '../../src/stt/gemini-live-provider';
import { LocalWhisperProvider } from '../../src/stt/local-whisper-provider';
import { createSttProvider } from '../../src/stt/factory';
import { FakeWsServer, geminiScript, wlkScript } from './fake-ws';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const flush = () => vi.advanceTimersByTimeAsync(0);

function collect(p: LocalWhisperProvider | GeminiLiveProvider) {
  const states: Array<[SttState, string | undefined]> = [];
  const results: AsrResult[] = [];
  p.onState((s, d) => states.push([s, d]));
  p.onResult((r) => results.push(r));
  return { states, results, names: () => states.map(([s]) => s) };
}

describe('LocalWhisperProvider', () => {
  const setup = (reconnect = { baseMs: 100, maxMs: 400, maxAttempts: 3, random: () => 0 }) => {
    const server = new FakeWsServer();
    server.script = wlkScript();
    const p = new LocalWhisperProvider({ wsFactory: server.factory, reconnect });
    return { server, p, ...collect(p) };
  };

  it('start：連線、收到 config 後 ready；URL 帶語言與 mode=full', async () => {
    const { server, p, names } = setup();
    await p.start({ sourceLang: 'ja' });
    expect(names()).toEqual(['connecting', 'ready']);
    const url = new URL(server.last.url);
    expect(url.searchParams.get('language')).toBe('ja');
    expect(url.searchParams.get('mode')).toBe('full');
    await p.stop();
  });

  it('pushAudio 送出 s16le PCM（每樣本 2 bytes，值正確、會截斷到範圍內）', async () => {
    const { server, p } = setup();
    await p.start({ sourceLang: 'en' });
    p.pushAudio(Float32Array.from([0, 1, -1, 2, -2, 0.5]), 0);
    const sent = server.last.sent.at(-1) as ArrayBuffer;
    expect(sent.byteLength).toBe(12);
    expect(Array.from(new Int16Array(sent))).toEqual([0, 32767, -32768, 32767, -32768, 16384]);
    await p.stop();
  });

  it('lines/buffer → AsrResult（partial 與 final 共用 segmentId，時間戳以首幀 tCapture 對齊）', async () => {
    const { server, p, results } = setup();
    await p.start({ sourceLang: 'auto' });
    p.pushAudio(new Float32Array(1600), 2000); // 這條連線的時間軸原點 = 2000ms
    server.last.serverSend({ lines: [], buffer_transcription: 'Hello wor' });
    server.last.serverSend({
      lines: [{ speaker: 1, text: 'Hello world.', start: '0:00:00', end: '0:00:02', detected_language: 'en' }],
      buffer_transcription: '',
    });
    expect(results).toEqual([
      { segmentId: 'c1-0-0', text: 'Hello wor', lang: 'en', final: false, tStartMs: 2000, tEndMs: 2000 },
      { segmentId: 'c1-0-0', text: 'Hello world.', lang: 'en', final: true, tStartMs: 2000, tEndMs: 4000 },
    ]);
    await p.stop();
  });

  it('伺服器不在線：回報 error + 可操作訊息，並以指數退避重試，上線後轉 ready', async () => {
    const { server, p, states, names } = setup();
    server.script = (ws) => ws.serverClose(1006); // 連不上
    const started = p.start({ sourceLang: 'en' });
    await flush();
    await started; // 首次失敗就結束 start
    expect(names()).toEqual(['connecting', 'error']);
    expect(states.at(-1)?.[1]).toContain('whisper-server');
    expect(states.at(-1)?.[1]).toContain('start.ps1');

    await vi.advanceTimersByTimeAsync(100); // 第 1 次重試（base 100ms）
    expect(server.sockets).toHaveLength(2);
    server.script = wlkScript(); // 使用者啟動了 server
    await vi.advanceTimersByTimeAsync(200); // 第 2 次重試（200ms）
    expect(server.sockets).toHaveLength(3);
    expect(p['state' as keyof typeof p]).toBe('ready');
    await p.stop();
  });

  it('重試次數用完後停止並維持 error', async () => {
    const { server, p, names } = setup();
    server.script = (ws) => ws.serverClose(1006);
    await p.start({ sourceLang: 'en' });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(server.sockets).toHaveLength(1 + 3); // 首次 + maxAttempts
    expect(names().at(-1)).toBe('error');
  });

  it('server 沒有以 --pcm-input 啟動：fatal error，不重連', async () => {
    const { server, p, states } = setup();
    server.script = wlkScript(false);
    await p.start({ sourceLang: 'en' });
    expect(states.at(-1)?.[0]).toBe('error');
    expect(states.at(-1)?.[1]).toContain('--pcm-input');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(server.sockets).toHaveLength(1);
  });

  it('server 不回 config：逾時回報 error', async () => {
    const { server, p, states } = setup();
    server.script = (ws) => ws.open(); // 只開連線，不送 config
    const started = p.start({ sourceLang: 'en' });
    await vi.advanceTimersByTimeAsync(3500);
    await started;
    expect(states.at(-1)?.[0]).toBe('error');
    expect(states.at(-1)?.[1]).toContain('--pcm-input');
  });

  it('ready 後斷線：degraded → 重連成功 ready；新連線的 segmentId 前綴不同', async () => {
    const { server, p, names, results } = setup();
    await p.start({ sourceLang: 'en' });
    server.last.serverClose(1006);
    expect(names().at(-1)).toBe('degraded');
    p.pushAudio(new Float32Array(1600), 0); // 重連期間的音訊被丟棄
    expect(p.dropped).toBe(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(names().at(-1)).toBe('ready');
    server.last.serverSend({ lines: [{ speaker: 1, text: 'Back again.', start: '0:00:00', end: '0:00:01' }] });
    expect(results.at(-1)?.segmentId).toBe('c2-0-0');
    await p.stop();
  });

  it('stop：送空 frame，等 ready_to_stop 取回尾端 final，之後狀態 idle 且不再有結果', async () => {
    const { server, p, results, names } = setup();
    await p.start({ sourceLang: 'en' });
    const ws = server.last;
    const original = ws.onSend;
    ws.onSend = (d) => {
      // 收到結束訊號時 server 先吐最後一句，再 ready_to_stop
      if (d instanceof ArrayBuffer && d.byteLength === 0) {
        ws.serverSend({ lines: [{ speaker: 1, text: 'Last words.', start: '0:00:00', end: '0:00:01' }] });
      }
      original?.(d);
    };
    await p.stop();
    expect(results.map((r) => r.text)).toEqual(['Last words.']);
    expect(names().at(-1)).toBe('idle');
    ws.serverSend({ lines: [{ speaker: 1, text: 'Too late.', start: '0:00:01', end: '0:00:02' }] });
    expect(results).toHaveLength(1);
  });

  it('stop 時 server 沒回應：逾時後仍會結束', async () => {
    const { server, p, names } = setup();
    await p.start({ sourceLang: 'en' });
    server.last.onSend = null; // server 不回 ready_to_stop
    const stopping = p.stop();
    await vi.advanceTimersByTimeAsync(2500);
    await stopping;
    expect(names().at(-1)).toBe('idle');
  });

  it('probe：能判斷可用 / 離線 / 沒開 --pcm-input', async () => {
    const ok = new FakeWsServer();
    ok.script = wlkScript();
    await expect(LocalWhisperProvider.probe('ws://x/asr', ok.factory)).resolves.toMatchObject({ ok: true });

    const down = new FakeWsServer();
    down.script = (ws) => ws.serverClose(1006);
    const r = await LocalWhisperProvider.probe('ws://x/asr', down.factory);
    expect(r.ok).toBe(false);
    expect(r.message).toContain('whisper-server');

    const noPcm = new FakeWsServer();
    noPcm.script = wlkScript(false);
    await expect(LocalWhisperProvider.probe('ws://x/asr', noPcm.factory)).resolves.toMatchObject({ ok: false });
  });
});

describe('GeminiLiveProvider', () => {
  const KEY = 'SECRET-KEY-123';
  const setup = (over: Partial<ConstructorParameters<typeof GeminiLiveProvider>[0]> = {}) => {
    const server = new FakeWsServer();
    server.script = geminiScript();
    const p = new GeminiLiveProvider({
      apiKey: KEY,
      model: 'test-model',
      wsFactory: server.factory,
      reconnect: { baseMs: 100, maxMs: 400, maxAttempts: 2, random: () => 0 },
      finalIdleMs: 1000,
      ...over,
    });
    return { server, p, ...collect(p) };
  };
  const live = (ws: { serverSend(o: unknown): void }, text: string, extra: object = {}) =>
    ws.serverSend({ serverContent: { inputTranscription: { text }, ...extra } });

  it('連線後送 setup（含 inputAudioTranscription），setupComplete 後 ready', async () => {
    const { server, p, names } = setup();
    await p.start({ sourceLang: 'en' });
    await flush();
    const setupMsg = JSON.parse(server.last.sent[0] as string) as {
      setup: { model: string; inputAudioTranscription: object; generationConfig: { responseModalities: string[] } };
    };
    expect(setupMsg.setup.model).toBe('models/test-model');
    expect(setupMsg.setup.inputAudioTranscription).toEqual({});
    expect(names()).toEqual(['connecting', 'ready']);
    await p.stop();
  });

  it('pushAudio 送 realtimeInput（base64 PCM，mime audio/pcm;rate=16000）', async () => {
    const { server, p } = setup();
    await p.start({ sourceLang: 'en' });
    p.pushAudio(Float32Array.from([0, 0.5]), 0);
    const msg = JSON.parse(server.last.sent.at(-1) as string) as { realtimeInput: { audio: { data: string; mimeType: string } } };
    expect(msg.realtimeInput.audio.mimeType).toBe('audio/pcm;rate=16000');
    expect(msg.realtimeInput.audio.data).toBe(btoa(String.fromCharCode(0, 0, 0, 0x40)));
    await p.stop();
  });

  it('轉錄片段累積成 partial，turnComplete 後變 final', async () => {
    const { server, p, results } = setup();
    await p.start({ sourceLang: 'auto' });
    live(server.last, 'Hello ');
    await flush();
    live(server.last, 'world.', { turnComplete: true });
    await flush();
    expect(results.map((r) => [r.text, r.final, r.lang])).toEqual([
      ['Hello', false, 'en'],
      ['Hello world.', false, 'en'],
      ['Hello world.', true, 'en'],
    ]);
    expect(new Set(results.map((r) => r.segmentId)).size).toBe(1);
    await p.stop();
  });

  it('沒有 turnComplete 時，閒置逾時把累積文字當 final，下一句換新 segmentId', async () => {
    const { server, p, results } = setup();
    await p.start({ sourceLang: 'auto' });
    live(server.last, '今天天氣很好');
    await flush();
    await vi.advanceTimersByTimeAsync(1100);
    live(server.last, '我們去散步');
    await flush();
    const finals = results.filter((r) => r.final);
    expect(finals).toHaveLength(1);
    expect(finals[0]).toMatchObject({ text: '今天天氣很好', lang: 'zh' });
    expect(results.at(-1)?.segmentId).not.toBe(finals[0]?.segmentId);
    await p.stop();
  });

  it('Blob 格式的訊息也能解析，且順序不亂', async () => {
    const { server, p, results } = setup();
    await p.start({ sourceLang: 'en' });
    const blob = (o: unknown) => new Blob([JSON.stringify(o)]);
    server.last.onmessage?.({ data: blob({ serverContent: { inputTranscription: { text: 'A ' } } }) });
    server.last.onmessage?.({ data: blob({ serverContent: { inputTranscription: { text: 'B' }, turnComplete: true } }) });
    await vi.advanceTimersByTimeAsync(10);
    expect(results.at(-1)).toMatchObject({ text: 'A B', final: true });
    await p.stop();
  });

  it('額度/連線數用盡：error 並停止重連', async () => {
    const { server, p, states } = setup();
    await p.start({ sourceLang: 'en' });
    server.last.serverClose(1011, 'RESOURCE_EXHAUSTED: quota exceeded');
    expect(states.at(-1)).toEqual(['error', expect.stringContaining('額度')]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(server.sockets).toHaveLength(1);
  });

  it('API key 絕不出現在狀態訊息中', async () => {
    const { server, p, states } = setup();
    await p.start({ sourceLang: 'en' });
    server.last.serverClose(1008, `API key ${KEY} not valid`);
    server.last.serverClose(1006, `weird ${KEY}`);
    for (const [, detail] of states) expect(detail ?? '').not.toContain(KEY);
  });

  it('沒有 key：error 提示設定，且不連線', async () => {
    const { server, p, states } = setup({ apiKey: '  ' });
    await p.start({ sourceLang: 'en' });
    expect(states.at(-1)?.[0]).toBe('error');
    expect(states.at(-1)?.[1]).toContain('API key');
    expect(server.sockets).toHaveLength(0);
  });

  it('goAway：主動重連回到 ready', async () => {
    const { server, p, names } = setup();
    await p.start({ sourceLang: 'en' });
    server.last.serverSend({ goAway: { timeLeft: '5s' } });
    await flush();
    expect(server.sockets).toHaveLength(2);
    expect(names()).toContain('degraded');
    expect(names().at(-1)).toBe('ready');
    await p.stop();
  });

  it('斷線重連：重連次數用完後 error', async () => {
    const { server, p, names } = setup();
    await p.start({ sourceLang: 'en' });
    server.script = (ws) => ws.serverClose(1006);
    server.last.serverClose(1006);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(server.sockets).toHaveLength(1 + 2);
    expect(names().at(-1)).toBe('error');
  });

  it('stop 會把未結束的一句當成 final 送出', async () => {
    const { server, p, results } = setup();
    await p.start({ sourceLang: 'en' });
    live(server.last, 'Unfinished sentence');
    await flush();
    await p.stop();
    expect(results.at(-1)).toMatchObject({ text: 'Unfinished sentence', final: true });
  });
});

describe('createSttProvider（只改設定換 provider）', () => {
  it('依設定建立不同 provider', () => {
    expect(createSttProvider({ provider: 'local-whisper' }).name).toBe('local-whisper');
    expect(createSttProvider({ provider: 'gemini-live', geminiApiKey: 'k' }).name).toBe('gemini-live');
    expect(createSttProvider({ provider: 'mock' }).name).toBe('mock');
    expect(() => createSttProvider({ provider: 'browser-whisper' })).toThrow(/尚未實作/);
  });
});
