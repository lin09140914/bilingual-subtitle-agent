// AudioWorklet processor：把輸入各聲道平均成單聲道，每累積 2048 個樣本（原生取樣率）就丟回主執行緒。
// 重取樣與切幀在主執行緒做（src/audio/resample.ts、frame-chunker.ts），以便單元測試。
// 注意：此檔跑在 AudioWorkletGlobalScope，不能 import 其他模組。
const BLOCK = 2048;

class PcmCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = new Float32Array(BLOCK);
    this.len = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (input && input.length > 0) {
      const n = input[0].length;
      const channels = input.length;
      for (let i = 0; i < n; i++) {
        let s = 0;
        for (let c = 0; c < channels; c++) s += input[c][i];
        this.buf[this.len++] = s / channels;
        if (this.len === BLOCK) {
          this.port.postMessage(this.buf, [this.buf.buffer]);
          this.buf = new Float32Array(BLOCK);
          this.len = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor('pcm-capture', PcmCaptureProcessor);
