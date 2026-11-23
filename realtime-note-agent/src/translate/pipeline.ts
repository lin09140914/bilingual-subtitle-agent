import { isAbortError, LLMError, TranslationFormatError } from '../llm/errors';
import {
  TRANSLATE_BACKOFF_BASE_MS,
  TRANSLATE_BACKOFF_MAX_ATTEMPTS,
  TRANSLATE_BACKOFF_MAX_MS,
  TRANSLATE_CACHE_SIZE,
  TRANSLATE_CONTEXT_SIZE,
  TRANSLATE_COOLDOWN_CONFIG_MS,
  TRANSLATE_COOLDOWN_QUOTA_MS,
  TRANSLATE_FORMAT_RETRIES,
  TRANSLATE_MAX_BACKLOG,
  TRANSLATE_MAX_BATCH,
  TRANSLATE_WINDOW_MS,
} from '../shared/constants';
import type { LLMProvider, LLMRequest } from '../shared/llm';
import type { AsrResult, Lang, Segment } from '../shared/types';
import { TranslationCache } from './cache';
import { parseTranslations } from './parse';
import { buildJsonSchema, buildSystemPrompt, buildUserPayload } from './prompt';

export interface TranslationMetric {
  segmentId: string;
  /** final 送進管線 → 譯文寫回的毫秒數 */
  latencyMs: number;
  cached: boolean;
  batchSize: number;
}

export interface TranslationErrorInfo {
  message: string;
  /** 使用者什麼都不改、等一下可能就會好 */
  retryable: boolean;
}

export interface TranslationPipelineOptions {
  provider: LLMProvider;
  sessionId: string;
  targetLang: Lang;
  /** 快取鍵用的模型識別；預設為 provider.name */
  modelKey?: string;
  windowMs?: number;
  maxBatch?: number;
  contextSize?: number;
  formatRetries?: number;
  /** 兩次 LLM 呼叫之間的最短間隔（限流用；本機 Ollama 用 0） */
  minIntervalMs?: number;
  backoff?: { baseMs?: number; maxMs?: number; maxAttempts?: number; random?: () => number };
  maxBacklog?: number;
  cacheSize?: number;
  cooldownQuotaMs?: number;
  cooldownConfigMs?: number;
  onUpdate(segments: Segment[]): void;
  onError?(e: TranslationErrorInfo): void;
  onMetric?(m: TranslationMetric): void;
  now?(): number;
}

interface QueueItem {
  id: string;
  text: string;
  lang: Lang;
  submittedAt: number;
}

/**
 * 翻譯管線（只吃 final）：
 * - 合併視窗：第一句進來後等 windowMs，或累積到 maxBatch 句就送出；每批附前 contextSize 句當上下文
 * - 回傳必須是「長度與順序和輸入一致」的 JSON 陣列，否則重試（再失敗就逐句翻）
 * - 快取（模型 + 語言對 + 原文）；429 用指數退避；額度用盡/設定錯誤進入冷卻期（只顯示原文）
 * - 亂序保護：譯文回來時若該句已被修正（同 segmentId 文字不同）就丟棄，不覆蓋較新的狀態
 * - 失敗只影響該批，不阻塞後續句子；排隊過多時放棄最舊的
 */
export class TranslationPipeline {
  private readonly segments = new Map<string, Segment>();
  private readonly order: string[] = [];
  private readonly queue: QueueItem[] = [];
  private readonly cache: TranslationCache;
  private readonly dirty = new Set<string>();
  private readonly errorLog = new Map<string, number>();
  private readonly latencies: number[] = [];
  private readonly abort = new AbortController();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private isRunning = false;
  private runningPromise: Promise<void> | null = null;
  private flushScheduled = false;
  private stopped = false;
  private breakerUntil = 0;
  private lastCallAt = -Infinity;

  private readonly windowMs: number;
  private readonly maxBatch: number;
  private readonly contextSize: number;
  private readonly formatRetries: number;
  private readonly minIntervalMs: number;
  private readonly maxBacklog: number;
  private readonly cooldownQuotaMs: number;
  private readonly cooldownConfigMs: number;
  private readonly modelKey: string;
  private readonly now: () => number;

