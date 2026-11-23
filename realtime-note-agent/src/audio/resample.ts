// 串流重取樣：windowed-sinc（Hann 視窗）。支援任意輸入/輸出取樣率，可分段餵入，
// 分段方式不影響輸出結果。降取樣時截止頻率自動設為輸出 Nyquist，避免混疊。

function sinc(x: number): number {
  if (x === 0) return 1;
  const px = Math.PI * x;
  return Math.sin(px) / px;
}

export class StreamingResampler {
  private readonly ratio: number; // 每個輸出樣本前進多少個輸入樣本
  private readonly cutoff: number; // 相對輸入 Nyquist 的截止頻率（≤1）
  private readonly halfWidth: number; // 核半寬（輸入樣本數）
  private buf: Float32Array = new Float32Array(0);
  private base = 0; // buf[0] 對應的絕對輸入索引
  private outIndex = 0; // 已產生的輸出樣本數（用整數計數避免浮點漂移）

  constructor(
    readonly inRate: number,
    readonly outRate: number,
    zeroCrossings = 8,
  ) {
    if (!(inRate > 0) || !(outRate > 0)) throw new RangeError('取樣率必須為正數');
    this.ratio = inRate / outRate;
    this.cutoff = Math.min(1, 1 / this.ratio);
    this.halfWidth = zeroCrossings / this.cutoff;
  }

  process(input: Float32Array): Float32Array {
    if (this.inRate === this.outRate) return input.slice();

    const merged = new Float32Array(this.buf.length + input.length);
    merged.set(this.buf, 0);
    merged.set(input, this.buf.length);
    this.buf = merged;

    const end = this.base + this.buf.length; // 不含
    const out = new Float32Array(Math.ceil(input.length / this.ratio) + 2);
    let n = 0;
    for (;;) {
      const t = this.outIndex * this.ratio;
      if (t + this.halfWidth >= end) break; // 還缺後面的樣本
      const lo = Math.ceil(t - this.halfWidth);
      const hi = Math.floor(t + this.halfWidth);
      let acc = 0;
      let wsum = 0;
      for (let i = lo; i <= hi; i++) {
        const x = i - t;
        const u = x / this.halfWidth;
        const w = this.cutoff * sinc(this.cutoff * x) * 0.5 * (1 + Math.cos(Math.PI * u));
        wsum += w;
        const idx = i - this.base;
        if (idx >= 0 && idx < this.buf.length) acc += w * (this.buf[idx] as number);
      }
      out[n++] = wsum !== 0 ? acc / wsum : 0;
      this.outIndex++;
    }

    // 丟掉之後不會再用到的舊樣本
    const keepFrom = Math.max(this.base, Math.ceil(this.outIndex * this.ratio - this.halfWidth));
    if (keepFrom > this.base) {
      this.buf = this.buf.slice(keepFrom - this.base);
      this.base = keepFrom;
    }
    return out.slice(0, n);
  }

  reset(): void {
    this.buf = new Float32Array(0);
    this.base = 0;
    this.outIndex = 0;
  }
}
