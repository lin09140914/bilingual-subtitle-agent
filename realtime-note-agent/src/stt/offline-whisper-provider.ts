import { AUDIO_SAMPLE_RATE, OFFLINE_WHISPER_MAX_SECONDS, OFFLINE_WHISPER_URL } from '../shared/constants';
import type { AsrResult, SourceLang } from '../shared/types';
import { SttProviderBase } from './provider-base';
import { floatToInt16, resolveLang } from './util';

export interface OfflineWhisperOptions {
  url?: string;
  fetchFn?: typeof fetch;
  /** 辨識進行中，多久回報一次狀態（同時讓 service worker 不要因閒置被回收） */
  heartbeatMs?: number;
  healthTimeoutMs?: number;
}

const OFFLINE_HINT = (url: string) =>
  `無法連線到離線辨識服務（${url}）。「先錄後處理」模式需要先啟動它：執行 tools/whisper-server/start-offline.ps1（說明見 tools/whisper-server/README.md）。`;

type OfflineLine =
  | { type: 'segment'; start: number; end: number; text: string }
  | { type: 'progress'; pos: number; total: number }
  | { type: 'done'; language?: string; segments: number; elapsed: number }
  | { type: 'error'; message: string };

function parseLine(line: string): OfflineLine | null {
  try {
    const o = JSON.parse(line) as Partial<OfflineLine> & { type?: string };
    if (o.type === 'segment' && typeof o.start === 'number' && typeof o.end === 'number' && typeof o.text === 'string') return o as OfflineLine;
    if (o.type === 'progress' && typeof o.pos === 'number' && typeof o.total === 'number') return o as OfflineLine;
    if (o.type === 'done') return o as OfflineLine;
    if (o.type === 'error' && typeof o.message === 'string') return o as OfflineLine;
  } catch {
    /* 非 JSON 行：忽略 */
  }
  return null;
}

/**
 * 「先錄後處理」：錄音期間只把音訊存在記憶體；stop() 時整段 POST 給離線辨識服務
 * （tools/whisper-server/offline_server.py），再把一句一句回傳的結果以 final AsrResult 送出。
 * stop() 會一直等到辨識結束才 resolve——呼叫端（offscreen → background）因此知道「全部處理完了」。
 */
export class OfflineWhisperProvider extends SttProviderBase {
  readonly name = 'local-whisper' as const;

  private readonly url: string;
  private readonly fetchFn: typeof fetch;
  private readonly heartbeatMs: number;
  private readonly healthTimeoutMs: number;
  private chunks: Int16Array[] = [];
  private samples = 0;
  private origin: number | null = null;
  private sourceLang: SourceLang = 'auto';
  private running = false;
  private overflowWarned = false;

  constructor(opts: OfflineWhisperOptions = {}) {
    super();
    this.url = (opts.url ?? OFFLINE_WHISPER_URL).replace(/\/+$/, '');
    this.fetchFn = opts.fetchFn ?? ((...a) => fetch(...a));
    this.heartbeatMs = opts.heartbeatMs ?? 5000;
    this.healthTimeoutMs = opts.healthTimeoutMs ?? 3000;
  }

  /** 已錄下的音訊秒數 */
  get recordedSeconds(): number {
    return this.samples / AUDIO_SAMPLE_RATE;
  }

  async start(opts: { sourceLang: SourceLang }): Promise<void> {
    this.sourceLang = opts.sourceLang;
    this.chunks = [];
    this.samples = 0;
    this.origin = null;
    this.overflowWarned = false;
    this.guard.reset();
    this.running = true;
    this.setState('connecting');
    // 開始錄之前先確認服務在，免得錄了一小時才發現辨識不了
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), this.healthTimeoutMs);
      const res = await this.fetchFn(`${this.url}/health`, { signal: ctrl.signal }).finally(() => clearTimeout(timer));
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } catch {
      this.setState('error', OFFLINE_HINT(this.url));
      return;
    }
    this.setState('ready', '錄音中；按「停止」後才會辨識與翻譯');
  }

  pushAudio(pcm: Float32Array, tCaptureMs: number): void {
    if (!this.running || this.state === 'error') return;
    if (this.samples / AUDIO_SAMPLE_RATE >= OFFLINE_WHISPER_MAX_SECONDS) {
      if (!this.overflowWarned) {
        this.overflowWarned = true;
        this.setState('degraded', `已錄滿 ${OFFLINE_WHISPER_MAX_SECONDS / 3600} 小時上限，之後的音訊不再錄。`);
      }
      return;
    }
    if (this.origin === null) this.origin = tCaptureMs;
    this.chunks.push(floatToInt16(pcm));
    this.samples += pcm.length;
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    const chunks = this.chunks;
    const total = this.recordedSeconds;
    this.chunks = [];
    this.samples = 0;
    if (this.state === 'error' || chunks.length === 0 || total < 0.5) {
      this.setState('idle');
      return;
    }
    await this.transcribe(chunks, total);
    this.setState('idle');
  }

  private async transcribe(chunks: Int16Array[], totalSec: number): Promise<void> {
    let pct = 0;
    const report = () => this.setState('ready', `辨識中 ${pct}%（共 ${Math.round(totalSec)} 秒音訊）`);
    report();
    const beat = setInterval(report, this.heartbeatMs);
    const origin = this.origin ?? 0;
    let n = 0;
    let gotDone = false;
    try {
      const body = new Blob(chunks as BlobPart[]);
      const res = await this.fetchFn(`${this.url}/transcribe?language=${encodeURIComponent(this.sourceLang)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body,
      });
      if (!res.ok || !res.body) {
        let detail = `HTTP ${res.status}`;
        try {
          detail += ` ${(await res.text()).slice(0, 200)}`;
        } catch {
          /* 沒有內容 */
        }
        throw new Error(detail);
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      const handle = (line: string): void => {
        const l = parseLine(line);
        if (!l) return;
        if (l.type === 'segment') {
          const text = l.text.trim();
          if (!text) return;
          const r: AsrResult = {
            segmentId: `o-${n++}`,
            text,
            lang: resolveLang(undefined, this.sourceLang, text),
            final: true,
            tStartMs: Math.round(origin + l.start * 1000),
            tEndMs: Math.round(origin + l.end * 1000),
          };
          this.emit([r]);
        } else if (l.type === 'progress') {
          pct = l.total > 0 ? Math.min(99, Math.round((l.pos / l.total) * 100)) : pct;
        } else if (l.type === 'done') {
          gotDone = true;
        } else if (l.type === 'error') {
          throw new Error(l.message);
        }
      };
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let i: number;
        while ((i = buf.indexOf('\n')) >= 0) {
          handle(buf.slice(0, i));
          buf = buf.slice(i + 1);
        }
      }
      if (buf.trim()) handle(buf);
      if (!gotDone) throw new Error('離線辨識服務在回傳完整結果前中斷了連線。');
      this.setState('ready', n === 0 ? '辨識完成，但沒有辨識到任何語音。' : `辨識完成，共 ${n} 句。`);
    } catch (e) {
      this.setState('error', `離線辨識失敗：${e instanceof Error ? e.message : String(e)}（已辨識 ${n} 句）`);
    } finally {
      clearInterval(beat);
    }
  }
}
