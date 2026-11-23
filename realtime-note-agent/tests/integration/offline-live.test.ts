// 真實離線辨識服務的整合測試（預設跳過）。
//   先啟動：tools/whisper-server/start-offline.ps1
//   執行：  OFFLINE_INTEGRATION=1 OFFLINE_PCM=<s16le 16kHz 單聲道原始檔> npx vitest run tests/integration/offline-live.test.ts
// OFFLINE_URL 可改服務網址（預設 http://localhost:8002）。
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { OfflineWhisperProvider } from '../../src/stt/offline-whisper-provider';
import type { AsrResult } from '../../src/shared/types';

const enabled = process.env.OFFLINE_INTEGRATION === '1' && !!process.env.OFFLINE_PCM;

describe.skipIf(!enabled)('OfflineWhisperProvider × 真實離線辨識服務', () => {
  it('整段錄音 → 停止時辨識 → 逐句 final，時間遞增、沒有空句', async () => {
    const pcm = readFileSync(process.env.OFFLINE_PCM as string);
    const samples = new Int16Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.byteLength / 2));
    const p = new OfflineWhisperProvider({ url: process.env.OFFLINE_URL ?? 'http://localhost:8002' });
    const results: AsrResult[] = [];
    const states: string[] = [];
    p.onResult((r) => results.push(r));
    p.onState((s, d) => states.push(`${s}${d ? `:${d}` : ''}`));

    await p.start({ sourceLang: 'ja' });
    expect(states.some((s) => s.startsWith('error'))).toBe(false);

    // 以 100ms 一幀送入（不需要真實時間：離線模式只是在存音訊）
    const FRAME = 1600;
    for (let i = 0; i + FRAME <= samples.length; i += FRAME) {
      const f = new Float32Array(FRAME);
      for (let j = 0; j < FRAME; j++) f[j] = (samples[i + j] as number) / 32768;
      p.pushAudio(f, (i / 16000) * 1000);
    }
    const t0 = Date.now();
    await p.stop();
    console.log(`離線辨識耗時 ${((Date.now() - t0) / 1000).toFixed(1)} 秒，${results.length} 句，音訊 ${(samples.length / 16000).toFixed(0)} 秒`);
    for (const r of results) console.log(`${(r.tStartMs / 1000).toFixed(1)}-${(r.tEndMs / 1000).toFixed(1)}  ${r.text}`);

    expect(states.some((s) => s.startsWith('error'))).toBe(false);
    expect(results.length).toBeGreaterThan(0);
    expect(results.every((r) => r.final && r.text.trim().length > 0 && r.tEndMs >= r.tStartMs)).toBe(true);
    for (let i = 1; i < results.length; i++) {
      expect((results[i] as AsrResult).tStartMs).toBeGreaterThanOrEqual((results[i - 1] as AsrResult).tStartMs);
    }
    expect(results.some((r) => r.text.includes('ご視聴'))).toBe(false); // 串流實測的幻覺：離線不應出現
  }, 300_000);
});
