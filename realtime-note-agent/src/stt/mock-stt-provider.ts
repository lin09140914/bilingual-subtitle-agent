import type { SttState } from '../shared/stt';
import type { AsrResult, SourceLang } from '../shared/types';
import { SttProviderBase } from './provider-base';

/** fixtures/asr-events.sample.json 的事件格式：result 與 state 擇一。 */
export interface MockSttEvent {
  /** 相對於 start() 的毫秒數 */
  atMs: number;
  result?: AsrResult;
  state?: SttState;
  detail?: string;
}

/**
 * 重播事件 fixture（partial→final、重複/幻覺行、斷線事件…）。
 * 與真實 provider 一樣經過 SttGuardrail，所以 fixture 裡的垃圾行同樣會被過濾。
 */
export class MockSttProvider extends SttProviderBase {
  readonly name = 'mock' as const;
  private timers: Array<ReturnType<typeof setTimeout>> = [];
  private running = false;
  /** pushAudio 收到的幀數（測試可確認有被呼叫） */
  pushedFrames = 0;

  constructor(private readonly events: readonly MockSttEvent[]) {
    super();
  }

  async start(_opts: { sourceLang: SourceLang }): Promise<void> {
    void _opts;
    if (this.running) return;
    this.running = true;
    this.guard.reset();
    this.setState('connecting');
    this.setState('ready');
    for (const ev of this.events) {
      this.timers.push(
        setTimeout(() => {
          if (!this.running) return;
          if (ev.state) this.setState(ev.state, ev.detail);
          if (ev.result) this.emit([ev.result]);
        }, ev.atMs),
      );
    }
  }

  pushAudio(_pcm: Float32Array, _tCaptureMs: number): void {
    void _pcm;
    void _tCaptureMs;
    this.pushedFrames++;
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    this.timers.forEach(clearTimeout);
    this.timers = [];
    this.setState('idle');
  }
}
