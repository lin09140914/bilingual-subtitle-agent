// 整合測試：真的 WebSocket（Node 原生）連到假 WhisperLiveKit server，
// 走 MockAudioSource → CaptureSession → LocalWhisperProvider → ASR_RESULT 整條線。
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MockAudioSource } from '../../src/audio/mock-audio-source';
import { CaptureSession } from '../../src/offscreen/session';
import type { Msg } from '../../src/shared/messages';
import { LocalWhisperProvider } from '../../src/stt/local-whisper-provider';
import { startFakeWlkServer, type FakeWlk } from '../../tools/fake-wlk-server/server';

let server: FakeWlk;
beforeEach(async () => {
  server = await startFakeWlkServer({ port: 0, host: '127.0.0.1', lineSeconds: 2 });
});
afterEach(async () => {
  await server.close();
});

const tone = (seconds: number, amp = 0.3) =>
  Float32Array.from({ length: 16_000 * seconds }, (_, i) => amp * Math.sin((2 * Math.PI * 440 * i) / 16_000));

function makeSession(samples: Float32Array, url = `ws://127.0.0.1:${server.port}/asr`) {
  const sent: Msg[] = [];
  const source = new MockAudioSource(samples, { intervalMs: 0 });
  const provider = new LocalWhisperProvider({ url, reconnect: { baseMs: 20, maxMs: 40, maxAttempts: 1 } });
  const session = new CaptureSession(
    { createSource: () => source, createProvider: async () => provider, send: (m) => sent.push(m) },
    { sessionId: 's1', tabId: 1, streamId: 'x', sourceLang: 'en', stt: 'local-whisper' },
  );
  return { sent, source, provider, session };
}

const results = (sent: Msg[]) => sent.flatMap((m) => (m.t === 'ASR_RESULT' ? [m.result] : []));
const waitFor = async (cond: () => boolean, ms = 3000) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('等待逾時');
    await new Promise((r) => setTimeout(r, 10));
  }
};

describe('擷取 → 本機 STT 整條線（假 server、真 WebSocket）', () => {
  it('有聲音的音訊：server 收到完整 PCM，回傳 final 行且標示 audible，時間戳連續', async () => {
    const { sent, source, session } = makeSession(tone(5));
    await session.start();
    expect(sent.find((m) => m.t === 'CAPTURE_STATUS' && m.audio === 'capturing' && m.stt === 'ready')).toBeTruthy();

    source.pumpFrames(50); // 5 秒 = 50 幀
    await session.stop(); // 送空 frame，等 ready_to_stop，取回尾端 final

    const finals = results(sent).filter((r) => r.final);
    expect(server.stats.bytes).toBe(5 * 16_000 * 2); // 沒有丟幀、沒有多餘位元組
    expect(finals.length).toBeGreaterThanOrEqual(2);
    expect(finals.every((r) => r.text.includes('audible'))).toBe(true);
    expect(finals[0]?.tStartMs).toBe(0);
    for (let i = 1; i < finals.length; i++) expect(finals[i]?.tStartMs).toBe(finals[i - 1]?.tEndMs);
    expect(finals.at(-1)?.tEndMs).toBe(5000);
    // 最後一則狀態是 idle
    const last = [...sent].reverse().find((m) => m.t === 'CAPTURE_STATUS');
    expect(last).toMatchObject({ audio: 'idle', stt: 'idle' });
  });

  it('靜音音訊：server 端看得到是 SILENT（用來在 spike 時確認分頁真的有聲音）', async () => {
    const { sent, source, session } = makeSession(new Float32Array(16_000 * 3));
    await session.start();
    source.pumpFrames(30);
    await session.stop();
    const finals = results(sent).filter((r) => r.final);
    expect(finals.length).toBeGreaterThan(0);
    expect(finals.every((r) => r.text.includes('SILENT'))).toBe(true);
  });

  it('partial 先出現，且與同句 final 共用 segmentId', async () => {
    const { sent, source, session } = makeSession(tone(3));
    await session.start();
    source.pumpFrames(30);
    await waitFor(() => results(sent).some((r) => r.final));
    await session.stop();
    const all = results(sent);
    const firstFinal = all.find((r) => r.final);
    expect(all.some((r) => !r.final && r.segmentId === firstFinal?.segmentId)).toBe(true);
  });

  it('server 沒開：音訊照常擷取，STT 回報 error 與可操作訊息，並送出 ERROR 事件', async () => {
    await server.close(); // 釋放 port，模擬 server 不在線
    const { sent, session } = makeSession(tone(1), `ws://127.0.0.1:${server.port}/asr`);
    await session.start();
    const status = [...sent].reverse().find((m) => m.t === 'CAPTURE_STATUS');
    expect(status).toMatchObject({ audio: 'capturing', stt: 'error' });
    expect(status && status.t === 'CAPTURE_STATUS' ? status.detail : '').toContain('whisper-server');
    expect(sent.some((m) => m.t === 'ERROR' && m.scope === 'stt' && m.retryable)).toBe(true);
    await session.stop();
    server = await startFakeWlkServer({ port: 0, host: '127.0.0.1' }); // 讓 afterEach 能正常關閉
  });

  it('server 沒有以 --pcm-input 啟動：提示 --pcm-input，不會把音訊灌過去', async () => {
    await server.close();
    server = await startFakeWlkServer({ port: 0, host: '127.0.0.1', useAudioWorklet: false });
    const { sent, source, session } = makeSession(tone(1));
    await session.start();
    source.pumpFrames(10);
    await session.stop();
    expect(server.stats.bytes).toBe(0);
    expect(sent.some((m) => m.t === 'ERROR' && m.message.includes('--pcm-input'))).toBe(true);
  });
});
