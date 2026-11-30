"""離線（非串流）辨識服務：給擴充功能的「先錄後處理」模式用。

擴充功能錄完整段音訊後，一次 POST 上來（s16le、16kHz、單聲道原始 PCM），這裡用 faster-whisper
整段解碼（含語音偵測與較大的模型），以 NDJSON 一行一行串流回傳句子與進度。

為什麼不用 WhisperLiveKit 串流：2026-11-16 的實測中，同一批日文片段離線解碼比串流準，
且串流在非語音處會產生大量幻覺、確定文字落後數秒到十幾秒（見 docs/decisions.md）。

用法（在 tools/whisper-server 下）：
  .\\start-offline.ps1                       # 預設 large-v3、8002 埠
  .\\start-offline.ps1 -Model small
回傳格式（每行一個 JSON）：
  {"type":"segment","start":1.2,"end":4.8,"text":"..."}
  {"type":"progress","pos":4.8,"total":113.1}
  {"type":"done","language":"ja","segments":12,"elapsed":9.3}
  {"type":"error","message":"..."}
"""

# 注意：不要加 `from __future__ import annotations`，FastAPI 需要在執行期解析 Request 型別

import argparse
import json
import threading
import time

import numpy as np

SAMPLE_RATE = 16000
MAX_AUDIO_SEC = 4 * 3600  # 保護：超過 4 小時的音訊不處理（約 440 MB PCM）


def build_app(model_name: str, compute: str, unload_after_s: float):
    # CUDA 的 cublas 在 torch/lib 內；先匯入 torch 才找得到（WhisperLiveKit 也是這樣載入）
    import torch  # noqa: F401
    from fastapi import FastAPI, Request
    from fastapi.middleware.cors import CORSMiddleware
    from fastapi.responses import JSONResponse, StreamingResponse
    from faster_whisper import WhisperModel

    app = FastAPI()
    # 只允許擴充功能頁面呼叫（伺服器本來就只綁 localhost）
    app.add_middleware(CORSMiddleware, allow_origin_regex=r"chrome-extension://.*", allow_methods=["*"], allow_headers=["*"])

    lock = threading.Lock()  # GPU 一次只服務一個請求
    state: dict = {"model": None, "timer": None}

    def get_model():
        if state["model"] is None:
            device = "cuda" if torch.cuda.is_available() else "cpu"
            state["model"] = WhisperModel(model_name, device=device, compute_type=compute if device == "cuda" else "int8")
        return state["model"]

    def schedule_unload():
        if state["timer"]:
            state["timer"].cancel()

        def unload():
            with lock:
                state["model"] = None  # 釋放顯存給 Ollama 等其他程式
            import gc

            gc.collect()
            torch.cuda.empty_cache()

        t = threading.Timer(unload_after_s, unload)
        t.daemon = True
        t.start()
        state["timer"] = t

    @app.get("/health")
    def health():
        return {"ok": True, "model": model_name, "loaded": state["model"] is not None}

    @app.post("/transcribe")
    async def transcribe(request: Request, language: str = "auto"):
        body = bytearray()
        async for chunk in request.stream():
            body += chunk
            if len(body) > MAX_AUDIO_SEC * SAMPLE_RATE * 2:
                return JSONResponse({"type": "error", "message": "音訊太長（上限 4 小時）"}, status_code=413)
        if len(body) < SAMPLE_RATE * 2 * 0.5:
            return JSONResponse({"type": "error", "message": "音訊太短"}, status_code=400)
        audio = np.frombuffer(bytes(body[: len(body) // 2 * 2]), dtype="<i2").astype(np.float32) / 32768.0
        total = len(audio) / SAMPLE_RATE

        def gen():
            t0 = time.time()
            n = 0
            try:
                with lock:
                    if state["timer"]:
                        state["timer"].cancel()
                    model = get_model()
                    segs, info = model.transcribe(
                        audio,
                        language=None if language == "auto" else language,
                        beam_size=5,
                        condition_on_previous_text=False,  # 避免幻覺與重複向後傳染
                        # 逐字時間戳：段落的起訖改取第一個字／最後一個字，避免把前面的非語音／靜音算進這一句
                        # （實測一句話的區間曾是 18.7–64 秒，實際說話在 60 秒附近）
                        word_timestamps=True,
                        vad_filter=True,
                        # 太長的語音段切開，避免一個片段橫跨數十秒（離線測試曾出現 40 秒一段）
                        vad_parameters={"max_speech_duration_s": 20, "min_silence_duration_ms": 500},
                    )
                    for s in segs:
                        n += 1
                        words = s.words or []
                        start = words[0].start if words else s.start
                        end = words[-1].end if words else s.end
                        yield json.dumps({"type": "segment", "start": round(start, 2), "end": round(end, 2), "text": s.text.strip()}, ensure_ascii=False) + "\n"
                        yield json.dumps({"type": "progress", "pos": round(s.end, 2), "total": round(total, 2)}) + "\n"
                    yield json.dumps({"type": "done", "language": info.language, "segments": n, "elapsed": round(time.time() - t0, 1)}) + "\n"
            except Exception as e:  # noqa: BLE001 - 轉成 NDJSON 錯誤行，讓擴充功能顯示原因
                yield json.dumps({"type": "error", "message": f"{type(e).__name__}: {e}"}, ensure_ascii=False) + "\n"
            finally:
                schedule_unload()

        return StreamingResponse(gen(), media_type="application/x-ndjson")

    return app


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", default="large-v3")
    ap.add_argument("--compute", default="int8_float16", help="GPU 計算精度；int8_float16 的 large-v3 約 2.5GB")
    ap.add_argument("--host", default="localhost")
    ap.add_argument("--port", type=int, default=8002)
    ap.add_argument("--unload-after", type=float, default=300, help="閒置幾秒後釋放模型（顯存）")
    args = ap.parse_args()
    import uvicorn

    uvicorn.run(build_app(args.model, args.compute, args.unload_after), host=args.host, port=args.port, log_level="info")


if __name__ == "__main__":
    main()
