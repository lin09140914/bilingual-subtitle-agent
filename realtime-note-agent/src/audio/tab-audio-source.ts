import type { AudioSource, CaptureState } from '../shared/audio';
import {
  AUDIO_FRAME_MS,
  AUDIO_MAX_QUEUED_FRAMES,
  AUDIO_SAMPLE_RATE,
  AUDIO_WORKLET_NAME,
} from '../shared/constants';
import { CaptureStateMachine } from './capture-state';
import { CaptureError, classifyCaptureError, formatCaptureDetail } from './errors';
import { FrameChunker } from './frame-chunker';
import { FrameDispatcher, type FrameSubscriber } from './frame-dispatcher';
import { StreamingResampler } from './resample';

export interface TabAudioSourceDeps {
  /**
   * 取得 tabCapture stream ID。`chrome.tabCapture.getMediaStreamId` 只能在 service worker（或擴充頁面）呼叫，
   * offscreen document 需透過 runtime 訊息向 background 要，所以這裡用注入的方式，由膠水層決定怎麼取。
   * stream ID 只能用一次、幾秒後過期，因此 start() 每次都會重新取得。
   */
  getStreamId(tabId: number): Promise<string>;
  /** AudioWorklet 模組網址（Vite：`new URL('./worklet/pcm-capture.worklet.js', import.meta.url)`） */
  workletUrl: string | URL;
  getUserMedia?(constraints: MediaStreamConstraints): Promise<MediaStream>;
  createAudioContext?(): AudioContext;
  createWorkletNode?(ctx: AudioContext): AudioWorkletNode;
  frameMs?: number;
  maxQueuedFrames?: number;
}

interface Resources {
  stream?: MediaStream;
  ctx?: AudioContext;
  source?: MediaStreamAudioSourceNode;
  node?: AudioWorkletNode;
  mute?: GainNode;
}

function release(res: Resources): void {
  if (res.node) res.node.port.onmessage = null;
  for (const n of [res.node, res.source, res.mute]) {
    try {
      n?.disconnect();
    } catch {
      /* 已斷開 */
    }
  }
  res.stream?.getTracks().forEach((t) => t.stop());
  void res.ctx?.close().catch(() => undefined);
}

/**
 * 真實音訊來源（跑在 offscreen document）：
 * tabCapture stream → AudioContext →（a）destination（使用者照常聽見）
 *                               →（b）AudioWorklet 取原始樣本 → 重取樣 16kHz → 100ms 幀 → 背壓佇列 → onFrame
 * 原始 PCM 只在此 document 內流動，不經過 runtime 訊息。
 */
export class TabAudioSource implements AudioSource {
  private readonly sm = new CaptureStateMachine();
  private readonly dispatcher: FrameDispatcher;
  private readonly frameMs: number;
  private resources: Resources | null = null;
  private startPromise: Promise<void> | null = null;
  /** 每次 start/stop 遞增；用來讓進行中的 start 發現自己已被取消 */
  private generation = 0;

  constructor(private readonly deps: TabAudioSourceDeps) {
    this.frameMs = deps.frameMs ?? AUDIO_FRAME_MS;
    this.dispatcher = new FrameDispatcher(deps.maxQueuedFrames ?? AUDIO_MAX_QUEUED_FRAMES);
  }

  get droppedFrames(): number {
    return this.dispatcher.droppedFrames;
  }

  get state(): CaptureState {
    return this.sm.state;
  }

  onFrame(cb: FrameSubscriber): void {
    this.dispatcher.subscribe(cb);
  }

  onState(cb: (s: CaptureState, detail?: string) => void): void {
    this.sm.onState(cb);
  }

  start(opts: { tabId: number }): Promise<void> {
    if (this.startPromise) return this.startPromise; // 重複點擊：共用同一次啟動
    if (this.sm.state === 'capturing') return Promise.resolve();
    const p = this.doStart(opts.tabId).finally(() => {
      if (this.startPromise === p) this.startPromise = null;
    });
    this.startPromise = p;
    return p;
  }

  async stop(): Promise<void> {
    this.generation++;
    this.teardown();
    this.sm.transition('idle');
  }

  private teardown(): void {
    const res = this.resources;
    this.resources = null;
    if (res) release(res);
    this.dispatcher.clear();
  }

  private async doStart(tabId: number): Promise<void> {
    const token = ++this.generation;
    const cancelled = () => token !== this.generation;
    this.sm.transition('starting');
    const res: Resources = {};
    try {
      const streamId = await this.deps.getStreamId(tabId);
      if (cancelled()) return;

      const getUserMedia =
        this.deps.getUserMedia ?? ((c: MediaStreamConstraints) => navigator.mediaDevices.getUserMedia(c));
      // Chrome 專屬的 tab 擷取條件，不在 lib.dom 型別內
      const constraints = {
        audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
        video: false,
      } as unknown as MediaStreamConstraints;
      res.stream = await getUserMedia(constraints);
      if (cancelled()) {
        release(res);
        return;
      }
      const track = res.stream.getAudioTracks()[0];
      if (!track) throw new CaptureError('no-audio');

      const ctx = (res.ctx = this.deps.createAudioContext?.() ?? new AudioContext());
      await ctx.audioWorklet.addModule(String(this.deps.workletUrl));
      res.source = ctx.createMediaStreamSource(res.stream);
      res.node =
        this.deps.createWorkletNode?.(ctx) ??
        new AudioWorkletNode(ctx, AUDIO_WORKLET_NAME, {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [1],
        });
      res.mute = ctx.createGain();
      res.mute.gain.value = 0;

      // 擷取後分頁聲音預設會被靜音 → 必須接回 destination，使用者才聽得到
      res.source.connect(ctx.destination);
      // worklet 經過音量 0 的 gain 接到 destination，確保它一定被拉動處理，又不會重複出聲
      res.source.connect(res.node);
      res.node.connect(res.mute);
      res.mute.connect(ctx.destination);

      const resampler = new StreamingResampler(ctx.sampleRate, AUDIO_SAMPLE_RATE);
      const chunker = new FrameChunker(undefined, this.frameMs);
      res.node.port.onmessage = (ev: MessageEvent) => {
        const mono = ev.data as Float32Array;
        for (const f of chunker.push(resampler.process(mono))) {
          this.dispatcher.push(f.pcm, f.tCaptureMs);
        }
      };

      track.addEventListener('ended', () => {
        if (this.resources !== res) return;
        this.generation++;
        this.teardown();
        this.sm.transition('idle', '分頁音訊已結束（分頁關閉或擷取被中止）');
      });

      if (ctx.state === 'suspended') await ctx.resume();
      if (cancelled()) {
        release(res);
        return;
      }
      this.resources = res;
      this.sm.transition('capturing');
    } catch (e) {
      release(res);
      const ce = classifyCaptureError(e);
      if (!cancelled()) this.sm.transition('error', formatCaptureDetail(ce));
      throw ce;
    }
  }
}
