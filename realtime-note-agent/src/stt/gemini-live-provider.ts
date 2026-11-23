import {
  GEMINI_LIVE_AUDIO_MIME,
  GEMINI_LIVE_DEFAULT_MODEL,
  GEMINI_LIVE_ENDPOINT,
  GEMINI_LIVE_FINAL_IDLE_MS,
} from '../shared/constants';
import type { SourceLang } from '../shared/types';
import { SttProviderBase, type ReconnectOptions } from './provider-base';
import { floatToInt16, int16ToBase64, resolveLang } from './util';
import { defaultWebSocketFactory, WS_OPEN, type WebSocketFactory, type WebSocketLike } from './ws-types';

export interface GeminiLiveOptions {
  /** 由設定提供；絕不寫進日誌或錯誤訊息 */
  apiKey: string | (() => string | Promise<string>);
  model?: string;
  endpoint?: string;
  wsFactory?: WebSocketFactory;
  reconnect?: ReconnectOptions;
  /** 沒有 turnComplete 時，多久沒新文字就把累積文字當成一句 final */
  finalIdleMs?: number;
}

const QUOTA_HINT = 'Gemini 免費額度或連線數已用盡，請稍後再試，或改用本機 Whisper。';
const NO_KEY_HINT = '尚未設定 Gemini API key，請到設定頁填入。';

interface LiveMessage {
  setupComplete?: unknown;
  goAway?: unknown;
  serverContent?: {
    inputTranscription?: { text?: string };
    turnComplete?: boolean;
    generationComplete?: boolean;
  };
}

async function dataToText(data: unknown): Promise<string> {
  if (typeof data === 'string') return data;
  if (typeof Blob !== 'undefined' && data instanceof Blob) return data.text();
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
  return '';
}

/**
 * Gemini Live 轉錄（備援）。雲端會收到音訊。
 * Live API 沒有時間戳也沒有語言標記：時間用「最近送出的音訊幀 tCaptureMs」近似，語言依設定或文字系統判斷。
 */
export class GeminiLiveProvider extends SttProviderBase {
  readonly name = 'gemini-live' as const;

  private readonly opts: GeminiLiveOptions;
  private readonly wsFactory: WebSocketFactory;
  private ws: WebSocketLike | null = null;
  private connIdx = 0;
  private stopped = true;
  private fatal = false;
  private everReady = false;
  private sourceLang: SourceLang = 'auto';
  private key = '';
  // 目前累積中的一句
  private segCounter = 0;
  private acc = '';
  private segStartMs = 0;
  private lastPushedMs = 0;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private msgChain: Promise<void> = Promise.resolve();

  constructor(opts: GeminiLiveOptions) {
    super(opts.reconnect);
    this.opts = opts;
    this.wsFactory = opts.wsFactory ?? defaultWebSocketFactory;
  }

  async start(opts: { sourceLang: SourceLang }): Promise<void> {
    if (!this.stopped) return;
    this.stopped = false;
    this.fatal = false;
    this.everReady = false;
    this.attempt = 0;
    this.sourceLang = opts.sourceLang;
    this.guard.reset();
    this.acc = '';
    this.setState('connecting');
    const settled = this.beginStart();
    try {
      const k = typeof this.opts.apiKey === 'function' ? await this.opts.apiKey() : this.opts.apiKey;
      this.key = k.trim();
    } catch {
      this.key = '';
    }
    if (!this.key) {
      this.fatal = true;
      this.setState('error', NO_KEY_HINT);
      return settled;
    }
    this.connect();
    return settled;
  }

  pushAudio(pcm: Float32Array, tCaptureMs: number): void {
    this.lastPushedMs = Math.round(tCaptureMs + pcm.length / 16); // 這一幀結束的時間（16 樣本 = 1ms）
    const ws = this.ws;
    if (!ws || ws.readyState !== WS_OPEN || this.state !== 'ready') return;
    ws.send(
      JSON.stringify({
        realtimeInput: { audio: { data: int16ToBase64(floatToInt16(pcm)), mimeType: GEMINI_LIVE_AUDIO_MIME } },
      }),
    );
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.cancelReconnect();
    this.resolveStart();
    this.flushSegment(); // 還沒結束的一句當成 final 送出
    this.clearIdle();
    const ws = this.ws;
    this.ws = null;
    this.connIdx++;
    try {
      ws?.close(1000);
    } catch {
      /* ignore */
    }
    this.setState('idle');
  }

  // ── 內部 ────────────────────────────────────────────
  private redact(text: string): string {
    return this.key ? text.split(this.key).join('***') : text;
  }

