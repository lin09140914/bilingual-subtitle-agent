import { LOCAL_WHISPER_STOP_TIMEOUT_MS, LOCAL_WHISPER_URL } from '../shared/constants';
import type { SourceLang } from '../shared/types';
import { SttProviderBase, type ReconnectOptions } from './provider-base';
import { WlkNormalizer } from './wlk-normalizer';
import { floatToInt16 } from './util';
import { defaultWebSocketFactory, WS_OPEN, type WebSocketFactory, type WebSocketLike } from './ws-types';

export interface LocalWhisperOptions {
  url?: string;
  wsFactory?: WebSocketFactory;
  reconnect?: ReconnectOptions;
  /** 連上後等 server 第一則 config 訊息的時間 */
  configTimeoutMs?: number;
  stopTimeoutMs?: number;
}

const OFFLINE_HINT = (url: string) =>
  `無法連線到本機 whisper-server（${url}）。請先啟動 whisper-server：執行 tools/whisper-server/start.ps1（說明見 tools/whisper-server/README.md）。`;
const NEED_PCM_INPUT =
  '本機 whisper-server 沒有以 --pcm-input 啟動，無法接收原始音訊。請改用 tools/whisper-server/start.ps1 啟動。';

/** 連 WhisperLiveKit WebSocket：送 s16le 16kHz PCM，把回傳正規化成 AsrResult。 */
export class LocalWhisperProvider extends SttProviderBase {
  readonly name = 'local-whisper' as const;

  private readonly url: string;
  private readonly wsFactory: WebSocketFactory;
  private readonly configTimeoutMs: number;
  private readonly stopTimeoutMs: number;
  private ws: WebSocketLike | null = null;
  private normalizer: WlkNormalizer | null = null;
  private connIdx = 0;
  private stopped = true;
  private fatal = false;
  private everReady = false;
  private sourceLang: SourceLang = 'auto';
  private originSet = false;
  private configTimer: ReturnType<typeof setTimeout> | null = null;
  private stopWaiter: (() => void) | null = null;
  private droppedFrames = 0;

  constructor(opts: LocalWhisperOptions = {}) {
    super(opts.reconnect);
    this.url = opts.url ?? LOCAL_WHISPER_URL;
    this.wsFactory = opts.wsFactory ?? defaultWebSocketFactory;
    this.configTimeoutMs = opts.configTimeoutMs ?? 3000;
    this.stopTimeoutMs = opts.stopTimeoutMs ?? LOCAL_WHISPER_STOP_TIMEOUT_MS;
  }

  /** 伺服器不可用或重連中而丟棄的音訊幀數 */
  get dropped(): number {
    return this.droppedFrames;
  }

  start(opts: { sourceLang: SourceLang }): Promise<void> {
    if (!this.stopped) return Promise.resolve();
    this.stopped = false;
    this.fatal = false;
    this.everReady = false;
    this.attempt = 0;
    this.sourceLang = opts.sourceLang;
    this.guard.reset();
    this.setState('connecting');
    const settled = this.beginStart();
    this.connect();
    return settled;
  }

