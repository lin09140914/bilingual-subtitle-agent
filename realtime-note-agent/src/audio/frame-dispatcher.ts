import { AUDIO_MAX_QUEUED_FRAMES } from '../shared/constants';

/** 訂閱者可回傳 Promise 表示「我還在處理」；dispatcher 會等它完成才送下一幀。 */
export type FrameSubscriber = (pcm: Float32Array, tCaptureMs: number) => unknown;

interface QueuedFrame {
  pcm: Float32Array;
  t: number;
}

/**
 * 背壓：下游（訂閱者）過慢時，佇列最多保留 maxQueued 幀，超過就丟最舊的並累計 droppedFrames，
 * 不會無限堆積。訂閱者都是同步時，幀會在 push 當下同步送達。
 */
export class FrameDispatcher {
  private readonly queue: QueuedFrame[] = [];
  private readonly subscribers: FrameSubscriber[] = [];
  private draining = false;
  private dropped = 0;

  constructor(
    private readonly maxQueued = AUDIO_MAX_QUEUED_FRAMES,
    private readonly onSubscriberError?: (err: unknown) => void,
  ) {}

  get droppedFrames(): number {
    return this.dropped;
  }

  subscribe(cb: FrameSubscriber): void {
    this.subscribers.push(cb);
  }

  push(pcm: Float32Array, tCaptureMs: number): void {
    this.queue.push({ pcm, t: tCaptureMs });
    while (this.queue.length > this.maxQueued) {
      this.queue.shift();
      this.dropped++;
    }
    void this.drain();
  }

  /** 清空佇列（停止時呼叫）；保留訂閱者與累計丟幀數。 */
  clear(): void {
    this.queue.length = 0;
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.queue.length > 0) {
        const frame = this.queue.shift() as QueuedFrame;
        for (const cb of this.subscribers) {
          try {
            const r = cb(frame.pcm, frame.t);
            if (r && typeof (r as Promise<unknown>).then === 'function') await r;
          } catch (err) {
            this.onSubscriberError?.(err);
          }
        }
      }
    } finally {
      this.draining = false;
    }
  }
}
