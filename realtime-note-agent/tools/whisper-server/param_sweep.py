"""逐一以不同 WhisperLiveKit 參數啟動測試伺服器（預設 8001 埠，不動 8000），
對 fixtures/ja-eval/wav/*.wav 以真實時間速度串流，彙整延遲與文字。

用法（在 tools/whisper-server 下）：
  .venv\\Scripts\\python.exe -X utf8 param_sweep.py --model small --clips c0001 kiss
結果寫到 fixtures/ja-eval/results/sweep-<model>.json（git 忽略）。
"""

from __future__ import annotations

import argparse
import json
import socket
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).parent
WAV = HERE / ".." / ".." / "fixtures" / "ja-eval" / "wav"
OUT = HERE / ".." / ".." / "fixtures" / "ja-eval" / "results"
HALLU = ("視聴", "ご視聴", "字幕")

CONFIGS: dict[str, list[str]] = {
    "baseline": [],
    "beams1": ["--beams", "1"],
    "min-chunk-1.0": ["--min-chunk-size", "1.0"],
    "vac-chunk-0.5": ["--vac-chunk-size", "0.5"],
    "trim-segment": ["--buffer_trimming", "segment"],
    "init-prompt-ja": ["--init-prompt", "こんにちは。今日は天気がいいですね。そうですね。"],
}


def port_open(port: int) -> bool:
    with socket.socket() as s:
        s.settimeout(0.5)
        return s.connect_ex(("127.0.0.1", port)) == 0


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", default="small")
    ap.add_argument("--clips", nargs="+", default=["c0001", "kiss"])
    ap.add_argument("--port", type=int, default=8001)
    ap.add_argument("--only", nargs="*", default=None, help="只跑這些設定名稱")
    args = ap.parse_args()

    OUT.mkdir(parents=True, exist_ok=True)
    wlk = HERE / ".venv" / "Scripts" / "wlk.exe"
    py = HERE / ".venv" / "Scripts" / "python.exe"
    results = []
    for name, extra in CONFIGS.items():
        if args.only and name not in args.only:
            continue
        print(f"\n##### {name} {extra}", flush=True)
        log = open(OUT / f"sweep-{args.model}-{name}.server.log", "w", encoding="utf-8")
        srv = subprocess.Popen(
            [str(wlk), "serve", "--model", args.model, "--lan", "ja", "--host", "localhost", "--port", str(args.port),
             "--backend", "faster-whisper", "--backend-policy", "localagreement", "--pcm-input", *extra],
            stdout=log, stderr=subprocess.STDOUT,
        )
        try:
            t0 = time.time()
            while not port_open(args.port):
                if srv.poll() is not None or time.time() - t0 > 180:
                    raise RuntimeError("伺服器沒有起來，見 server.log")
                time.sleep(1)
            time.sleep(2)
            for clip in args.clips:
                out = OUT / f"sweep-{args.model}-{name}-{clip}.json"
                p = subprocess.run(
                    [str(py), "-X", "utf8", str(HERE / "benchmark.py"), str(WAV / f"{clip}.wav"), "--lang", "ja",
                     "--url", f"ws://localhost:{args.port}/asr", "--out", str(out)],
                    capture_output=True, text=True, encoding="utf-8",
                )
                if p.returncode != 0:
                    print("  失敗：", p.stderr[-300:], flush=True)
                    continue
                d = json.loads(out.read_text(encoding="utf-8"))
                hyp = d["hypothesis"]
                row = {
                    "config": name, "clip": clip,
                    "first_s": d["first_text_latency_s"], **d["commit_lag_s"],
                    "tail_s": d["tail_drain_s"], "chars": len(hyp),
                    "hallu": sum(hyp.count(h) for h in HALLU[:1]),
                    "text": hyp,
                }
                results.append(row)
                print(f"  {clip}: 首字 {row['first_s']}s  落後 p50 {row['p50']} p95 {row['p95']} max {row['max']}  "
                      f"結尾排空 {row['tail_s']}s  字數 {row['chars']}  幻覺「視聴」{row['hallu']} 次", flush=True)
        finally:
            subprocess.run(["taskkill", "/PID", str(srv.pid), "/T", "/F"], capture_output=True)
            log.close()
            time.sleep(3)
        (OUT / f"sweep-{args.model}.json").write_text(json.dumps(results, ensure_ascii=False, indent=1), encoding="utf-8")
    print("\n全部完成", flush=True)


if __name__ == "__main__":
    sys.exit(main())