  pushAudio(pcm: Float32Array, tCaptureMs: number): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== WS_OPEN || this.state !== 'ready' || !this.normalizer) {
      this.droppedFrames++;
      return;
    }
    if (!this.originSet) {
      this.originSet = true;
      this.normalizer.setOffset(tCaptureMs);
    }
    const bytes = floatToInt16(pcm);
    ws.send(bytes.buffer);
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.cancelReconnect();
    this.clearConfigTimer();
    this.resolveStart();
    const ws = this.ws;
    this.ws = null;
    if (ws && ws.readyState === WS_OPEN) {
      // 空的 binary frame = 音訊結束；等 server 把剩餘的 final 吐完（ready_to_stop）
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, this.stopTimeoutMs);
        this.stopWaiter = () => {
          clearTimeout(timer);
          resolve();
        };
        try {
          ws.send(new ArrayBuffer(0));
        } catch {
          resolve();
        }
      });
      this.stopWaiter = null;
      // server 沒回 ready_to_stop（逾時）也要把手上還沒確定的尾巴送出；已送過的不會重複
      this.emit(this.normalizer?.flush() ?? []);
    }
    this.connIdx++; // 讓殘留的事件失效
    try {
      ws?.close(1000);
    } catch {
      /* 已關閉 */
    }
    this.setState('idle');
  }

  /** 健康檢查：能否連上、且 server 是以 --pcm-input 啟動。不影響進行中的 session。 */
  static probe(
    url: string = LOCAL_WHISPER_URL,
    wsFactory: WebSocketFactory = defaultWebSocketFactory,
    timeoutMs = 2000,
  ): Promise<{ ok: boolean; message: string }> {
    return new Promise((resolve) => {
      let ws: WebSocketLike;
      let done = false;
      const finish = (ok: boolean, message: string) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try {
          ws?.close();
        } catch {
          /* ignore */
        }
        resolve({ ok, message });
      };
      const timer = setTimeout(() => finish(false, OFFLINE_HINT(url)), timeoutMs);
      try {
        ws = wsFactory(url);
      } catch {
        finish(false, OFFLINE_HINT(url));
        return;
      }
      ws.onerror = () => finish(false, OFFLINE_HINT(url));
      ws.onclose = () => finish(false, OFFLINE_HINT(url));
      ws.onmessage = (ev) => {
        try {
          const m = JSON.parse(String(ev.data)) as { type?: string; useAudioWorklet?: boolean };
          if (m.type !== 'config') return;
          if (m.useAudioWorklet) finish(true, 'whisper-server 運作中');
          else finish(false, NEED_PCM_INPUT);
        } catch {
          /* 忽略 */
        }
      };
    });
  }

  // ── 內部 ────────────────────────────────────────────
  private clearConfigTimer(): void {
    if (this.configTimer) clearTimeout(this.configTimer);
    this.configTimer = null;
  }

  private connect(): void {
    if (this.stopped) return;
    const idx = ++this.connIdx;
    this.originSet = false;
    this.normalizer = new WlkNormalizer({ sourceLang: this.sourceLang, segmentPrefix: `c${idx}` });

    let ws: WebSocketLike;
    try {
      const u = new URL(this.url);
      u.searchParams.set('language', this.sourceLang);
      u.searchParams.set('mode', 'full');
      ws = this.wsFactory(u.toString());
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
      this.clearConfigTimer();
      this.configTimer = setTimeout(() => {
        if (idx !== this.connIdx || this.state === 'ready') return;
        this.failFatal('whisper-server 沒有回傳設定訊息，請確認版本並以 --pcm-input 啟動（tools/whisper-server/start.ps1）。');
      }, this.configTimeoutMs);
    };
    ws.onmessage = (ev) => {
      if (idx !== this.connIdx) return;
      this.onServerMessage(ev.data);
    };
    ws.onerror = () => {
      // 瀏覽器：error 之後一定有 close，由 onclose 處理。
      // Node 原生 WebSocket：連線被拒時只有 error、不會有 close → 還沒連上就出錯時自己當成斷線處理。
      if (idx !== this.connIdx || opened) return;
      this.connIdx++; // 讓之後可能才來的 close 失效，避免重複處理
      this.clearConfigTimer();
      this.ws = null;
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      if (!this.stopped && !this.fatal) this.handleDisconnect();
    };
    ws.onclose = () => {
      if (idx !== this.connIdx) return;
      this.clearConfigTimer();
      this.ws = null;
      if (this.stopped || this.fatal) return;
      this.handleDisconnect();
    };
  }

  private onServerMessage(data: unknown): void {
    let json: unknown;
    try {
      json = JSON.parse(typeof data === 'string' ? data : new TextDecoder().decode(data as ArrayBuffer));
    } catch {
      return;
    }
    const ev = this.normalizer?.handle(json);
    if (!ev) return;
    switch (ev.kind) {
      case 'config':
        this.clearConfigTimer();
        if (!ev.useAudioWorklet) {
          this.failFatal(NEED_PCM_INPUT);
          return;
        }
        this.attempt = 0;
        this.everReady = true;
        this.setState('ready');
        return;
      case 'results':
        this.emit(ev.results);
        return;
      case 'ready_to_stop':
        // 音訊已結束：沒有句號的最後一句也要送出，不然停止時會漏掉最後一句話
        this.emit(this.normalizer?.flush() ?? []);
        this.stopWaiter?.();
        return;
      case 'error':
        // server 端 ASR 失敗：session 已被它終止，視為斷線並重連
        this.setState('degraded', `whisper-server 錯誤：${ev.message}`);
        try {
          this.ws?.close();
        } catch {
          /* ignore */
        }
        return;
      case 'ignored':
        return;
    }
  }

  private failFatal(message: string): void {
    this.fatal = true;
    this.clearConfigTimer();
    const ws = this.ws;
    this.ws = null;
    this.connIdx++;
    try {
      ws?.close();
    } catch {
      /* ignore */
    }
    this.setState('error', message);
  }

  private handleDisconnect(): void {
    if (this.stopped) return;
    // 斷線前還沒確定成句的文字不要丟掉
    this.emit(this.normalizer?.flush() ?? []);
    if (this.everReady) this.setState('degraded', '與 whisper-server 的連線中斷，重新連線中…');
    else this.setState('error', OFFLINE_HINT(this.url));
    const scheduled = this.scheduleReconnect(() => this.connect());
    if (!scheduled) this.setState('error', OFFLINE_HINT(this.url));
  }
}
