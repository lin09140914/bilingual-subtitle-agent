import { classifyCaptureError, formatCaptureDetail } from '../audio/errors';
import type { CaptureState } from '../shared/audio';
import { isMsg, type Msg } from '../shared/messages';
import type { STTProvider, SttState } from '../shared/stt';
import type { AsrResult, Lang, Level, Segment, Session, SourceLang, VideoClockSample } from '../shared/types';
import { insertVideoClockSample, videoTimeAt } from '../shared/video-clock';
import type { OffscreenCmd, OffscreenReply, SttSettings } from '../offscreen/internal-messages';
import type { NotesInput, NotesResult } from '../agent/pipeline';
import { LLMError } from '../llm/errors';
import type { LlmConfig } from '../llm/factory';
import type { TranslationErrorInfo } from '../translate/pipeline';
import type { CaptureMode } from '../shared/ui-settings';
import { buildCues, type OverlayCmd } from '../shared/subtitle-track';
import type { HistoryRecord, HistoryStore } from '../history/store';

/** 先錄後處理：停止後要等「離線辨識 + 逐句翻譯」全部做完，翻譯收尾的等待上限 */
const RECORD_MODE_FLUSH_MS = 15 * 60_000;

/** Orchestrator 只需要翻譯管線的這幾個方法（測試時可用假物件）。 */
export interface Translator {
  start(): Promise<void>;
  submit(r: AsrResult): void;
  flush(timeoutMs?: number): Promise<void>;
  stop(): void;
  getLatencyStats(): { count: number; p50: number | undefined; p95: number | undefined };
  /** 所有 final 句子（含譯文與狀態），筆記用 */
  getSegments(): Segment[];
}

/** 一次擷取結束（或進行中）時，產生筆記需要的資料快照。 */
interface SessionSnapshot {
  session: Session;
  tabId: number;
  segments: Segment[];
  clock: VideoClockSample[];
}

export interface OrchestratorSettings {
  sourceLang: SourceLang;
  targetLang: Lang;
  stt: STTProvider['name'];
  sttSettings: SttSettings;
  /** null / 未提供 = 不翻譯 */
  llm?: LlmConfig | null;
  /** 未提供 = realtime */
  mode?: CaptureMode;
  /** 是否在影片上顯示字幕；未提供 = 顯示 */
  subtitles?: boolean;
}

export interface OrchestratorDeps {
  /** service worker 內呼叫 chrome.tabCapture.getMediaStreamId（必須在使用者點圖示後） */
  getStreamId(tabId: number): Promise<string>;
  ensureOffscreen(): Promise<void>;
  closeOffscreen(): Promise<void>;
  sendToOffscreen(cmd: OffscreenCmd): Promise<OffscreenReply>;
  /** 把影片時鐘回報器注入分頁；非影片頁或權限不足會失敗，但不影響擷取 */
  startVideoClock(tabId: number, sessionId: string): Promise<void>;
  stopVideoClock(tabId: number): Promise<void>;
  /** 把字幕覆蓋層注入分頁（含 iframe）；非影片頁或權限不足會失敗，但不影響擷取 */
  injectOverlay?(tabId: number, cfg: { sessionId: string; targetLang: Lang; live: boolean }): Promise<void>;
  /** 歷史紀錄：每次擷取結束自動存檔；沒提供就不存 */
  history?: HistoryStore;
  /** 送控制訊息給分頁內的覆蓋層；沒有接收端時忽略 */
  sendOverlay?(tabId: number, cmd: OverlayCmd): void;
  getTab(tabId: number): Promise<{ url?: string; title?: string }>;
  getSettings(): Promise<OrchestratorSettings>;
  /** 依設定建立翻譯管線；回傳 null 表示不翻譯。回呼由 Orchestrator 提供。 */
  createTranslator?(
    session: Session,
    settings: OrchestratorSettings,
    cb: { onUpdate(segments: Segment[]): void; onError(e: TranslationErrorInfo): void },
  ): Translator | null;
  /** 把訊息送給該分頁的 content script 與其他擴充頁面（popup / side panel）；沒有接收端時忽略 */
  broadcast?(tabId: number, msg: Msg): void;
  /** 執行筆記 Agent（LLM、IndexedDB 由接線層提供）。沒提供就無法產生筆記。 */
  runNotes?(
    input: NotesInput,
    ctx: { onProgress(done: number, total: number): void; videoTimeAt(captureMs: number): number | undefined },
  ): Promise<NotesResult>;
  setBadge(tabId: number, text: string, kind: 'ok' | 'busy' | 'error' | 'off'): void;
  newId(): string;
  now(): number;
  log(...args: unknown[]): void;
}

