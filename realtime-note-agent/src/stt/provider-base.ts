import {
  STT_RECONNECT_BASE_MS,
  STT_RECONNECT_MAX_ATTEMPTS,
  STT_RECONNECT_MAX_MS,
} from '../shared/constants';
import type { STTProvider, SttState } from '../shared/stt';
import type { AsrResult, SourceLang } from '../shared/types';
import { SttGuardrail } from './guardrail';
import { backoffDelay } from './util';

export interface ReconnectOptions {
  baseMs?: number;
  maxMs?: number;
  maxAttempts?: number;
  random?: () => number;
}

/** provider 共用：回呼註冊、狀態通知、guardrail 過濾、指數退避重連排程。 */
export abstract class SttProviderBase implements STTProvider {
  abstract readonly name: STTProvider['name'];
  abstract start(opts: { sourceLang: SourceLang }): Promise<void>;
  abstract pushAudio(pcm: Float32Array, tCaptureMs: number): void;
  abstract stop(): Promise<void>;

  protected state: SttState = 'idle';
  protected readonly guard = new SttGuardrail();
  protected attempt = 0;
  private readonly resultCbs: Array<(r: AsrResult) => void> = [];
  private readonly stateCbs: Array<(s: SttState, detail?: string) => void> = [];
  private settleStart: (() => void) | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly reconnectOpts: ReconnectOptions = {}) {}

  onResult(cb: (r: AsrResult) => void): void {
    this.resultCbs.push(cb);
  }

  onState(cb: (s: SttState, detail?: string) => void): void {
    this.stateCbs.push(cb);
  }

  protected setState(s: SttState, detail?: string): void {
    this.state = s;
    for (const cb of this.stateCbs) cb(s, detail);
    if (s === 'ready' || s === 'error') this.resolveStart();
  }

  protected emit(results: AsrResult[]): void {
    for (const r of results) {
      const passed = this.guard.filter(r);
      if (!passed) continue;
      for (const cb of this.resultCbs) cb(passed);
    }
  }

  /** start() 的 Promise 在第一次進入 ready 或 error 時結束（不 reject，狀態改由 onState 回報）。 */
  protected beginStart(): Promise<void> {
    this.resolveStart();
    return new Promise<void>((resolve) => {
      this.settleStart = resolve;
    });
  }

  protected resolveStart(): void {
    const f = this.settleStart;
    this.settleStart = null;
    f?.();
  }

  /** 排定下一次重連；已超過最大次數回傳 false。 */
  protected scheduleReconnect(connect: () => void): boolean {
    const max = this.reconnectOpts.maxAttempts ?? STT_RECONNECT_MAX_ATTEMPTS;
    this.attempt++;
    if (this.attempt > max) return false;
    const delay = backoffDelay(
      this.attempt - 1,
      this.reconnectOpts.baseMs ?? STT_RECONNECT_BASE_MS,
      this.reconnectOpts.maxMs ?? STT_RECONNECT_MAX_MS,
      this.reconnectOpts.random,
    );
    this.reconnectTimer = setTimeout(connect, delay);
    return true;
  }

  protected cancelReconnect(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }
}
