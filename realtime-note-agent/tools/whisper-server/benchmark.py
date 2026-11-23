"""量測本機 whisper-server 的延遲、WER/CER 與 VRAM。

用法（需 server 已用 --pcm-input 啟動）：
  .venv\\Scripts\\python.exe benchmark.py ..\\..\\fixtures\\sample-en.wav ..\\..\\fixtures\\sample-en.txt --lang en
  .venv\\Scripts\\python.exe benchmark.py ..\\..\\fixtures\\sample-ja.wav ..\\..\\fixtures\\sample-ja.txt --lang ja

音檔需為 16kHz、單聲道、16-bit WAV；參考轉錄為人工校對的純文字。
英文算 WER（以字為單位）；日文/中文算 CER（以字元為單位）。
以真實時間速度送音訊，所以「延遲」是使用者實際會感受到的延遲。
"""
import argparse
import asyncio
import json
import re
import subprocess
import threading
import time
import wave

import websockets


def read_wav(path):
    with wave.open(path, "rb") as w:
        if (w.getframerate(), w.getnchannels(), w.getsampwidth()) != (16000, 1, 2):
            raise SystemExit("音檔必須是 16kHz、單聲道、16-bit PCM WAV")
        return w.readframes(w.getnframes())


def parse_hms(s):
    m = re.fullmatch(r"(\d+):(\d{2}):(\d{2})(?:\.(\d+))?", s or "")
    if not m:
        return 0.0
    return int(m[1]) * 3600 + int(m[2]) * 60 + int(m[3]) + (float("0." + m[4]) if m[4] else 0.0)


def tokens(text, unit):
    text = re.sub(r"[^\w\s]", "", text.lower())
    return text.split() if unit == "word" else [c for c in text if not c.isspace()]


def edit_distance(a, b):
    prev = list(range(len(b) + 1))
    for i, x in enumerate(a, 1):
        cur = [i]
        for j, y in enumerate(b, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (x != y)))
        prev = cur
    return prev[-1]


class VramSampler(threading.Thread):
    def __init__(self):
        super().__init__(daemon=True)
        self.peak_mib = 0
        self.stop_flag = threading.Event()

    def run(self):
        while not self.stop_flag.is_set():
            try:
                out = subprocess.check_output(
                    ["nvidia-smi", "--query-gpu=memory.used", "--format=csv,noheader,nounits"], text=True
                )
                self.peak_mib = max(self.peak_mib, int(out.strip().splitlines()[0]))
            except Exception:
                return
            self.stop_flag.wait(1.0)


async def run(args):
    pcm = read_wav(args.wav)
    chunk_bytes = int(16000 * args.chunk_ms / 1000) * 2
    audio_seconds = len(pcm) / 2 / 16000
    url = f"{args.url}?language={args.lang}&mode=full"

    sampler = VramSampler()
    sampler.start()
    # 真實 server 的 lines 不是「確定後穩定的整句」：連續說話時整段話是同一行、文字只會往後長。
    # 所以不能用「新增行數」算延遲/文字，改成：
    #   - 文字：取最後一則訊息所有非靜音行的 text 串起來（+ 還沒確定的 buffer）
    #   - 延遲：每次「已確定文字的結束時間」往前推進，記錄 (現在 - 該結束時間) = 確定文字落後音訊多少秒
    lags = []
    committed_end = 0.0
    last_speech_text, last_buffer = "", ""
    first_partial = None
    t0 = None

    async with websockets.connect(url, max_size=None) as ws:
        cfg = json.loads(await ws.recv())
        if cfg.get("type") != "config" or not cfg.get("useAudioWorklet"):
            raise SystemExit("server 沒有以 --pcm-input 啟動")

        async def sender():
            nonlocal t0
            t0 = time.monotonic()
            for i in range(0, len(pcm), chunk_bytes):
                await ws.send(pcm[i : i + chunk_bytes])
                target = t0 + (i + chunk_bytes) / 2 / 16000
                await asyncio.sleep(max(0, target - time.monotonic()))
            await ws.send(b"")  # 音訊結束
            return time.monotonic()

        send_task = asyncio.create_task(sender())
        end_sent_at = None
        async for raw in ws:
            now = time.monotonic() - (t0 or time.monotonic())
            msg = json.loads(raw)
            if msg.get("type") == "ready_to_stop":
                break
            if "lines" not in msg:
                continue
            if first_partial is None and (msg.get("buffer_transcription") or msg["lines"]):
                first_partial = now
            speech = [l for l in msg["lines"] if l.get("speaker") != -2 and (l.get("text") or "").strip()]
            if speech:
                end = parse_hms(speech[-1].get("end"))
                if end > committed_end:
                    lags.append(max(0.0, now - end))
                    committed_end = end
            last_speech_text = " ".join(l["text"].strip() for l in speech)
            last_buffer = (msg.get("buffer_transcription") or "").strip()
        end_sent_at = await send_task
        tail_drain = time.monotonic() - end_sent_at

    sampler.stop_flag.set()
    unit = "word" if args.lang == "en" else "char"
    hyp_text = (last_speech_text + " " + last_buffer).strip()
    hyp = tokens(hyp_text, unit)
    if args.ref:
        ref = tokens(open(args.ref, encoding="utf-8").read(), unit)
        error_rate = edit_distance(ref, hyp) / max(1, len(ref))
    else:
        error_rate = None  # 沒有人工校對的參考文字，不算錯誤率

    lags.sort()
    pct = lambda p: round(lags[min(len(lags) - 1, int(p * len(lags)))], 2) if lags else None
    result = {
        "file": args.wav,
        "lang": args.lang,
        "audio_seconds": round(audio_seconds, 1),
        "metric": "WER" if unit == "word" else "CER",
        "error_rate": None if error_rate is None else round(error_rate, 4),
        "first_text_latency_s": None if first_partial is None else round(first_partial, 2),
        "commit_lag_s": {"p50": pct(0.5), "p95": pct(0.95), "max": round(max(lags), 2) if lags else None},
        "tail_drain_s": round(tail_drain, 2),
        "vram_peak_mib": sampler.peak_mib or None,
        "commit_updates": len(lags),
        "hypothesis": hyp_text,
    }
    print(json.dumps(result, ensure_ascii=False, indent=2))
    if args.out:
        with open(args.out, "w", encoding="utf-8") as f:
            json.dump(result, f, ensure_ascii=False, indent=2)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("wav")
    ap.add_argument("ref", nargs="?", default=None, help="人工校對的參考文字；省略則不算錯誤率")
    ap.add_argument("--lang", default="en", choices=["en", "ja", "zh"])
    ap.add_argument("--url", default="ws://localhost:8000/asr")
    ap.add_argument("--chunk-ms", type=int, default=100)
    ap.add_argument("--out")
    asyncio.run(run(ap.parse_args()))