export type SessionPhase = 'starting' | 'capturing' | 'stopping' | 'error';

interface ActiveSession {
  session: Session;
  tabId: number;
  phase: SessionPhase;
  audio: CaptureState;
  stt: SttState;
  /** segmentId → 最新版本（partial 會被同一句的 final 取代） */
  segments: Map<string, AsrResult>;
  /** 擷取時間 ↔ 影片時間的對照點（依 captureMs 排序） */
  clock: VideoClockSample[];
  /** 音訊開始擷取的絕對時間；把 content script 回報的 epochMs 換成 captureMs 用 */
  captureStartEpochMs: number | null;
  translator: Translator | null;
  /** 已經印過 log 的譯文（segmentId + 文字），避免重複 */
  loggedTranslations: Set<string>;
  /** 每句 final「到達時間 − 該句音訊結束時間」（毫秒）：辨識落後音訊多少，用來分辨延遲出在辨識還是翻譯 */
  sttLags: number[];
  lastLagWarnAt: number;
  mode: CaptureMode;
  subtitles: boolean;
  /** offscreen 最近回報的狀態說明（例如「辨識中 45%」），給 popup 顯示 */
  statusDetail: string | undefined;
}

/**
 * 背景協調者（Phase 2 的雛形）：session 建立、事件路由、狀態徽章。
 * 一次只允許一個擷取：開始另一個分頁會先停掉前一個（共用同一個 offscreen document 與 STT 連線）。
 * transcript 目前只存記憶體；IndexedDB 持久化留給 Phase 2。
 */
export class Orchestrator {
  private active: ActiveSession | null = null;
  /** 最近一次結束的擷取；停止後仍可產生筆記 */
  private lastFinished: SessionSnapshot | null = null;
  private lastTabId = -1;
  /** 最近一次產生的筆記（開發時可在 Console 用 `copy(__noteAgent.lastNotes.markdown)` 複製） */
  lastNotes: NotesResult | null = null;

  constructor(private readonly deps: OrchestratorDeps) {}

  get activeTabId(): number | null {
    return this.active?.tabId ?? null;
  }

  /** 使用者點圖示：該分頁正在擷取就停止；沒有、或上次失敗（徽章 ERR）就重新開始。 */
  async toggle(tabId: number): Promise<void> {
    const a = this.active;
    if (a?.tabId === tabId && (a.phase === 'starting' || a.phase === 'capturing')) {
      await this.stop();
    } else {
      await this.start(tabId);
    }
  }

