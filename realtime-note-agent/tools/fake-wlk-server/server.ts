// 假的 WhisperLiveKit 伺服器：說同樣的 /asr 協定，但不做辨識，只回報「聽到多少秒、音量如何」。
// 用途：Phase 0-b 時不依賴 GPU/模型，驗證「分頁音訊 → offscreen → WebSocket」整條線真的有聲音流進來。
//
//   npm run fake-server                # 預設 ws://localhost:8000/asr（與真的 whisper-server 同埠，二選一啟動）
//   PORT=8001 npm run fake-server
//
// 以 Node 的原生 TypeScript 支援執行（不要在這個檔案用 enum 等需要轉譯的語法）。
import { pathToFileURL } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';

export interface FakeWlkOptions {
  port?: number;
  host?: string;
  /** false 時模擬沒有以 --pcm-input 啟動的 server */
  useAudioWorklet?: boolean;
  /** 每累積幾秒音訊就「確定」一行 */
  lineSeconds?: number;
}

export interface FakeWlk {
  port: number;
  stats: { connections: number; bytes: number };
  close(): Promise<void>;
}

const BYTES_PER_SECOND = 16_000 * 2; // s16le mono 16kHz

const hms = (sec: number) => {
  const s = Math.floor(sec);
  return `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};

export async function startFakeWlkServer(opts: FakeWlkOptions = {}): Promise<FakeWlk> {
  const lineSeconds = opts.lineSeconds ?? 2;
  const stats = { connections: 0, bytes: 0 };
  const wss = new WebSocketServer({ port: opts.port ?? 8000, host: opts.host ?? 'localhost', path: '/asr' });
  await new Promise<void>((resolve, reject) => {
    wss.once('listening', resolve);
    wss.once('error', reject);
  });

  wss.on('connection', (ws: WebSocket) => {
    stats.connections++;
    const lines: Array<{ speaker: number; text: string; start: string; end: string; detected_language: string }> = [];
    let totalBytes = 0;
    let bufBytes = 0; // 目前尚未確定成一行的音訊
    let bufSumSq = 0;
    let lastUpdateBytes = 0;
    let committedSec = 0;

    const send = (buffer: string) =>
      ws.send(
        JSON.stringify({ status: 'active_transcription', lines, buffer_transcription: buffer, buffer_diarization: '' }),
      );

    const commit = (endSec: number) => {
      const samples = bufBytes / 2;
      const rms = samples > 0 ? Math.sqrt(bufSumSq / samples) : 0;
      lines.push({
        speaker: 1,
        text: `[fake server] heard audio ${committedSec.toFixed(1)}-${endSec.toFixed(1)}s, level: ${rms < 0.001 ? 'SILENT' : 'audible'} (rms ${rms.toFixed(3)}).`,
        start: hms(committedSec),
        end: hms(endSec),
        detected_language: 'en',
      });
      committedSec = endSec;
      bufBytes = 0;
      bufSumSq = 0;
    };

    ws.send(JSON.stringify({ type: 'config', useAudioWorklet: opts.useAudioWorklet ?? true, mode: 'full' }));

    ws.on('message', (data: Buffer, isBinary: boolean) => {
      if (!isBinary) return;
      if (data.length === 0) {
        // 音訊結束：把剩下的吐完
        if (bufBytes > 0) commit(totalBytes / BYTES_PER_SECOND);
        send('');
        ws.send(JSON.stringify({ type: 'ready_to_stop' }));
        ws.close(1000);
        return;
      }
      stats.bytes += data.length;
      totalBytes += data.length;
      bufBytes += data.length;
      for (let i = 0; i + 1 < data.length; i += 2) {
        const v = data.readInt16LE(i) / 32768;
        bufSumSq += v * v;
      }
      if (bufBytes >= lineSeconds * BYTES_PER_SECOND) {
        commit(totalBytes / BYTES_PER_SECOND);
        send('');
        lastUpdateBytes = totalBytes;
      } else if (totalBytes - lastUpdateBytes >= BYTES_PER_SECOND / 2) {
        send(`（收音中… ${(totalBytes / BYTES_PER_SECOND).toFixed(1)}s）`);
        lastUpdateBytes = totalBytes;
      }
    });
  });

  const address = wss.address();
  const port = typeof address === 'object' && address ? address.port : (opts.port ?? 8000);
  return {
    port,
    stats,
    close: () =>
      new Promise<void>((resolve) => {
        for (const c of wss.clients) c.terminate();
        wss.close(() => resolve());
      }),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 8000);
  const s = await startFakeWlkServer({ port });
  console.log(`fake-wlk-server 已啟動：ws://localhost:${s.port}/asr（不做辨識，只回報收到的音訊秒數與音量；Ctrl+C 結束）`);
}
