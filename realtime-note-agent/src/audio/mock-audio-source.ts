import type { AudioSource, CaptureState } from '../shared/audio';
import { AUDIO_FRAME_MS, AUDIO_FRAME_SAMPLES } from '../shared/constants';
import { CaptureStateMachine } from './capture-state';
import { FrameChunker } from './frame-chunker';
import { FrameDispatcher, type FrameSubscriber } from './frame-dispatcher';

export interface MockAudioSourceOptions {
  /** 以多快的節奏吐幀（毫秒）；0 表示不自動吐，由測試呼叫 pumpFrames */
  intervalMs?: number;
}

/** 重播一段 16kHz mono 樣本（例如解碼後的 sample-en.wav），與真實實作共用 AudioSource 介面。 */
export class MockAudioSource implements AudioSource {
  private readonly sm = new CaptureStateMachine();
  private readonly dispatcher = new FrameDispatcher();
  private chunker = new FrameChunker();
  private cursor = 0;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly samples16k: Float32Array,
    private readonly opts: MockAudioSourceOptions = {},
  ) {}

  onFrame(cb: FrameSubscriber): void {
    this.dispatcher.subscribe(cb);
  }

  onState(cb: (s: CaptureState, detail?: string) => void): void {
    this.sm.onState(cb);
  }

  async start(_opts: { tabId: number }): Promise<void> {
    void _opts;
    if (this.sm.state === 'capturing' || this.sm.state === 'starting') return;
    this.sm.transition('starting');
    this.chunker = new FrameChunker();
    this.cursor = 0;
    this.sm.transition('capturing');
    const interval = this.opts.intervalMs ?? AUDIO_FRAME_MS;
    if (interval > 0) this.timer = setInterval(() => this.pumpFrames(1), interval);
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.dispatcher.clear();
    this.sm.transition('idle');
  }

  /** 依序吐出 n 幀；播完後不再吐。回傳實際吐出的幀數。 */
  pumpFrames(n: number): number {
    if (this.sm.state !== 'capturing') return 0;
    let emitted = 0;
    for (let i = 0; i < n && this.cursor < this.samples16k.length; i++) {
      const slice = this.samples16k.subarray(this.cursor, this.cursor + AUDIO_FRAME_SAMPLES);
      this.cursor += AUDIO_FRAME_SAMPLES;
      const padded = new Float32Array(AUDIO_FRAME_SAMPLES);
      padded.set(slice);
      for (const f of this.chunker.push(padded)) {
        this.dispatcher.push(f.pcm, f.tCaptureMs);
        emitted++;
      }
    }
    return emitted;
  }
}

/** 解碼 16-bit PCM、單聲道的 WAV（fixtures 用，採樣率需已是 16kHz）。 */
export function decodeWavPcm16Mono(buf: ArrayBuffer): { samples: Float32Array; sampleRate: number } {
  const dv = new DataView(buf);
  const tag = (o: number) => String.fromCharCode(dv.getUint8(o), dv.getUint8(o + 1), dv.getUint8(o + 2), dv.getUint8(o + 3));
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('不是 WAV 檔');
  let pos = 12;
  let sampleRate = 0;
  let channels = 0;
  let bits = 0;
  while (pos + 8 <= dv.byteLength) {
    const id = tag(pos);
    const size = dv.getUint32(pos + 4, true);
    if (id === 'fmt ') {
      channels = dv.getUint16(pos + 10, true);
      sampleRate = dv.getUint32(pos + 12, true);
      bits = dv.getUint16(pos + 22, true);
    } else if (id === 'data') {
      if (channels !== 1 || bits !== 16) throw new Error('僅支援 16-bit 單聲道 PCM WAV');
      const n = Math.floor(Math.min(size, dv.byteLength - pos - 8) / 2);
      const samples = new Float32Array(n);
      for (let i = 0; i < n; i++) samples[i] = dv.getInt16(pos + 8 + i * 2, true) / 32768;
      return { samples, sampleRate };
    }
    pos += 8 + size + (size % 2);
  }
  throw new Error('WAV 缺少 data 區塊');
}
