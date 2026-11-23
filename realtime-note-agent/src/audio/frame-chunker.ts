import { AUDIO_FRAME_MS, AUDIO_FRAME_SAMPLES } from '../shared/constants';

export interface AudioFrame {
  pcm: Float32Array;
  /** 相對擷取開始的毫秒數；由樣本數推算，不受計時器抖動影響 */
  tCaptureMs: number;
}

/** 把任意長度的 16kHz 樣本流切成固定長度的幀。不足一幀的尾巴留到下次。 */
export class FrameChunker {
  private pending = new Float32Array(0);
  private frameIndex = 0;

  constructor(
    private readonly frameSamples = AUDIO_FRAME_SAMPLES,
    private readonly frameMs = AUDIO_FRAME_MS,
  ) {
    if (!Number.isInteger(frameSamples) || frameSamples <= 0) throw new RangeError('frameSamples 必須為正整數');
  }

  push(samples: Float32Array): AudioFrame[] {
    if (samples.length === 0) return [];
    const merged = new Float32Array(this.pending.length + samples.length);
    merged.set(this.pending, 0);
    merged.set(samples, this.pending.length);

    const frames: AudioFrame[] = [];
    let offset = 0;
    while (merged.length - offset >= this.frameSamples) {
      frames.push({
        pcm: merged.slice(offset, offset + this.frameSamples),
        tCaptureMs: this.frameIndex * this.frameMs,
      });
      this.frameIndex++;
      offset += this.frameSamples;
    }
    this.pending = merged.slice(offset);
    return frames;
  }

  reset(): void {
    this.pending = new Float32Array(0);
    this.frameIndex = 0;
  }
}
