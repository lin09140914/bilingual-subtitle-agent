// 打真實本機 whisper-server 的測試：預設跳過。
//   $env:WLK_INTEGRATION='1'; $env:WLK_URL='ws://localhost:8001/asr'; $env:WLK_WAV='C:\path\16k-mono.wav'; $env:WLK_REF='C:\path\ref.txt'
//   npx vitest run tests/integration/whisper-live.test.ts
// 音檔需為 16kHz 單聲道 16-bit WAV；以真實時間速度送入，量測 partial / final 的實際到達時間。
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { decodeWavPcm16Mono } from '../../src/audio/mock-audio-source';
import type { SttState } from '../../src/shared/stt';
import type { AsrResult } from '../../src/shared/types';
import { LocalWhisperProvider } from '../../src/stt/local-whisper-provider';

const enabled = process.env.WLK_INTEGRATION === '1';
const url = process.env.WLK_URL ?? 'ws://localhost:8000/asr';
const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, '').split(/\s+/).filter(Boolean);

function wer(ref: string[], hyp: string[]): number {
  let prev = Array.from({ length: hyp.length + 1 }, (_, j) => j);
  for (let i = 1; i <= ref.length; i++) {
    const cur = [i];
    for (let j = 1; j <= hyp.length; j++) cur.push(Math.min((prev[j] as number) + 1, (cur[j - 1] as number) + 1, (prev[j - 1] as number) + (ref[i - 1] === hyp[j - 1] ? 0 : 1)));
    prev = cur;
  }
  return (prev[hyp.length] as number) / Math.max(1, ref.length);
}

describe.runIf(enabled)(`真實 whisper-server（${url}）`, () => {
  it(
    'LocalWhisperProvider：probe 通過、串流辨識出整段話、句子在說話途中就陸續送出',
    async () => {
      const probe = await LocalWhisperProvider.probe(url);
      expect(probe).toMatchObject({ ok: true });

      const { samples, sampleRate } = decodeWavPcm16Mono(readFileSync(process.env.WLK_WAV as string).buffer.slice(0) as ArrayBuffer);
      expect(sampleRate).toBe(16_000);
      const reference = readFileSync(process.env.WLK_REF as string, 'utf8');

      const provider = new LocalWhisperProvider({ url });
      const states: SttState[] = [];
      const results: Array<AsrResult & { wallMs: number }> = [];
      const t0 = Date.now();
      provider.onState((s) => states.push(s));
      provider.onResult((r) => results.push({ ...r, wallMs: Date.now() - t0 }));
      await provider.start({ sourceLang: 'en' });
      expect(states).toContain('ready');

      // 以真實時間速度送 100ms 幀
      const frame = 1600;
      for (let i = 0; i * frame < samples.length; i++) {
        provider.pushAudio(samples.slice(i * frame, (i + 1) * frame), i * 100);
        const wait = t0 + (i + 1) * 100 - Date.now();
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      }
      await provider.stop();

      const finals = results.filter((r) => r.final);
      const audioSec = samples.length / 16_000;
      const firstFinal = finals[0];
      const errorRate = wer(norm(reference), norm(finals.map((r) => r.text).join(' ')));
      console.log(
        JSON.stringify(
          {
            audioSec: Math.round(audioSec * 10) / 10,
            finals: finals.length,
            wer: Math.round(errorRate * 1000) / 1000,
            firstPartialWallMs: results.find((r) => !r.final)?.wallMs,
            firstFinalWallMs: firstFinal?.wallMs,
            lastFinalWallMs: finals.at(-1)?.wallMs,
          },
          null,
          2,
        ),
      );
      for (const r of finals) console.log(`  [${r.wallMs}ms] ${r.segmentId} ${r.tStartMs}-${r.tEndMs} ${r.text}`);

      expect(finals.length).toBeGreaterThanOrEqual(4); // 舊實作只會得到第一個字
      expect(errorRate).toBeLessThan(0.3);
      // 串流：第一句 final 必須在音訊播完之前就出現（不是全部累積到最後才吐）
      expect(firstFinal?.wallMs ?? Infinity).toBeLessThan(audioSec * 1000 * 0.6);
      expect(states.at(-1)).toBe('idle');
    },
    180_000,
  );
});

describe.skipIf(enabled)('真實 whisper-server 測試（已跳過）', () => {
  it('設定 WLK_INTEGRATION=1 才會執行', () => {
    expect(enabled).toBe(false);
  });
});