  async start(tabId: number): Promise<void> {
    if (this.active) await this.stop();

    const [tab, settings] = await Promise.all([this.deps.getTab(tabId), this.deps.getSettings()]);
    const session: Session = {
      id: this.deps.newId(),
      url: tab.url ?? '',
      title: tab.title ?? '',
      startedAt: this.deps.now(),
      sourceLang: settings.sourceLang,
      targetLang: settings.targetLang,
    };
    // 先登記，offscreen 在 START 回應前就會開始回報狀態
    const active: ActiveSession = { session, tabId, phase: 'starting', audio: 'idle', stt: 'idle', segments: new Map(), clock: [], captureStartEpochMs: null, translator: null, loggedTranslations: new Set(), sttLags: [], lastLagWarnAt: -Infinity, mode: settings.mode ?? 'realtime', subtitles: settings.subtitles !== false, statusDetail: undefined };
    this.active = active;
    this.lastTabId = tabId;
    // 翻譯管線與音訊擷取並行啟動：Ollama 冷啟動載入模型要 12–16 秒，要趕在第一句 final 之前暖機
    active.translator =
      this.deps.createTranslator?.(session, settings, {
        onUpdate: (segs) => this.onTranslationUpdate(active, segs),
        onError: (e) => this.onTranslationError(active, e),
      }) ?? null;
    void active.translator?.start().catch(() => undefined);
    this.deps.setBadge(tabId, '…', 'busy');

    try {
      const streamId = await this.deps.getStreamId(tabId); // 取得後立刻用，數秒後過期
      await this.deps.ensureOffscreen();
      const reply = await this.deps.sendToOffscreen({
        target: 'offscreen',
        cmd: 'START',
        sessionId: session.id,
        tabId,
        streamId,
        sourceLang: settings.sourceLang,
        stt: settings.stt,
        sttSettings: settings.sttSettings,
        mode: active.mode,
      });
      if (!reply.ok) throw new Error(reply.error);
      if (this.active === active && active.phase === 'starting') {
        active.phase = 'capturing';
        this.deps.setBadge(tabId, 'ON', 'ok');
        await this.deps
          .startVideoClock(tabId, session.id)
          .catch((e: unknown) => this.deps.log('影片時鐘注入失敗（非影片頁或權限不足），之後的 [mm:ss] 回跳時間會缺漏：', e));
        if (active.subtitles) {
          await this.deps
            .injectOverlay?.(tabId, { sessionId: session.id, targetLang: session.targetLang, live: active.mode === 'realtime' })
            .catch((e: unknown) => this.deps.log('字幕覆蓋層注入失敗（非影片頁或權限不足），畫面上不會有字幕，結果仍在 Console：', e));
        }
      }
    } catch (e) {
      const ce = classifyCaptureError(e);
      this.deps.log('擷取啟動失敗：', formatCaptureDetail(ce), ce.original ?? '');
      if (this.active === active) {
        active.phase = 'error';
        this.deps.setBadge(tabId, 'ERR', 'error');
        await this.deps.sendToOffscreen({ target: 'offscreen', cmd: 'STOP', sessionId: session.id }).catch(() => undefined);
        await this.deps.closeOffscreen().catch(() => undefined);
      }
    }
  }

  async stop(): Promise<void> {
    const active = this.active;
    if (!active) return;
    active.phase = 'stopping';
    const record = active.mode === 'record';
    // 先錄後處理：影片可能還在播，但錄音已經結束；先停掉時鐘回報，之後的辨識（可能數分鐘）不需要它
    if (record) await this.deps.stopVideoClock(active.tabId).catch(() => undefined);
    try {
      await this.deps.sendToOffscreen({ target: 'offscreen', cmd: 'STOP', sessionId: active.session.id });
    } catch (e) {
      this.deps.log('停止擷取時 offscreen 沒有回應：', e);
    }
    this.logSttLagSummary(active);
    // 停止時 STT 會把尾端的 final 吐完：等這些句子翻完（有上限），再關掉翻譯管線
    if (active.translator) {
      await active.translator.flush(record ? RECORD_MODE_FLUSH_MS : 3000).catch(() => undefined);
      active.translator.stop();
      const st = active.translator.getLatencyStats();
      if (st.count > 0) this.deps.log(`翻譯延遲（final → 譯文）：共 ${st.count} 句，p50 ${st.p50}ms，p95 ${st.p95}ms`);
    }
    await this.deps.stopVideoClock(active.tabId).catch(() => undefined);
    await this.deps.closeOffscreen().catch(() => undefined);
    this.deps.setBadge(active.tabId, '', 'off');
    this.lastFinished = this.snapshot(active); // 停止後仍可產生筆記
    this.pushSubtitleTrack(active, this.lastFinished);
    await this.saveHistory(active, this.lastFinished);
    if (this.active === active) this.active = null;
    this.deps.log(`session ${active.session.id} 結束，共 ${this.finalCount(active)} 句 final`);
  }

