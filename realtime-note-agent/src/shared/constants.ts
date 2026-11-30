// src/shared/constants.ts — 可調參數與「已查證的外部事實」。
// 外部服務的模型名稱、限制會變動，一律改這裡，不要寫死在 provider 內。
// 查證日期：2026-11-14，來源見 docs/decisions.md。

// ── 音訊 ──────────────────────────────────────────────
export const AUDIO_SAMPLE_RATE = 16_000;
/** 每幀長度（毫秒）；100ms = 1600 samples @16kHz */
export const AUDIO_FRAME_MS = 100;
export const AUDIO_FRAME_SAMPLES = (AUDIO_SAMPLE_RATE * AUDIO_FRAME_MS) / 1000;
/** 下游過慢時最多暫存的幀數（50 幀 = 5 秒），超過就丟最舊的 */
export const AUDIO_MAX_QUEUED_FRAMES = 50;
/** AudioWorklet processor 註冊名稱（需與 worklet 檔案一致） */
export const AUDIO_WORKLET_NAME = 'pcm-capture';

// ── 本機 Whisper（WhisperLiveKit）─────────────────────
export const LOCAL_WHISPER_URL = 'ws://localhost:8000/asr';
/** server 需以 `--pcm-input` 啟動，才會接受 s16le 16kHz mono PCM */
export const LOCAL_WHISPER_STOP_TIMEOUT_MS = 2_000;

// ── 離線辨識（「先錄後處理」模式）──────────────────────
/** tools/whisper-server/start-offline.ps1 啟動的服務（與即時模式的 8000 埠是不同服務） */
export const OFFLINE_WHISPER_URL = 'http://localhost:8002';
/** 錄音上限（秒）：16kHz 16-bit 單聲道約每小時 115MB，全放記憶體；超過就不再錄 */
export const OFFLINE_WHISPER_MAX_SECONDS = 4 * 3600;

// ── Gemini Live（備援）────────────────────────────────
export const GEMINI_LIVE_ENDPOINT =
  'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
/**
 * 文件列出的 Live 模型：gemini-3.8-live、gemini-3.1-flash-live-preview、
 * gemini-2.5-flash-native-audio-preview-12-2025。文件未說明哪些支援 input transcription，
 * 免費層是否可用也未證實 → 預設值待 Phase 0 實測，可由設定覆寫。
 */
export const GEMINI_LIVE_DEFAULT_MODEL = 'gemini-3.8-live';
export const GEMINI_LIVE_AUDIO_MIME = 'audio/pcm;rate=16000';
/** 一段轉錄在多久沒有新文字後視為句子結束（無 turnComplete 時的後備） */
export const GEMINI_LIVE_FINAL_IDLE_MS = 1_200;

// ── LLM（翻譯）────────────────────────────────────────
export const OLLAMA_URL = 'http://localhost:11434';
/**
 * 預設用 4b：8GB VRAM 要和 Whisper 共用。實測（2026-11-14，RTX 4060 Laptop）：
 * qwen3.5:9b 載入後佔 5.2GB，只剩約 1GB；qwen3.5:4b 約 3.3GB。兩者暖機後翻 3 句皆 < 1 秒。
 */
export const OLLAMA_DEFAULT_MODEL = 'qwen3.5:4b';
/**
 * 筆記（事後產生）預設用較大的模型：實測 4b 的日文用法與例句常有明顯錯誤（教錯「引き換えに」的助詞），
 * 9b 通順且大致正確，代價是慢很多（3 個詞約 50 秒）。沒安裝時退回 OLLAMA_DEFAULT_MODEL。
 */
export const OLLAMA_NOTES_MODEL = 'qwen3.5:9b';
/** 讓模型常駐，避免閒置後下一句又要重新載入（實測冷啟動 12–16 秒） */
export const OLLAMA_KEEP_ALIVE = '30m';
export const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com';
/**
 * 文件列出的穩定文字模型：gemini-3.8-flash、gemini-3.6-flash、gemini-3.5-flash-lite、gemini-3.1-flash-lite。
 * 文件沒有說明免費層包含哪些模型與額度（頁面只列出其他模型的限制），預設值待用真實 key 實測。
 */
export const GEMINI_TRANSLATE_DEFAULT_MODEL = 'gemini-3.5-flash-lite';

// ── 翻譯管線 ──────────────────────────────────────────
export const TRANSLATE_WINDOW_MS = 400; // 合併視窗
export const TRANSLATE_MAX_BATCH = 5; // 每批最多句數
export const TRANSLATE_CONTEXT_SIZE = 3; // 附前幾句當上下文
export const TRANSLATE_FORMAT_RETRIES = 2; // 回傳格式/長度錯誤時的重試次數
export const TRANSLATE_BACKOFF_BASE_MS = 1000;
export const TRANSLATE_BACKOFF_MAX_MS = 15_000;
export const TRANSLATE_BACKOFF_MAX_ATTEMPTS = 4;
export const TRANSLATE_CACHE_SIZE = 2000;
/** 排隊中的句子超過這個數量就放棄最舊的（只顯示原文），避免延遲無限堆積 */
export const TRANSLATE_MAX_BACKLOG = 30;
/** 額度用盡 / 設定錯誤後，多久內不再呼叫 LLM（期間只顯示原文） */
export const TRANSLATE_COOLDOWN_QUOTA_MS = 60_000;
export const TRANSLATE_COOLDOWN_CONFIG_MS = 10_000;

// ── 自動重連（指數退避）──────────────────────────────
export const STT_RECONNECT_BASE_MS = 500;
export const STT_RECONNECT_MAX_MS = 8_000;
export const STT_RECONNECT_MAX_ATTEMPTS = 8;

// ── STT Guardrail ─────────────────────────────────────
/** 最近幾句 final 內若出現相同文字就抑制 */
export const STT_GUARD_RECENT_FINALS = 3;
/** 同一短語連續重複幾次以上視為幻覺迴圈 */
export const STT_GUARD_LOOP_REPEATS = 4;