  constructor(private readonly o: TranslationPipelineOptions) {
    this.windowMs = o.windowMs ?? TRANSLATE_WINDOW_MS;
    this.maxBatch = o.maxBatch ?? TRANSLATE_MAX_BATCH;
    this.contextSize = o.contextSize ?? TRANSLATE_CONTEXT_SIZE;
    this.formatRetries = o.formatRetries ?? TRANSLATE_FORMAT_RETRIES;
    this.minIntervalMs = o.minIntervalMs ?? 0;
    this.maxBacklog = o.maxBacklog ?? TRANSLATE_MAX_BACKLOG;
    this.cooldownQuotaMs = o.cooldownQuotaMs ?? TRANSLATE_COOLDOWN_QUOTA_MS;
    this.cooldownConfigMs = o.cooldownConfigMs ?? TRANSLATE_COOLDOWN_CONFIG_MS;
    this.modelKey = o.modelKey ?? o.provider.name;
    this.now = o.now ?? (() => Date.now());
    this.cache = new TranslationCache(o.cacheSize ?? TRANSLATE_CACHE_SIZE);
  }

  /** 預熱模型（Ollama 冷啟動要 12–16 秒）。不需要等它完成。 */
  async start(): Promise<void> {
    const p = this.o.provider as LLMProvider & { warmup?: (signal?: AbortSignal) => Promise<void> };
    await p.warmup?.(this.abort.signal).catch(() => undefined);
  }

  /** 送入一句語音辨識結果；只處理 final，partial 一律忽略。 */
  submit(r: AsrResult): void {
    if (this.stopped || !r.final) return;
    const text = r.text.trim();
    if (!text) return;

    const prev = this.segments.get(r.segmentId);
    if (prev && prev.text === text) return; // 重複送入同一句
    // 同一個 segmentId 文字被修正：重置譯文，之後回來的舊譯文會因文字不符被丟棄
    const seg: Segment = {
      id: r.segmentId,
      sessionId: this.o.sessionId,
      tStartMs: r.tStartMs,
      tEndMs: r.tEndMs,
      text,
      lang: r.lang,
      translations: {},
      status: 'pending',
    };
    this.segments.set(seg.id, seg);
    if (!this.order.includes(seg.id)) this.order.push(seg.id);
    const stale = this.queue.findIndex((q) => q.id === seg.id);
    if (stale >= 0) this.queue.splice(stale, 1);

    const submittedAt = this.now();
    const { targetLang } = this.o;

    if (r.lang === targetLang) {
      // 本來就是目標語言，不需要翻譯
      seg.translations[targetLang] = text;
      seg.status = 'done';
      this.markDirty(seg.id);
      return;
    }
    const cached = this.cache.get(TranslationCache.key(this.modelKey, r.lang, targetLang, text));
    if (cached !== undefined) {
      seg.translations[targetLang] = cached;
      seg.status = 'done';
      this.o.onMetric?.({ segmentId: seg.id, latencyMs: 0, cached: true, batchSize: 0 });
      this.markDirty(seg.id);
      return;
    }
    if (this.now() < this.breakerUntil) {
      seg.status = 'failed'; // 冷卻期：只顯示原文
      this.markDirty(seg.id);
      return;
    }

    this.queue.push({ id: seg.id, text, lang: r.lang, submittedAt });
    while (this.queue.length > this.maxBacklog) {
      // 翻譯跟不上說話速度：放棄最舊的，讓字幕不要越拖越久
      const dropped = this.queue.shift() as QueueItem;
      this.failItems([dropped]);
      this.report('翻譯跟不上，部分句子只顯示原文。', true);
    }
    this.markDirty(seg.id);

    if (this.queue.length >= this.maxBatch) this.kick();
    else this.schedule();
  }