  /** 擷取結束：存進歷史紀錄（沒有任何句子就不存）。存檔失敗不影響其他流程，只留說明。 */
  private async saveHistory(a: ActiveSession, snap: SessionSnapshot): Promise<void> {
    if (!this.deps.history || snap.segments.length === 0) return;
    const record: HistoryRecord = {
      id: a.session.id,
      url: a.session.url,
      title: a.session.title,
      startedAt: a.session.startedAt,
      endedAt: this.deps.now(),
      sourceLang: a.session.sourceLang,
      targetLang: a.session.targetLang,
      mode: a.mode,
      segmentCount: snap.segments.length,
      segments: snap.segments,
      clock: snap.clock,
    };
    try {
      await this.deps.history.save(record);
      this.deps.log(`已存進歷史紀錄：${record.segmentCount} 句（${record.title || record.url || record.id}）`);
    } catch (e) {
      this.deps.log('[錯誤:history] 存進歷史紀錄失敗（這次的逐字稿只留在記憶體）：', e instanceof Error ? e.message : e);
    }
  }

  /**
   * 把某筆歷史紀錄的字幕軌載入指定分頁（需要是同一支影片才對得上時間；這裡不檢查網址，由使用者判斷）。
   * 回傳字幕條數與紀錄的網址，供呼叫端提示。
   */
  async replayHistory(id: string, tabId: number): Promise<{ cues: number; url: string; title: string } | null> {
    const r = await this.deps.history?.get(id);
    if (!r) return null;
    const cues = buildCues(r.segments, (ms) => videoTimeAt(r.clock, ms), r.targetLang);
    if (cues.length === 0) return { cues: 0, url: r.url, title: r.title };
    await this.deps.injectOverlay?.(tabId, { sessionId: r.id, targetLang: r.targetLang, live: false });
    this.deps.sendOverlay?.(tabId, { target: 'overlay', cmd: 'TRACK', sessionId: r.id, cues });
    return { cues: cues.length, url: r.url, title: r.title };
  }

  /** 擷取結束：把整條字幕軌（影片時間軸）送給覆蓋層，之後重看影片就會依時間顯示字幕。 */
  private pushSubtitleTrack(a: ActiveSession, snap: SessionSnapshot): void {
    if (!a.subtitles || !this.deps.sendOverlay) return;
    const cues = buildCues(snap.segments, (ms) => videoTimeAt(snap.clock, ms), a.session.targetLang);
    if (cues.length === 0) {
      this.deps.log('沒有可顯示的字幕軌（沒有句子，或沒有影片時鐘、無法對應影片時間）。');
      return;
    }
    this.deps.sendOverlay(a.tabId, { target: 'overlay', cmd: 'TRACK', sessionId: a.session.id, cues });
    this.deps.log(`字幕軌已送到分頁：${cues.length} 條；重看影片時會依影片時間顯示。`);
  }

  async onTabRemoved(tabId: number): Promise<void> {
    if (this.active?.tabId === tabId) await this.stop();
  }

