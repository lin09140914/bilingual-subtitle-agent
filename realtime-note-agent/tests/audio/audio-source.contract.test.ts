// AudioSource 契約測試：MockAudioSource 與真實 TabAudioSource（以假的 Web Audio 物件驅動）跑同一組行為。
import { describe, expect, it } from 'vitest';
import { MockAudioSource } from '../../src/audio/mock-audio-source';
import { TabAudioSource } from '../../src/audio/tab-audio-source';
import type { AudioSource, CaptureState } from '../../src/shared/audio';

interface Harness {
  source: AudioSource;
  /** 讓來源產生 n 個 100ms 幀 */
  feed(n: number): void;
}

// ── 假的 Web Audio 環境 ────────────────────────────────
class FakePort {
  onmessage: ((ev: MessageEvent) => void) | null = null;
}
class FakeNode {
  port = new FakePort();
  connected: unknown[] = [];
  connect(n: unknown) {
    this.connected.push(n);
    return n;
  }
  disconnect() {
    this.connected = [];
  }
}
class FakeGain extends FakeNode {
  gain = { value: 1 };
}

function makeTabHarness(opts: { audioTracks?: number } = {}) {
  const log = { streamIdCalls: 0, destinationConnected: false, stoppedTracks: 0, closed: false };
  const node = new FakeNode();
  const trackListeners: Array<() => void> = [];
  const destination = {};
  const sourceNode = new FakeNode();
  sourceNode.connect = (n: unknown) => {
    if (n === destination) log.destinationConnected = true; // 使用者仍聽得到
    return n;
  };
  const ctx = {
    sampleRate: 48_000,
    state: 'running',
    destination,
    audioWorklet: { addModule: async () => undefined },
    createMediaStreamSource: () => sourceNode,
    createGain: () => new FakeGain(),
    resume: async () => undefined,
    close: async () => {
      log.closed = true;
    },
  };
  const tracks = Array.from({ length: opts.audioTracks ?? 1 }, () => ({
    stop: () => log.stoppedTracks++,
    addEventListener: (_: string, cb: () => void) => trackListeners.push(cb),
  }));
  const stream = { getAudioTracks: () => tracks, getTracks: () => tracks };

  const source = new TabAudioSource({
    getStreamId: async () => {
      log.streamIdCalls++;
      return `stream-${log.streamIdCalls}`;
    },
    workletUrl: 'worklet.js',
    getUserMedia: async () => stream as unknown as MediaStream,
    createAudioContext: () => ctx as unknown as AudioContext,
    createWorkletNode: () => node as unknown as AudioWorkletNode,
  });

  const harness: Harness = {
    source,
    feed(n) {
      // 100ms @48kHz = 4800 樣本；以 2048 的區塊餵入，模擬 worklet 的批次
      let remaining = n * 4800;
      while (remaining > 0) {
        const size = Math.min(2048, remaining);
        node.port.onmessage?.({ data: new Float32Array(size) } as MessageEvent);
        remaining -= size;
      }
    },
  };
  return { harness, log, node, trackListeners };
}

function makeMockHarness(): Harness {
  const source = new MockAudioSource(new Float32Array(1600 * 50), { intervalMs: 0 });
  return { source, feed: (n) => source.pumpFrames(n) };
}

const factories: Array<[string, () => Harness]> = [
  ['MockAudioSource', makeMockHarness],
  ['TabAudioSource', () => makeTabHarness().harness],
];