  /** 把排隊中的句子立刻送出並等它們完成（結束擷取前呼叫），最多等 timeoutMs。 */
  async flush(timeoutMs = 3000): Promise<void> {
    if (this.queue.length > 0 && !this.stopped) this.kick();
    const p = this.runningPromise;
    if (!p) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([p, new Promise<void>((resolve) => (timer = setTimeout(resolve, timeoutMs)))]);
    clearTimeout(timer);
  }

  stop(): void {
    this.stopped = true;
    this.abort.abort();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.queue.length = 0;
  }

  /** 目前所有句子（含譯文與狀態），依時間排序。 */
  getSegments(): Segment[] {
    return [...this.segments.values()].sort((a, b) => a.tStartMs - b.tStartMs).map(clone);
  }

  /** final → 譯文寫回的延遲統計（不含快取命中與同語言略過）。 */
  getLatencyStats(): { count: number; p50: number | undefined; p95: number | undefined } {
    const s = [...this.latencies].sort((a, b) => a - b);
    const pct = (p: number) => (s.length ? s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)] : undefined);
    return { count: s.length, p50: pct(0.5), p95: pct(0.95) };
  }

  // ── 排程 ────────────────────────────────────────────
  private schedule(): void {
    if (this.timer || this.isRunning || this.stopped) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.kick();
    }, this.windowMs);
  }

  private kick(): void {
    if (this.isRunning || this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.isRunning = true;
    this.runningPromise = this.loop();
  }

  private async loop(): Promise<void> {
    try {
      while (!this.stopped && this.queue.length > 0) {
        if (this.now() < this.breakerUntil) {
          this.failItems(this.queue.splice(0));
          break;
        }
        await this.processBatch(this.queue.splice(0, this.maxBatch));
      }
    } finally {
      // 在 finally 內同步清旗標：之後才進來的 submit 不會被誤判為「還在跑」而卡住
      this.isRunning = false;
      this.runningPromise = null;
      if (this.queue.length > 0 && !this.stopped) this.schedule();
    }
  }

  private async processBatch(batch: QueueItem[]): Promise<void> {
    // 排隊期間若被修正過或狀態已變，就不翻了
    const live = batch.filter((it) => {
      const s = this.segments.get(it.id);
      return s !== undefined && s.text === it.text && s.status === 'pending';
    });
    if (live.length === 0) return;
    try {
      const context = this.contextFor((live[0] as QueueItem).id);
      const texts = await this.translate(live, context);
      this.apply(live, texts);
    } catch (e) {
      this.onFailure(e, live);
    }
  }

  private contextFor(firstId: string): string[] {
    const idx = this.order.indexOf(firstId);
    return this.order
      .slice(Math.max(0, idx - this.contextSize), Math.max(0, idx))
      .map((id) => this.segments.get(id)?.text ?? '')
      .filter(Boolean);
  }

  // ── 呼叫 LLM ───────────────────────────────────────
  /** 格式錯誤重試；仍失敗時多句改逐句翻。回傳 null 表示該句翻不出來。 */
  private async translate(items: QueueItem[], context: string[]): Promise<Array<string | null>> {
    for (let attempt = 0; attempt <= this.formatRetries; attempt++) {
      try {
        const req: Omit<LLMRequest, 'signal'> = {
          system: buildSystemPrompt(this.o.targetLang, items.length, attempt > 0),
          user: buildUserPayload(
            items.map((i) => i.text),
            context,
            items.map((i) => i.lang),
            this.o.targetLang,
          ),
          jsonSchema: buildJsonSchema(items.length),
        };
        const resp = await this.callProvider(req);
        return parseTranslations(resp.text, items.length);
      } catch (e) {
        if (e instanceof TranslationFormatError) continue;
        throw e;
      }
    }
    if (items.length > 1) {
      const out: Array<string | null> = [];
      for (const it of items) {
        const [r] = await this.translate([it], context);
        out.push(r ?? null);
      }
      return out;
    }
    return [null];
  }

  /** 單次 LLM 呼叫：限流間隔 + 429/5xx 的指數退避。 */
  private async callProvider(req: Omit<LLMRequest, 'signal'>) {
    const b = this.o.backoff ?? {};
    const maxAttempts = b.maxAttempts ?? TRANSLATE_BACKOFF_MAX_ATTEMPTS;
    for (let attempt = 0; ; attempt++) {
      const wait = this.lastCallAt + this.minIntervalMs - this.now();
      if (wait > 0) await this.sleep(wait);
      if (this.stopped) throw new LLMError('aborted', '已停止');
      try {
        this.lastCallAt = this.now();
        return await this.o.provider.generate({ ...req, signal: this.abort.signal });
      } catch (e) {
        if (e instanceof TranslationFormatError) throw e;
        if (isAbortError(e) || (e instanceof LLMError && e.kind === 'aborted')) throw new LLMError('aborted', '已停止');
        const err = e instanceof LLMError ? e : new LLMError('server', e instanceof Error ? e.message : String(e));
        if (err.transient && attempt < maxAttempts) {
          const base = b.baseMs ?? TRANSLATE_BACKOFF_BASE_MS;
          const max = b.maxMs ?? TRANSLATE_BACKOFF_MAX_MS;
          const jitter = 1 + 0.25 * (b.random ?? Math.random)();
          await this.sleep(err.retryAfterMs ?? Math.round(Math.min(max, base * 2 ** attempt) * jitter));
          continue;
        }
        throw err;
      }
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const t = setTimeout(resolve, ms);
      this.abort.signal.addEventListener(
        'abort',
        () => {
          clearTimeout(t);
          resolve();
        },
        { once: true },
      );
    });
  }

  // ── 結果與錯誤 ─────────────────────────────────────
  private apply(items: QueueItem[], texts: Array<string | null>): void {
    const { targetLang } = this.o;
    items.forEach((it, i) => {
      const seg = this.segments.get(it.id);
      // 亂序保護：該句在等待期間被修正，這份譯文已過期，不可蓋掉較新的狀態
      if (!seg || seg.text !== it.text) return;
      const t = texts[i];
      if (t === null || t === undefined) {
        seg.status = 'failed';
      } else {
        seg.translations[targetLang] = t;
        seg.status = 'done';
        if (t) this.cache.set(TranslationCache.key(this.modelKey, it.lang, targetLang, it.text), t);
        const latencyMs = this.now() - it.submittedAt;
        this.latencies.push(latencyMs);
        this.o.onMetric?.({ segmentId: it.id, latencyMs, cached: false, batchSize: items.length });
      }
      this.markDirty(it.id);
    });
  }

  private failItems(items: QueueItem[]): void {
    for (const it of items) {
      const seg = this.segments.get(it.id);
      if (seg && seg.text === it.text && seg.status === 'pending') {
        seg.status = 'failed';
        this.markDirty(it.id);
      }
    }
  }

  private onFailure(e: unknown, items: QueueItem[]): void {
    if (e instanceof LLMError && e.kind === 'aborted') return;
    const err = e instanceof LLMError ? e : new LLMError('server', e instanceof Error ? e.message : String(e));
    this.failItems(items);
    // 額度用盡 / 重試仍失敗：久一點再試；設定錯誤：短暫冷卻，避免狂打（使用者修好後會自動恢復）
    const cooldown = err.kind === 'quota' || err.transient ? this.cooldownQuotaMs : this.cooldownConfigMs;
    this.breakerUntil = this.now() + cooldown;
    this.report(err.message, err.userRetryable);
  }

  private report(message: string, retryable: boolean): void {
    const last = this.errorLog.get(message);
    if (last !== undefined && this.now() - last < 10_000) return; // 同一則錯誤 10 秒內只報一次
    this.errorLog.set(message, this.now());
    this.o.onError?.({ message, retryable });
  }

  private markDirty(id: string): void {
    this.dirty.add(id);
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    queueMicrotask(() => {
      this.flushScheduled = false;
      const segs = [...this.dirty].map((i) => this.segments.get(i)).filter((s): s is Segment => s !== undefined);
      this.dirty.clear();
      if (segs.length > 0) this.o.onUpdate(segs.map(clone));
    });
  }
}

function clone(s: Segment): Segment {
  return { ...s, translations: { ...s.translations } };
}
