import { describe, expect, it } from 'vitest';
import { StreamingResampler } from '../../src/audio/resample';

function sine(freq: number, rate: number, seconds: number): Float32Array {
  const n = Math.round(rate * seconds);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = Math.sin((2 * Math.PI * freq * i) / rate);
  return out;
}

/** Goertzel：估計 x 在 freq 的振幅（振幅 1 的正弦波回傳約 1） */
function amplitudeAt(x: Float32Array, freq: number, rate: number): number {
  let re = 0;
  let im = 0;
  for (let i = 0; i < x.length; i++) {
    const w = (2 * Math.PI * freq * i) / rate;
    re += (x[i] as number) * Math.cos(w);
    im -= (x[i] as number) * Math.sin(w);
  }
  return (2 / x.length) * Math.hypot(re, im);
}

const trim = (x: Float32Array, n: number) => x.slice(n, x.length - n);

describe('StreamingResampler', () => {
  it('48kHz → 16kHz：長度約為 1/3，1kHz 頻率與振幅保持', () => {
    const out = new StreamingResampler(48_000, 16_000).process(sine(1000, 48_000, 1));
    expect(Math.abs(out.length - 16_000)).toBeLessThanOrEqual(20);
    const mid = trim(out, 200);
    expect(amplitudeAt(mid, 1000, 16_000)).toBeGreaterThan(0.95);
    expect(amplitudeAt(mid, 1000, 16_000)).toBeLessThan(1.05);
    expect(amplitudeAt(mid, 3000, 16_000)).toBeLessThan(0.02);
  });

  it('44.1kHz → 16kHz：長度與頻率正確', () => {
    const out = new StreamingResampler(44_100, 16_000).process(sine(440, 44_100, 1));
    expect(Math.abs(out.length - 16_000)).toBeLessThanOrEqual(20);
    const mid = trim(out, 200);
    expect(amplitudeAt(mid, 440, 16_000)).toBeGreaterThan(0.95);
  });

  it('超過輸出 Nyquist 的 10kHz 不會混疊成 6kHz', () => {
    const out = new StreamingResampler(48_000, 16_000).process(sine(10_000, 48_000, 1));
    expect(amplitudeAt(trim(out, 200), 6000, 16_000)).toBeLessThan(0.05);
  });

  it('同取樣率直接複製', () => {
    const x = sine(500, 16_000, 0.1);
    const out = new StreamingResampler(16_000, 16_000).process(x);
    expect(Array.from(out)).toEqual(Array.from(x));
  });

  it('分段餵入與一次餵入結果相同', () => {
    const x = sine(700, 48_000, 0.5);
    const whole = new StreamingResampler(48_000, 16_000).process(x);

    const r = new StreamingResampler(48_000, 16_000);
    const parts: Float32Array[] = [];
    let pos = 0;
    const sizes = [128, 1, 2048, 333, 5000, 17];
    for (let k = 0; pos < x.length; k++) {
      const size = sizes[k % sizes.length] as number;
      parts.push(r.process(x.subarray(pos, pos + size)));
      pos += size;
    }
    const total = parts.reduce((a, p) => a + p.length, 0);
    expect(total).toBe(whole.length);
    const joined = new Float32Array(total);
    let o = 0;
    for (const p of parts) {
      joined.set(p, o);
      o += p.length;
    }
    for (let i = 0; i < whole.length; i++) expect(joined[i]).toBeCloseTo(whole[i] as number, 5);
  });

  it('DC 準位保持（正規化）', () => {
    const out = new StreamingResampler(48_000, 16_000).process(new Float32Array(9600).fill(0.5));
    for (const v of trim(out, 20)) expect(v).toBeCloseTo(0.5, 3);
  });

  it('拒絕非正取樣率', () => {
    expect(() => new StreamingResampler(0, 16_000)).toThrow(RangeError);
  });
});
