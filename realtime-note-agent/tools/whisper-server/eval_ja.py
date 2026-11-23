"""日文 Whisper 離線比較：模型 × 語言設定（自動偵測 / 固定日文）。

用途：在 fixtures/ja-eval/ 的片段上，比較不同設定的「語言偵測」與「轉寫結果」，
並產生並排文字檔給人逐段判讀。**這是離線整段解碼，不是串流**；串流行為仍以 WhisperLiveKit 實測為準。

重要：沒有人工校對的參考文字時，無法算準確的錯誤率。YouTube 自動字幕本身就是 ASR 輸出，
只能當「另一個辨識器的意見」，不能當標準答案。所以本腳本的客觀指標是：
  - 自動偵測時，各 30 秒視窗被判成日文的比例（語言誤判）
  - 輸出是否為空、是否含大量非日文字元
  - （若有人工校對的同名 .txt）CER

用法（在 tools/whisper-server 下，用 venv 的 python）：
  .venv\\Scripts\\python.exe -X utf8 eval_ja.py --clip "..\\..\\fixtures\\ja-eval\\0001.mp3" --models small large-v3
"""

from __future__ import annotations

import argparse
import json
import re
import time
from pathlib import Path

import av
import numpy as np

SR = 16000


def load_audio(path: Path) -> np.ndarray:
    """用 PyAV 解成 16kHz 單聲道 float32（不需要 ffmpeg 執行檔）。"""
    container = av.open(str(path))
    resampler = av.AudioResampler(format="flt", layout="mono", rate=SR)
    chunks: list[np.ndarray] = []
    for frame in container.decode(audio=0):
        for out in resampler.resample(frame):
            chunks.append(out.to_ndarray().reshape(-1))
    for out in resampler.resample(None):
        chunks.append(out.to_ndarray().reshape(-1))
    return np.concatenate(chunks).astype(np.float32)


def normalize_ja(text: str) -> str:
    """CER 用：去掉標點、空白、括號註記（[音楽] 之類）。"""
    text = re.sub(r"\[[^\]]*\]", "", text)
    return re.sub(r"[\s、。，．,.！？!?「」『』（）()…・~〜ー-]", "", text)


def cer(ref: str, hyp: str) -> float:
    r, h = normalize_ja(ref), normalize_ja(hyp)
    if not r:
        return float("nan")
    prev = list(range(len(h) + 1))
    for i, rc in enumerate(r, 1):
        cur = [i]
        for j, hc in enumerate(h, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (rc != hc)))
        prev = cur
    return prev[-1] / len(r)


def ja_ratio(text: str) -> float:
    letters = [c for c in text if c.isalpha()]
    if not letters:
        return 0.0
    ja = [c for c in letters if "぀" <= c <= "ヿ" or "一" <= c <= "鿿"]
    return len(ja) / len(letters)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--clip", required=True, type=Path)
    ap.add_argument("--start", type=float, default=0.0, help="從第幾秒開始")
    ap.add_argument("--dur", type=float, default=0.0, help="取幾秒（0 = 到結尾）")
    ap.add_argument("--models", nargs="+", default=["small"])
    ap.add_argument("--langs", nargs="+", default=["auto", "ja"])
    ap.add_argument("--beam", type=int, default=5)
    ap.add_argument("--window", type=float, default=30.0, help="語言偵測視窗（秒）")
    ap.add_argument("--compute", default="float16")
    ap.add_argument("--out", type=Path, default=None)
    args = ap.parse_args()

    # CUDA 的 cublas 在 torch/lib 內；先匯入 torch 才找得到（WhisperLiveKit 也是這樣載入）
    import torch  # noqa: F401
    from faster_whisper import WhisperModel

    audio = load_audio(args.clip)
    s = int(args.start * SR)
    e = len(audio) if args.dur <= 0 else min(len(audio), s + int(args.dur * SR))
    audio = audio[s:e]
    total = len(audio) / SR
    print(f"片段 {args.clip.name}: 取 {args.start:.0f}s 起 {total:.0f}s")

    ref_path = args.clip.with_suffix(".txt")
    ref = None
    if ref_path.exists():
        ref = "\n".join(l for l in ref_path.read_text(encoding="utf-8").splitlines() if not l.startswith("#"))

    results: list[dict] = []
    for model_name in args.models:
        t0 = time.time()
        model = WhisperModel(model_name, device="cuda", compute_type=args.compute)
        print(f"\n=== 模型 {model_name}（載入 {time.time() - t0:.1f}s）===")

        # 1) 逐視窗語言偵測（模擬「每段都可能被判錯語言」）
        win = int(args.window * SR)
        det = []
        for i in range(0, len(audio), win):
            seg = audio[i : i + win]
            if len(seg) < SR * 5:
                continue
            _, info = model.transcribe(seg, language=None, beam_size=1, without_timestamps=True, max_new_tokens=1)
            det.append((i / SR + args.start, info.language, info.language_probability))
        ja_n = sum(1 for _, l, _ in det if l == "ja")
        print(f"語言偵測：{ja_n}/{len(det)} 個 {args.window:.0f}s 視窗判為 ja")
        print("  " + " ".join(f"{t:.0f}s:{l}({p:.2f})" for t, l, p in det))

        for lang in args.langs:
            t1 = time.time()
            segs, info = model.transcribe(
                audio,
                language=None if lang == "auto" else lang,
                beam_size=args.beam,
                condition_on_previous_text=False,
                vad_filter=True,
            )
            lines = [(x.start + args.start, x.end + args.start, x.text.strip()) for x in segs]
            elapsed = time.time() - t1
            text = "".join(t for _, _, t in lines)
            row = {
                "model": model_name,
                "lang": lang,
                "beam": args.beam,
                "detected": info.language,
                "detected_prob": round(info.language_probability, 3),
                "segments": len(lines),
                "chars": len(normalize_ja(text)),
                "ja_ratio": round(ja_ratio(text), 3),
                "rtf": round(elapsed / total, 3),
                "cer_vs_ref": None if ref is None else round(cer(ref, text), 3),
                "windows_ja": f"{ja_n}/{len(det)}",
                "lines": lines,
            }
            results.append(row)
            print(
                f"[{model_name} lang={lang} beam={args.beam}] 偵測={info.language}({info.language_probability:.2f}) "
                f"句數={len(lines)} 字數={row['chars']} 日文字元比={row['ja_ratio']} RTF={row['rtf']}"
                + (f" CER={row['cer_vs_ref']}" if ref is not None else "")
            )
        del model

    out = args.out or Path("results") / f"{args.clip.stem[:30]}.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(results, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"\n已寫入 {out}")


if __name__ == "__main__":
    main()