  /** runtime 訊息路由；回傳是否為本專案訊息。 */
  handleMessage(raw: unknown): boolean {
    if (!isMsg(raw)) return false;
    const msg: Msg = raw;
    const a = this.active;
    switch (msg.t) {
      case 'CAPTURE_STATUS':
        if (a && msg.sessionId === a.session.id) {
          a.audio = msg.audio;
          a.stt = msg.stt;
          a.statusDetail = msg.detail;
          // 音訊開始流入的時刻 = 擷取時間軸的 0
          if (msg.audio === 'capturing' && a.captureStartEpochMs === null) a.captureStartEpochMs = this.deps.now();
          if (a.phase !== 'stopping') this.reflectStatus(a, msg.detail);
        }
        return true;
      case 'ASR_RESULT':
        if (a && msg.sessionId === a.session.id) {
          const prev = a.segments.get(msg.result.segmentId);
          if (!prev?.final || msg.result.final) a.segments.set(msg.result.segmentId, msg.result);
          this.deps.log(msg.result.final ? '[final]' : '[partial]', msg.result.text);
          // 即時字幕：final 一到就讓覆蓋層先顯示原文（譯文約 1 秒後由 TRANSLATION_UPDATE 補上）
          if (msg.result.final && a.subtitles && a.mode === 'realtime') this.deps.broadcast?.(a.tabId, msg);
          if (msg.result.final) {
            this.trackSttLag(a, msg.result);
            a.translator?.submit(msg.result); // 只有 final 進翻譯
          }
        }
        return true;
      case 'VIDEO_CLOCK':
        if (a && msg.sessionId === a.session.id) this.addClockSamples(a, msg);
        return true;
      case 'CAPTURE_STOP':
        if (a && msg.sessionId === a.session.id) void this.stop();
        return true;
      case 'NOTES_REQUEST':
        void this.generateNotes(msg.sessionId, msg.level, msg.langPair);
        return true;
      case 'ERROR':
        this.deps.log(`[錯誤:${msg.scope}]`, msg.message);
        return true;
      default:
        return false;
    }
  }

  /** 目前（或最近一次）session 的 transcript，依時間排序。 */
  getTranscript(): AsrResult[] {
    return this.active ? [...this.active.segments.values()].sort((x, y) => x.tStartMs - y.tStartMs) : [];
  }

  // ── 筆記 ────────────────────────────────────────────
  /** 目前或最近一次擷取的資料快照（句子含譯文、影片時鐘）。 */
  private snapshot(a: ActiveSession): SessionSnapshot {
    const finals = [...a.segments.values()].filter((r) => r.final);
    const segments: Segment[] = a.translator
      ? a.translator.getSegments()
      : finals.map((r) => ({
          id: r.segmentId,
          sessionId: a.session.id,
          tStartMs: r.tStartMs,
          tEndMs: r.tEndMs,
          text: r.text,
          lang: r.lang,
          translations: {},
          status: 'done' as const,
        }));
    return { session: a.session, tabId: a.tabId, segments, clock: [...a.clock] };
  }

  private async findSnapshot(sessionId: string): Promise<SessionSnapshot | null> {
    if (this.active?.session.id === sessionId) return this.snapshot(this.active);
    if (this.lastFinished?.session.id === sessionId) return this.lastFinished;
    // 都不是最近的擷取：到歷史紀錄找（service worker 重啟、或之後又開始了新的擷取）
    const r = await this.deps.history?.get(sessionId).catch(() => null);
    if (!r) return null;
    const session: Session = { id: r.id, url: r.url, title: r.title, startedAt: r.startedAt, sourceLang: r.sourceLang, targetLang: r.targetLang };
    return { session, tabId: this.lastTabId, segments: r.segments, clock: r.clock };
  }

  /**
   * 對目前（或最近一次）擷取產生筆記。可在擷取進行中或停止後呼叫。
   * 開發時：`await __noteAgent.requestNotes('B1')`，再 `copy(__noteAgent.lastNotes.markdown)`。
   */
  async requestNotes(level: Level, langPair?: [Lang, Lang], sessionId?: string): Promise<NotesResult | null> {
    // 沒指定就用最近一次；service worker 重啟後記憶體是空的，退而求其次用歷史紀錄最新的一筆
    const id =
      sessionId ??
      this.active?.session.id ??
      this.lastFinished?.session.id ??
      (await this.deps.history?.list().catch(() => []))?.[0]?.id;
    if (!id) {
      this.deps.log('[筆記] 還沒有任何擷取紀錄。');
      return null;
    }
    return this.generateNotes(id, level, langPair);
  }

