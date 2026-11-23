import type { VideoClockWireSample } from '../shared/types';

/** 回報器只依賴 <video> 的這幾個屬性，方便用假物件測試。 */
export interface VideoLike extends EventTarget {
  currentTime: number;
  paused: boolean;
  ended: boolean;
  playbackRate: number;
  /** HTMLMediaElement.readyState：>= 3 才算能持續播放，否則視為緩衝中 */
  readyState: number;
}

export interface VideoClockReporterDeps {
  /** 挑出要回報的那支影片（沒有就回傳 null） */
  findVideo(): VideoLike | null;
  send(samples: VideoClockWireSample[]): void;
  now(): number;
  intervalMs?: number;
}

const EVENTS = ['pause', 'play', 'playing', 'waiting', 'ratechange', 'seeked', 'ended'] as const;

/**
 * 影片時鐘回報器：每 intervalMs 回報一次，另外在 pause/play/緩衝/倍速變化/拖曳進度條當下立刻補一點，
 * 讓內插的誤差只會出現在兩個事件之間。拖曳進度條（seeked）與更換影片元素的第一點標記 `jump`。
 * 沒有影片的頁面不會送任何東西。
 */
export class VideoClockReporter {
  private video: VideoLike | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly onEvent = (ev: Event) => this.report(ev.type === 'seeked');

  constructor(private readonly deps: VideoClockReporterDeps) {}

  start(): void {
    if (this.timer) return;
    this.report(false);
    this.timer = setInterval(() => this.report(false), this.deps.intervalMs ?? 1000);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.detach();
  }

  private detach(): void {
    if (!this.video) return;
    for (const e of EVENTS) this.video.removeEventListener(e, this.onEvent);
    this.video = null;
  }

  private report(jump: boolean): void {
    const found = this.deps.findVideo();
    let isJump = jump;
    if (found !== this.video) {
      // 換了一支影片（例如 YouTube 切到下一支）：重新掛事件，第一點視為不連續
      this.detach();
      if (found) {
        for (const e of EVENTS) found.addEventListener(e, this.onEvent);
        this.video = found;
        isJump = true;
      }
    }
    if (!found) return;
    const playing = !found.paused && !found.ended && found.readyState >= 3;
    this.deps.send([
      {
        epochMs: this.deps.now(),
        videoTimeSec: found.currentTime,
        rate: playing ? found.playbackRate : 0,
        ...(isJump ? { jump: true } : {}),
      },
    ]);
  }
}

/** 挑主要影片：優先「正在播放」，其次畫面面積最大；沒有可用影片回傳 null。 */
export function pickMainVideo(videos: ArrayLike<HTMLVideoElement>): HTMLVideoElement | null {
  let best: HTMLVideoElement | null = null;
  let bestScore = -1;
  for (const v of Array.from(videos)) {
    if (v.readyState < 1) continue; // 還沒載入中繼資料
    const area = v.clientWidth * v.clientHeight;
    const score = (v.paused ? 0 : 1e9) + area;
    if (score > bestScore) {
      best = v;
      bestScore = score;
    }
  }
  return best;
}