describe.each(factories)('AudioSource 契約：%s', (_name, make) => {
  it('start → starting, capturing；stop → idle', async () => {
    const { source } = make();
    const states: CaptureState[] = [];
    source.onState((s) => states.push(s));
    await source.start({ tabId: 1 });
    await source.stop();
    expect(states).toEqual(['starting', 'capturing', 'idle']);
  });

  it('輸出 16kHz mono、固定 1600 樣本的幀，tCaptureMs 以 100ms 遞增', async () => {
    const h = make();
    const frames: Array<[number, number]> = [];
    h.source.onFrame((pcm, t) => {
      expect(pcm).toBeInstanceOf(Float32Array);
      frames.push([pcm.length, t]);
    });
    await h.source.start({ tabId: 1 });
    h.feed(5);
    await h.source.stop();
    // 重取樣核有數個樣本的延遲，因此可能少最後一幀
    expect(frames.length).toBeGreaterThanOrEqual(4);
    expect(frames.length).toBeLessThanOrEqual(5);
    expect(frames.every(([len]) => len === 1600)).toBe(true);
    expect(frames.map(([, t]) => t)).toEqual(frames.map((_, i) => i * 100));
  });

  it('重複 start 安全：不重複啟動、狀態只通知一次', async () => {
    const { source } = make();
    const states: CaptureState[] = [];
    source.onState((s) => states.push(s));
    await Promise.all([source.start({ tabId: 1 }), source.start({ tabId: 1 })]);
    await source.start({ tabId: 1 });
    expect(states).toEqual(['starting', 'capturing']);
    await source.stop();
  });

  it('stop 可重複呼叫，stop 後不再送幀', async () => {
    const h = make();
    let count = 0;
    h.source.onFrame(() => count++);
    await h.source.start({ tabId: 1 });
    h.feed(3);
    await h.source.stop();
    await h.source.stop();
    const before = count;
    h.feed(3);
    expect(count).toBe(before);
  });
});

describe('TabAudioSource 專屬行為', () => {
  it('分頁聲音接回 destination（使用者仍聽得到）並停止時釋放資源', async () => {
    const { harness, log } = makeTabHarness();
    await harness.source.start({ tabId: 7 });
    expect(log.destinationConnected).toBe(true);
    await harness.source.stop();
    expect(log.stoppedTracks).toBe(1);
    expect(log.closed).toBe(true);
  });

  it('每次 start 都重新取得 stream ID（用一次即失效）', async () => {
    const { harness, log } = makeTabHarness();
    await harness.source.start({ tabId: 1 });
    await harness.source.stop();
    await harness.source.start({ tabId: 1 });
    expect(log.streamIdCalls).toBe(2);
    await harness.source.stop();
  });

  it('取得 stream ID 失敗 → error 狀態、錯誤分類，且可重新 start', async () => {
    let fail = true;
    const states: Array<[CaptureState, string | undefined]> = [];
    const base = makeTabHarness();
    const src = new TabAudioSource({
      getStreamId: async () => {
        if (fail) throw new Error('Cannot capture a tab with an active stream.');
        return 'ok';
      },
      workletUrl: 'w.js',
      getUserMedia: async () => ({ getAudioTracks: () => [{ stop() {}, addEventListener() {} }], getTracks: () => [] }) as unknown as MediaStream,
      createAudioContext: () =>
        ({
          sampleRate: 48_000,
          state: 'running',
          destination: {},
          audioWorklet: { addModule: async () => undefined },
          createMediaStreamSource: () => new FakeNode(),
          createGain: () => new FakeGain(),
          close: async () => undefined,
        }) as unknown as AudioContext,
      createWorkletNode: () => base.node as unknown as AudioWorkletNode,
    });
    src.onState((s, d) => states.push([s, d]));
    await expect(src.start({ tabId: 1 })).rejects.toMatchObject({ kind: 'busy' });
    expect(states.at(-1)?.[0]).toBe('error');
    expect(states.at(-1)?.[1]?.startsWith('busy:')).toBe(true);
    fail = false;
    await src.start({ tabId: 1 });
    expect(src.state).toBe('capturing');
    await src.stop();
  });

  it('分頁沒有音訊軌 → no-audio', async () => {
    const { harness } = makeTabHarness({ audioTracks: 0 });
    await expect(harness.source.start({ tabId: 1 })).rejects.toMatchObject({ kind: 'no-audio' });
  });

  it('音訊軌結束（分頁關閉）→ 回到 idle 並說明原因', async () => {
    const { harness, trackListeners } = makeTabHarness();
    const states: Array<[CaptureState, string | undefined]> = [];
    harness.source.onState((s, d) => states.push([s, d]));
    await harness.source.start({ tabId: 1 });
    trackListeners.forEach((cb) => cb());
    expect(states.at(-1)?.[0]).toBe('idle');
    expect(states.at(-1)?.[1]).toContain('結束');
  });

  it('start 進行中被 stop：乾淨取消，不會殘留 capturing', async () => {
    const { harness } = makeTabHarness();
    const p = harness.source.start({ tabId: 1 });
    await harness.source.stop();
    await p;
    expect((harness.source as TabAudioSource).state).toBe('idle');
  });
});
