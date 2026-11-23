// STTProvider 契約測試：Mock 與真實 provider（LocalWhisper / GeminiLive，以假 WebSocket 驅動）共用同一組行為。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { STTProvider, SttState } from '../../src/shared/stt';
import type { AsrResult } from '../../src/shared/types';
import { GeminiLiveProvider } from '../../src/stt/gemini-live-provider';
import { LocalWhisperProvider } from '../../src/stt/local-whisper-provider';
import { MockSttProvider } from '../../src/stt/mock-stt-provider';
import { FakeWsServer, geminiScript, wlkScript } from './fake-ws';
import sampleEvents from '../../fixtures/asr-events.sample.json';

interface Harness {
  provider: STTProvider;
  /** 讓 provider 產生一個 final 結果並等它送達 */
  produce(text: string): Promise<void>;
}

const makers: Array<[string, () => Harness]> = [
  [
    'MockSttProvider',
    () => {
      let n = 0;
      const events = Array.from({ length: 50 }, (_, i) => ({
        atMs: 100 * (i + 1),
        result: { segmentId: `m${i}`, text: `Sentence number ${i}.`, lang: 'en' as const, final: true, tStartMs: i * 1000, tEndMs: i * 1000 + 900 },
      }));
      return {
        provider: new MockSttProvider(events),
        produce: async () => {
          n++;
          void n;
          await vi.advanceTimersByTimeAsync(100);
        },
      };
    },
  ],
  [
    'LocalWhisperProvider',
    () => {
      const server = new FakeWsServer();
      server.script = wlkScript();
      let idx = 0;
      return {
        provider: new LocalWhisperProvider({ wsFactory: server.factory }),
        produce: async (text) => {
          const lines = Array.from({ length: ++idx }, (_, i) => ({
            speaker: 1,
            text: i === idx - 1 ? text : `earlier ${i}`,
            start: `0:00:0${i}`,
            end: `0:00:0${i + 1}`,
          }));
          server.last.serverSend({ lines });
        },
      };
    },
  ],
  [
    'GeminiLiveProvider',
    () => {
      const server = new FakeWsServer();
      server.script = geminiScript();
      return {
        provider: new GeminiLiveProvider({ apiKey: 'k', wsFactory: server.factory }),
        produce: async (text) => {
          server.last.serverSend({ serverContent: { inputTranscription: { text }, turnComplete: true } });
          await vi.advanceTimersByTimeAsync(0);
        },
      };
    },
  ],
];

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe.each(makers)('STTProvider 契約：%s', (_name, make) => {
  const run = async () => {
    const h = make();
    const states: SttState[] = [];
    const results: AsrResult[] = [];
    h.provider.onState((s) => states.push(s));
    h.provider.onResult((r) => results.push(r));
    return { h, states, results };
  };

  it('start 後進入 ready；stop 後回到 idle', async () => {
    const { h, states } = await run();
    await h.provider.start({ sourceLang: 'en' });
    expect(states).toContain('ready');
    await h.provider.stop();
    expect(states.at(-1)).toBe('idle');
  });

  it('輸出的 AsrResult 欄位齊全且合理', async () => {
    const { h, results } = await run();
    await h.provider.start({ sourceLang: 'en' });
    await h.produce('Hello from the contract test.');
    await h.provider.stop();
    expect(results.length).toBeGreaterThan(0);
    for (const r of results) {
      expect(typeof r.segmentId).toBe('string');
      expect(r.segmentId.length).toBeGreaterThan(0);
      expect(r.text.trim()).not.toBe('');
      expect(['zh', 'en', 'ja']).toContain(r.lang);
      expect(typeof r.final).toBe('boolean');
      expect(r.tEndMs).toBeGreaterThanOrEqual(r.tStartMs);
    }
    expect(results.some((r) => r.final)).toBe(true);
  });

  it('stop 後不再送出結果', async () => {
    const { h, results } = await run();
    await h.provider.start({ sourceLang: 'en' });
    await h.provider.stop();
    const before = results.length;
    await h.produce('Late sentence after stop.').catch(() => undefined);
    expect(results).toHaveLength(before);
  });

  it('start 之前 pushAudio 不會丟例外；重複 stop 安全', async () => {
    const { h } = await run();
    expect(() => h.provider.pushAudio(new Float32Array(1600), 0)).not.toThrow();
    await h.provider.stop();
    await h.provider.stop();
  });

  it('重複 start 安全', async () => {
    const { h, states } = await run();
    await h.provider.start({ sourceLang: 'en' });
    await h.provider.start({ sourceLang: 'en' });
    expect(states.filter((s) => s === 'ready')).toHaveLength(1);
    await h.provider.stop();
  });
});

describe('MockSttProvider 重播 fixtures/asr-events.sample.json', () => {
  it('guardrail 過濾幻覺/重複行，只剩 3 句 final；含斷線與恢復事件', async () => {
    const p = new MockSttProvider(sampleEvents.events as ConstructorParameters<typeof MockSttProvider>[0]);
    const finals: string[] = [];
    const states: SttState[] = [];
    p.onResult((r) => r.final && finals.push(r.text));
    p.onState((s) => states.push(s));
    await p.start({ sourceLang: 'en' });
    await vi.advanceTimersByTimeAsync(3000);
    expect(finals).toEqual(['Hello everyone and welcome.', 'Today we talk about smartphones.', 'Smartphones are ubiquitous.']);
    expect(states).toEqual(['connecting', 'ready', 'degraded', 'ready']);
    await p.stop();
  });
});