  private connect(): void {
    if (this.stopped) return;
    const idx = ++this.connIdx;
    let ws: WebSocketLike;
    try {
      const base = this.opts.endpoint ?? GEMINI_LIVE_ENDPOINT;
      ws = this.wsFactory(`${base}?key=${encodeURIComponent(this.key)}`); // 網址含 key：不可印出
    } catch {
      this.handleDisconnect();
      return;
    }
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    let opened = false;

    ws.onopen = () => {
      if (idx !== this.connIdx) return;
      opened = true;
      ws.send(
        JSON.stringify({
          setup: {
            model: `models/${this.opts.model ?? GEMINI_LIVE_DEFAULT_MODEL}`,
            generationConfig: { responseModalities: ['AUDIO'] },
            systemInstruction: {
              parts: [{ text: 'You are a silent transcriber. Never speak or respond; only listen.' }],
            },
            inputAudioTranscription: {},
          },
        }),
      );
    };
    ws.onmessage = (ev) => {
      if (idx !== this.connIdx) return;
      // Live API 的訊息在瀏覽器常是 Blob（非同步解碼）→ 串成佇列維持順序
      this.msgChain = this.msgChain.then(async () => {
        if (idx !== this.connIdx) return;
        try {
          this.onLiveMessage(JSON.parse(await dataToText(ev.data)) as LiveMessage);
        } catch {
          /* 非 JSON，忽略 */
        }
      });
    };
    ws.onerror = () => {
      // 同 LocalWhisperProvider：Node 原生 WebSocket 連線被拒時只有 error 沒有 close
      if (idx !== this.connIdx || opened) return;
      this.connIdx++;
      this.ws = null;
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      if (!this.stopped && !this.fatal) this.handleDisconnect();
    };
    ws.onclose = (ev) => {
      if (idx !== this.connIdx) return;
      this.ws = null;
      this.flushSegment();
      if (this.stopped || this.fatal) return;
      const reason = this.redact(ev.reason ?? '');
      if (/quota|exhausted|429|rate.?limit|limit/i.test(reason)) {
        this.fatal = true;
        this.setState('error', QUOTA_HINT);
        return;
      }
      if (ev.code === 1008 || /api key|permission|unauthenticated|invalid/i.test(reason)) {
        this.fatal = true;
        this.setState('error', 'Gemini 拒絕連線：請檢查 API key 與所選模型是否有效。');
        return;
      }
      this.handleDisconnect();
    };
  }

  private onLiveMessage(m: LiveMessage): void {
    if (m.setupComplete !== undefined) {
      this.attempt = 0;
      this.everReady = true;
      this.setState('ready');
      return;
    }
    if (m.goAway !== undefined) {
      // 伺服器通知連線即將結束（單次連線有時間上限）：主動重連
      this.setState('degraded', 'Gemini 連線即將到期，重新連線中…');
      this.flushSegment();
      const ws = this.ws;
      this.ws = null;
      this.connIdx++;
      try {
        ws?.close(1000);
      } catch {
        /* ignore */
      }
      this.attempt = 0;
      this.connect();
      return;
    }
    const sc = m.serverContent;
    if (!sc) return;
    const text = sc.inputTranscription?.text;
    if (text) {
      if (!this.acc) this.segStartMs = this.lastPushedMs;
      this.acc += text;
      this.emitCurrent(false);
      this.clearIdle();
      this.idleTimer = setTimeout(() => this.flushSegment(), this.opts.finalIdleMs ?? GEMINI_LIVE_FINAL_IDLE_MS);
    }
    if (sc.turnComplete || sc.generationComplete) this.flushSegment();
  }

  private emitCurrent(final: boolean): void {
    const text = this.acc.trim();
    if (!text) return;
    this.emit([
      {
        segmentId: `g${this.connIdx}-${this.segCounter}`,
        text,
        lang: resolveLang(undefined, this.sourceLang, text),
        final,
        tStartMs: this.segStartMs,
        tEndMs: Math.max(this.segStartMs, this.lastPushedMs),
      },
    ]);
  }

  private flushSegment(): void {
    this.clearIdle();
    if (!this.acc.trim()) {
      this.acc = '';
      return;
    }
    this.emitCurrent(true);
    this.acc = '';
    this.segCounter++;
  }

  private clearIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private handleDisconnect(): void {
    if (this.stopped) return;
    if (this.everReady) this.setState('degraded', '與 Gemini 的連線中斷，重新連線中…');
    else this.setState('error', '無法連線到 Gemini Live，請檢查網路與 API key。');
    if (!this.scheduleReconnect(() => this.connect())) {
      this.setState('error', '多次重連 Gemini Live 失敗，請稍後再試或改用本機 Whisper。');
    }
  }
}