  private async generateNotes(sessionId: string, level: Level, langPair?: [Lang, Lang]): Promise<NotesResult | null> {
    const snap = await this.findSnapshot(sessionId);
    const tabId = snap?.tabId ?? this.lastTabId;
    const fail = (message: string, retryable: boolean): null => {
      this.deps.log('[錯誤:notes]', message);
      this.deps.broadcast?.(tabId, { t: 'ERROR', scope: 'notes', message, retryable });
      return null;
    };
    if (!snap) return fail('找不到這次擷取的逐字稿（可能已被新的擷取取代）。', false);
    if (!this.deps.runNotes) return fail('筆記功能尚未設定。', false);
    if (snap.segments.length === 0) return fail('這次擷取沒有任何逐字稿，無法產生筆記。', false);

    // 學習的語言：設定為 auto 時，用逐字稿中最常出現的語言
    const sourceLang: Lang =
      langPair?.[0] ??
      (snap.session.sourceLang !== 'auto' ? snap.session.sourceLang : this.dominantLang(snap.segments));
    const pair: [Lang, Lang] = [sourceLang, langPair?.[1] ?? snap.session.targetLang];

    this.deps.log(`[筆記] 開始：${snap.segments.length} 句，程度 ${level}，${pair[0]} → ${pair[1]}`);
    try {
      const result = await this.deps.runNotes(
        { session: snap.session, segments: snap.segments, level, langPair: pair },
        {
          onProgress: (done, total) => this.deps.broadcast?.(tabId, { t: 'NOTES_PROGRESS', sessionId, done, total }),
          videoTimeAt: (ms) => videoTimeAt(snap.clock, ms),
        },
      );
      this.lastNotes = result;
      const r = result.report;
      this.deps.log(
        `[筆記] 完成：${result.items.length} 項` +
          `（略過 ${r.skippedSegments} 句、依程度剔除 ${r.filteredByLevel}、已掌握 ${r.knownRemoved}、重複 ${r.duplicatesMerged}、` +
          `落地檢查丟棄 ${r.dropped.length}、降級區塊 ${r.failedChunks.length}/${r.chunks}）`,
      );
      this.deps.broadcast?.(tabId, { t: 'NOTES_READY', sessionId, items: result.items, markdown: result.markdown });
      return result;
    } catch (e) {
      if (e instanceof LLMError) return fail(e.message, e.userRetryable);
      return fail(e instanceof Error ? e.message : String(e), false);
    }
  }

