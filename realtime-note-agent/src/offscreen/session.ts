import type { AudioSource, CaptureState } from '../shared/audio';
import type { Msg } from '../shared/messages';
import type { STTProvider, SttState } from '../shared/stt';
import type { SourceLang } from '../shared/types';

export interface CaptureSessionDeps {
  createSource(streamId: string): AudioSource;
  createProvider(name: STTProvider['name']): Promise<STTProvider>;
  /** 只傳文字事件；原始 PCM 絕不離開 offscreen document */
  send(msg: Msg): void;
}

export interface CaptureSessionOptions {
  sessionId: string;
  tabId: number;
  streamId: string;
  sourceLang: SourceLang;
  stt: STTProvider['name'];
}

/** 一次擷取：AudioSource →（PCM 幀，僅在此環境內）→ STTProvider →（文字）→ ASR_RESULT。 */
export class CaptureSession {
  private source: AudioSource | null = null;
  private provider: STTProvider | null = null;
  private audio: CaptureState = 'idle';
  private stt: SttState = 'idle';
  private detail: string | undefined;
  private stopped = false;

  constructor(
    private readonly deps: CaptureSessionDeps,
    private readonly opts: CaptureSessionOptions,
  ) {}

  async start(): Promise<void> {
    const { sessionId, tabId, streamId, sourceLang, stt } = this.opts;
    // stream ID 數秒後過期：先把音訊擷取起來，STT 連線與它並行
    const source = (this.source = this.deps.createSource(streamId));
    const provider = (this.provider = await this.deps.createProvider(stt));

    source.onState((s, d) => {
      this.audio = s;
      this.report(d);
      if (s === 'error') this.deps.send({ t: 'ERROR', scope: 'audio', message: d ?? '音訊擷取失敗', retryable: true });
    });
    provider.onState((s, d) => {
      this.stt = s;
      this.report(d);
      if (s === 'error') this.deps.send({ t: 'ERROR', scope: 'stt', message: d ?? '語音轉文字失敗', retryable: true });
    });
    provider.onResult((result) => {
      if (!this.stopped) this.deps.send({ t: 'ASR_RESULT', sessionId, result });
    });
    source.onFrame((pcm, t) => provider.pushAudio(pcm, t));

    const sttStarted = provider.start({ sourceLang });
    try {
      await source.start({ tabId });
    } catch (e) {
      await provider.stop().catch(() => undefined);
      throw e;
    }
    await sttStarted;
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    // 先停音訊，再讓 provider 把尾端的 final 吐完；結果仍要送出，所以 stopped 要等 provider 停完才設
    await this.source?.stop().catch(() => undefined);
    await this.provider?.stop().catch(() => undefined);
    this.stopped = true;
    this.audio = 'idle';
    this.stt = 'idle';
    this.report();
  }

  private report(detail?: string): void {
    if (detail !== undefined) this.detail = detail;
    this.deps.send({
      t: 'CAPTURE_STATUS',
      sessionId: this.opts.sessionId,
      audio: this.audio,
      stt: this.stt,
      detail: this.detail,
    });
  }
}
