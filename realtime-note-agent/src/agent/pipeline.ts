// 筆記 Agent 的 Workflow（與 docs/workflow.md 一致；每一步都是獨立函式）：
//   NOTES_REQUEST → 取句子 → Guardrail 1 輸入清洗 → 分塊 → Tool extract_candidates
//   → Guardrail 2 結構驗證（重試 ≤2 → 降級）→ Tool filter_by_level → Memory lookup_known_words
//   → 合併重複 → Tool enrich_notes（選用：怎麼用/例句/對話）→ Tool export_markdown → NOTES_READY
import type { LLMProvider } from '../shared/llm';
import type { Lang, Level, NoteItem, Segment, Session } from '../shared/types';
import { chunkSegments } from './chunk';
import { enrichItems, type StudyNote } from './enrich';
import { extractCandidates } from './extract';
import { filterByLevel } from './filter';
import { dropKnownWords, normalizeSurface, type KnownWordsStore } from './known-words';
import { exportMarkdown } from './markdown';
import { prepareSegments } from './sanitize';
import type { DroppedItem } from './validate';

export interface NotesInput {
  session: Session;
  /** session 的 final 句子（含譯文） */
  segments: Segment[];
  level: Level;
  /** [學習的語言, 譯文語言] */
  langPair: [Lang, Lang];
}

export interface NotesDeps {
  llm: LLMProvider;
  known: KnownWordsStore;
  /** 擷取時間 → 影片時間（秒），讓筆記可以回跳；非影片頁回傳 undefined */
  videoTimeAt?: (captureMs: number) => number | undefined;
  onProgress?: (done: number, total: number) => void;
  now?: () => Date;
  maxRetries?: number;
  maxItemsPerChunk?: number;
  chunkMaxChars?: number;
  chunkMaxSegments?: number;
  sleep?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
  /** 有給才做「怎麼用/例句/對話」這一步 */
  enrich?: {
    /** 回傳 true = 這個詞以前就收錄過，不用再生成（筆記裡會改成連結） */
    isCollected?: (item: NoteItem) => boolean | Promise<boolean>;
    batchSize?: number;
  };
  /** 給 UI 顯示目前階段 */
  onStage?: (text: string) => void;
}

export interface NotesReport {
  /** 納入分析的句子數 / 因語言不符或內容為空而略過的句數 */
  segments: number;
  skippedSegments: number;
  chunks: number;
  /** 降級（跳過）的區塊與原因 */
  failedChunks: Array<{ index: number; reason: string }>;
  /** 內容落地檢查丟棄的項目 */
  dropped: DroppedItem[];
  filteredByLevel: number;
  knownRemoved: number;
  duplicatesMerged: number;
  /** 有區塊被跳過 → 結果不完整 */
  degraded: boolean;
  /** 延伸內容：成功 / 因為以前收錄過而略過 / 沒拿到合格內容 */
  enrichment?: { done: number; skipped: number; failed: number; error?: string };
}

export interface NotesResult {
  items: StudyNote[];
  markdown: string;
  report: NotesReport;
}

/** 合併重複：同一種類、同一個詞（正規化後）只留最早出現的一筆。輸入需已依出現順序排好。 */
export function mergeDuplicates(items: readonly NoteItem[]): { merged: NoteItem[]; removed: number } {
  const seen = new Set<string>();
  const merged: NoteItem[] = [];
  for (const it of items) {
    const key = `${it.kind}:${normalizeSurface(it.surface)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(it);
  }
  return { merged, removed: items.length - merged.length };
}

export async function runNotesAgent(input: NotesInput, deps: NotesDeps): Promise<NotesResult> {
  const [sourceLang, targetLang] = input.langPair;
  const now = deps.now ?? (() => new Date());

  // Guardrail 1：清洗輸入，只留要學習的語言
  const prepared = prepareSegments(input.segments, sourceLang, targetLang);
  const chunks = chunkSegments(prepared.segments, { maxChars: deps.chunkMaxChars, maxSegments: deps.chunkMaxSegments });
  const order = new Map(prepared.segments.map((s, i) => [s.id, i]));
  const startMs = new Map(prepared.segments.map((s) => [s.id, s.tStartMs]));

  const report: NotesReport = {
    segments: prepared.segments.length,
    skippedSegments: prepared.skipped,
    chunks: chunks.length,
    failedChunks: [],
    dropped: [],
    filteredByLevel: 0,
    knownRemoved: 0,
    duplicatesMerged: 0,
    degraded: false,
  };

  // Tool：extract_candidates（每個區塊獨立；結構錯誤重試、再失敗降級）
  const candidates: NoteItem[] = [];
  deps.onProgress?.(0, chunks.length);
  for (const [index, chunk] of chunks.entries()) {
    const out = await extractCandidates(chunk, {
      llm: deps.llm,
      level: input.level,
      sourceLang,
      maxRetries: deps.maxRetries,
      maxItems: deps.maxItemsPerChunk,
      sleep: deps.sleep,
      signal: deps.signal,
    });
    if (out.ok) {
      candidates.push(...out.items);
      report.dropped.push(...out.dropped);
    } else {
      report.failedChunks.push({ index, reason: out.reason });
      report.degraded = true;
    }
    deps.onProgress?.(index + 1, chunks.length);
  }

  // 依出現順序排好，再附上影片時間
  const ordered = candidates
    .map((it): NoteItem => {
      const t = deps.videoTimeAt?.(startMs.get(it.segmentId) ?? 0);
      return t === undefined ? it : { ...it, videoTimeSec: t };
    })
    .sort((a, b) => (order.get(a.segmentId) ?? 0) - (order.get(b.segmentId) ?? 0));

  // Tool：filter_by_level
  const byLevel = filterByLevel(ordered, input.level, sourceLang);
  report.filteredByLevel = byLevel.removed;
  // Memory：lookup_known_words
  const unknown = await dropKnownWords(byLevel.kept, deps.known, sourceLang);
  report.knownRemoved = unknown.removed;
  // 合併重複
  const { merged, removed } = mergeDuplicates(unknown.kept);
  report.duplicatesMerged = removed;

  // Tool：enrich_notes（只替「第一次收錄」的詞生成，省時間也不重複）
  const items: StudyNote[] = [...merged];
  if (deps.enrich) {
    const pending: number[] = [];
    for (const [i, it] of merged.entries()) {
      if (!(await deps.enrich.isCollected?.(it))) pending.push(i);
    }
    deps.onStage?.(`補充用法、例句與對話（${pending.length} 個詞）…`);
    const out = await enrichItems(
      pending.map((i) => merged[i] as NoteItem),
      {
        llm: deps.llm,
        level: input.level,
        sourceLang,
        batchSize: deps.enrich.batchSize,
        maxRetries: deps.maxRetries,
        sleep: deps.sleep,
        signal: deps.signal,
        onProgress: (d, t) => deps.onStage?.(`補充用法、例句與對話：${d}/${t}`),
      },
    );
    pending.forEach((index, k) => {
      const detail = out.details[k];
      if (detail) items[index] = { ...(merged[index] as NoteItem), detail };
    });
    report.enrichment = {
      done: pending.length - out.failed,
      skipped: merged.length - pending.length,
      failed: out.failed,
      ...(out.error ? { error: out.error } : {}),
    };
  }

  // Tool：export_markdown
  const markdown = exportMarkdown(items, {
    title: input.session.title,
    url: input.session.url,
    level: input.level,
    langs: [sourceLang, targetLang],
    created: now(),
  });
  return { items, markdown, report };
}