  private dominantLang(segments: readonly Segment[]): Lang {
    const count = new Map<Lang, number>();
    for (const s of segments) count.set(s.lang, (count.get(s.lang) ?? 0) + 1);
    return [...count.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'en';
  }

  private onTranslationUpdate(a: ActiveSession, segments: Segment[]): void {
    const target = a.session.targetLang;
    for (const s of segments) {
      const t = s.translations[target];
      const key = `${s.id}\u0000${s.text}\u0000${s.status}`;
      if (a.loggedTranslations.has(key)) continue;
      if (s.status === 'done' && t !== undefined) {
        a.loggedTranslations.add(key);
        if (s.lang !== target) this.deps.log('[翻譯]', `${s.text}  →  ${t}`);
      } else if (s.status === 'failed') {
        a.loggedTranslations.add(key);
        this.deps.log('[翻譯失敗，只顯示原文]', s.text);
      }
    }
    this.deps.broadcast?.(a.tabId, { t: 'TRANSLATION_UPDATE', sessionId: a.session.id, segments });
  }

  private onTranslationError(a: ActiveSession, e: TranslationErrorInfo): void {
    this.deps.log('[錯誤:translate]', e.message);
    this.deps.broadcast?.(a.tabId, { t: 'ERROR', scope: 'translate', message: e.message, retryable: e.retryable });
  }

  /**
   * 量「辨識落後音訊多少」：final 到達時刻 − （音訊開始 + 該句結束時間）。
   * 這是近似值（句子結束時間來自行內插），但足以分辨延遲出在辨識（Whisper 慢，常因 GPU 被別的程式占用）還是翻譯。
   * 停止後才補送的尾句不算（它們的落後來自 flush，不是辨識變慢）。
   */
  private trackSttLag(a: ActiveSession, r: AsrResult): void {
    if (a.phase === 'stopping' || a.captureStartEpochMs === null) return;
    const lagMs = this.deps.now() - (a.captureStartEpochMs + r.tEndMs);
    if (lagMs < -2000) return; // 時間軸對不上（不合理），不計入
    const lag = Math.max(0, lagMs);
    a.sttLags.push(lag);
    if (lag >= 3000 && this.deps.now() - a.lastLagWarnAt >= 10_000) {
      a.lastLagWarnAt = this.deps.now();
      this.deps.log(`[延遲警告] 辨識落後音訊約 ${(lag / 1000).toFixed(1)} 秒（辨識這一段慢；常見原因：GPU 被遊戲等其他程式占用）`);
    }
  }

  private logSttLagSummary(a: ActiveSession): void {
    if (a.sttLags.length === 0) return;
    const s = [...a.sttLags].sort((x, y) => x - y);
    const pct = (p: number) => s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)] as number;
    this.deps.log(
      `辨識落後音訊（final 到達 − 句子結束）：共 ${s.length} 句，p50 ${Math.round(pct(0.5))}ms，p95 ${Math.round(pct(0.95))}ms，最大 ${Math.round(s[s.length - 1] as number)}ms`,
    );
  }

  /** 擷取時間 → 影片時間（秒）；非影片頁、尚無資料或資料過舊時為 undefined。供筆記的 `[mm:ss]` 回跳使用。 */
  videoTimeAt(captureMs: number): number | undefined {
    return this.active ? videoTimeAt(this.active.clock, captureMs) : undefined;
  }

  /** 除錯用：目前 session 收到的影片時鐘樣本（已換算成 captureMs）。 */
  getClockSamples(): readonly VideoClockSample[] {
    return this.active?.clock ?? [];
  }

  getSession(): Session | null {
    return this.active?.session ?? null;
  }

  /** 給 popup 顯示：目前有沒有在擷取、是哪個分頁。 */
  getState(): { phase: SessionPhase; tabId: number; mode: CaptureMode; detail?: string } | null {
    const a = this.active;
    return a ? { phase: a.phase, tabId: a.tabId, mode: a.mode, detail: a.statusDetail } : null;
  }

  private addClockSamples(a: ActiveSession, msg: Extract<Msg, { t: 'VIDEO_CLOCK' }>): void {
    // 還沒收到「開始擷取」的狀態時退而求其次，用 session 建立時間
    const origin = a.captureStartEpochMs ?? a.session.startedAt;
    for (const w of msg.samples) {
      const captureMs = Math.max(0, w.epochMs - origin);
      a.clock = insertVideoClockSample(a.clock, {
        captureMs,
        videoTimeSec: w.videoTimeSec,
        rate: w.rate,
        ...(w.jump ? { jump: true } : {}),
      });
    }
    // 第一次有資料時，補上 Session.videoTimeAtStartSec（擷取開始那一刻的影片時間）
    if (a.session.videoTimeAtStartSec === undefined) {
      a.session.videoTimeAtStartSec = videoTimeAt(a.clock, 0);
      this.deps.log(`影片時鐘開始回報：擷取開始時影片時間約 ${a.session.videoTimeAtStartSec?.toFixed(1)} 秒`);
    }
    if (msg.url) a.session.url = msg.url;
    if (msg.title) a.session.title = msg.title;
  }

  private finalCount(a: ActiveSession): number {
    return [...a.segments.values()].filter((r) => r.final).length;
  }

  private reflectStatus(a: ActiveSession, detail?: string): void {
    if (a.audio === 'error') {
      this.deps.setBadge(a.tabId, 'ERR', 'error');
      return;
    }
    if (a.audio !== 'capturing') return;
    // 音訊正常；STT 異常時用不同徽章提示（仍保留 ON 的語意：正在擷取）
    if (a.stt === 'error') this.deps.setBadge(a.tabId, 'STT', 'error');
    else if (a.stt === 'degraded' || a.stt === 'connecting') this.deps.setBadge(a.tabId, '…', 'busy');
    else this.deps.setBadge(a.tabId, 'ON', 'ok');
    if (detail && (a.stt === 'error' || a.stt === 'degraded')) this.deps.log('[STT]', detail);
  }
}
