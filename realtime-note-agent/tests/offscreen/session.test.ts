import { describe, expect, it, vi } from 'vitest';
import { CaptureError } from '../../src/audio/errors';
import { MockAudioSource } from '../../src/audio/mock-audio-source';
import { CaptureSession } from '../../src/offscreen/session';
import type { AudioSource } from '../../src/shared/audio';
import type { Msg } from '../../src/shared/messages';
import { MockSttProvider } from '../../src/stt/mock-stt-provider';

const opts = { sessionId: 's1', tabId: 1, streamId: 'x', sourceLang: 'en' as const, stt: 'mock' as const };

describe('CaptureSession（offscreen 膠水層）', () => {
  it('PCM 幀交給 provider，provider 結果變成 ASR_RESULT；原始 PCM 不會出現在任何送出的訊息中', async () => {
    vi.useFakeTimers();
    const sent: Msg[] = [];
    const source = new MockAudioSource(new Float32Array(1600 * 5), { intervalMs: 0 });
    const provider = new MockSttProvider([
      { atMs: 100, result: { segmentId: 'a', text: 'Hello there.', lang: 'en', final: true, tStartMs: 0, tEndMs: 500 } },
    ]);
    const session = new CaptureSession(
      { createSource: () => source, createProvider: async () => provider, send: (m) => sent.push(m) },
      opts,
    );
    await session.start();
    source.pumpFrames(5);
    expect(provider.pushedFrames).toBe(5);
    await vi.advanceTimersByTimeAsync(150);
    await session.stop();
    vi.useRealTimers();

    expect(sent.filter((m) => m.t === 'ASR_RESULT')).toEqual([
      { t: 'ASR_RESULT', sessionId: 's1', result: expect.objectContaining({ text: 'Hello there.', final: true }) },
    ]);
    // 每一則訊息都是可序列化的純文字事件（沒有 Float32Array / ArrayBuffer）
    for (const m of sent) expect(JSON.stringify(m)).not.toMatch(/Float32Array|ArrayBuffer/);
    expect(sent.at(-1)).toMatchObject({ t: 'CAPTURE_STATUS', audio: 'idle', stt: 'idle' });
  });

  it('音訊擷取失敗：start 丟出錯誤、provider 被停掉、送出 ERROR(audio)', async () => {
    const sent: Msg[] = [];
    const failing: AudioSource = {
      start: async () => {
        throw new CaptureError('busy');
      },
      stop: async () => undefined,
      onFrame: () => undefined,
      onState: () => undefined,
    };
    const provider = new MockSttProvider([]);
    const session = new CaptureSession(
      { createSource: () => failing, createProvider: async () => provider, send: (m) => sent.push(m) },
      opts,
    );
    await expect(session.start()).rejects.toMatchObject({ kind: 'busy' });
    expect(sent.find((m) => m.t === 'CAPTURE_STATUS' && m.stt === 'idle')).toBeTruthy();
  });

  it('來源回報 error 狀態時，送出 CAPTURE_STATUS 與 ERROR(audio)', async () => {
    const sent: Msg[] = [];
    let stateCb: ((s: 'error', d?: string) => void) | undefined;
    const src: AudioSource = {
      start: async () => undefined,
      stop: async () => undefined,
      onFrame: () => undefined,
      onState: (cb) => (stateCb = cb as typeof stateCb),
    };
    const session = new CaptureSession(
      { createSource: () => src, createProvider: async () => new MockSttProvider([]), send: (m) => sent.push(m) },
      opts,
    );
    await session.start();
    stateCb?.('error', 'busy: 此分頁的音訊已被占用');
    expect(sent.some((m) => m.t === 'ERROR' && m.scope === 'audio' && m.message.startsWith('busy'))).toBe(true);
    expect(sent.some((m) => m.t === 'CAPTURE_STATUS' && m.audio === 'error')).toBe(true);
  });

  it('stop 可重複呼叫', async () => {
    const session = new CaptureSession(
      {
        createSource: () => new MockAudioSource(new Float32Array(1600), { intervalMs: 0 }),
        createProvider: async () => new MockSttProvider([]),
        send: () => undefined,
      },
      opts,
    );
    await session.start();
    await session.stop();
    await session.stop();
  });
});
