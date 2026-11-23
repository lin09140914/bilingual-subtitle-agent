import type { CaptureState } from '../shared/audio';

type StateListener = (s: CaptureState, detail?: string) => void;

const ALLOWED: Record<CaptureState, readonly CaptureState[]> = {
  idle: ['starting'],
  starting: ['capturing', 'error', 'idle'],
  capturing: ['idle', 'error'],
  error: ['starting', 'idle'],
};

/** 擷取狀態機：idle → starting → capturing → idle，任何階段可轉 error，error 可重新 starting。 */
export class CaptureStateMachine {
  private current: CaptureState = 'idle';
  private readonly listeners: StateListener[] = [];

  get state(): CaptureState {
    return this.current;
  }

  onState(cb: StateListener): void {
    this.listeners.push(cb);
  }

  /** 回傳是否真的發生轉換；不合法的轉換（含同狀態）一律忽略，讓 start/stop 可以安全重複呼叫。 */
  transition(next: CaptureState, detail?: string): boolean {
    if (!ALLOWED[this.current].includes(next)) return false;
    this.current = next;
    for (const cb of this.listeners) cb(next, detail);
    return true;
  }
}
