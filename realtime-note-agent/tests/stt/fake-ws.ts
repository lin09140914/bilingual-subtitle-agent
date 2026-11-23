import type { WebSocketLike } from '../../src/stt/ws-types';

/** 測試用假 WebSocket：由測試扮演 server（open / serverSend / serverClose）。 */
export class FakeWs implements WebSocketLike {
  binaryType = 'blob';
  readyState = 0;
  sent: unknown[] = [];
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  /** 每次 client 呼叫 send 都會通知（讓測試腳本化 server 回應） */
  onSend: ((data: unknown) => void) | null = null;

  constructor(readonly url: string) {}

  send(data: string | ArrayBufferLike | ArrayBufferView): void {
    this.sent.push(data);
    this.onSend?.(data);
  }

  close(code = 1000, reason = ''): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }

  // ── 扮演 server ──
  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }
  serverSend(obj: unknown): void {
    this.onmessage?.({ data: JSON.stringify(obj) });
  }
  serverClose(code = 1006, reason = ''): void {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

export class FakeWsServer {
  sockets: FakeWs[] = [];
  /** 新連線建立後的腳本；預設不做事（連線卡在 connecting） */
  script: (ws: FakeWs) => void = () => undefined;

  factory = (url: string): FakeWs => {
    const ws = new FakeWs(url);
    this.sockets.push(ws);
    queueMicrotask(() => this.script(ws));
    return ws;
  };

  get last(): FakeWs {
    return this.sockets[this.sockets.length - 1] as FakeWs;
  }
}

/** WhisperLiveKit 正常行為：連上 → config(useAudioWorklet) ；收到空 frame → ready_to_stop */
export function wlkScript(useAudioWorklet = true): (ws: FakeWs) => void {
  return (ws) => {
    ws.onSend = (data) => {
      if (data instanceof ArrayBuffer && data.byteLength === 0) ws.serverSend({ type: 'ready_to_stop' });
    };
    ws.open();
    ws.serverSend({ type: 'config', useAudioWorklet, mode: 'full' });
  };
}

/** Gemini Live 正常行為：收到 setup → setupComplete */
export function geminiScript(): (ws: FakeWs) => void {
  return (ws) => {
    ws.onSend = (data) => {
      if (typeof data === 'string' && 'setup' in (JSON.parse(data) as object)) ws.serverSend({ setupComplete: {} });
    };
    ws.open();
  };
}
