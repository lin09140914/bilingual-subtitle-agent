// 筆記中心的流程（不碰 DOM，方便測試）：歷史紀錄 → 筆記 Agent（含延伸內容）→ 寫進資料夾或回傳單一 Markdown。
import type { LevelSettings } from '../agent/level-settings';
import type { KnownWordsStore } from '../agent/known-words';
import { runNotesAgent, type NotesResult } from '../agent/pipeline';
import type { HistoryRecord } from '../history/store';
import type { LLMProvider } from '../shared/llm';
import type { Lang, Level } from '../shared/types';
import { videoTimeAt } from '../shared/video-clock';
import type { VaultFs } from '../vault/fs';
import type { LexiconStore } from '../vault/lexicon';
import { canReuseDetail, saveToVault, syncStatuses, type SaveReport } from '../vault/save';

/** 這筆紀錄要學哪個語言：開始時指定的語言，自動偵測時取逐字稿中最多的那個。 */
export function studyLang(record: Pick<HistoryRecord, 'sourceLang' | 'segments'>): Lang {
  if (record.sourceLang !== 'auto') return record.sourceLang;
  const count = new Map<Lang, number>();
  for (const s of record.segments) count.set(s.lang, (count.get(s.lang) ?? 0) + 1);
  return [...count.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'en';
}

export interface GenerateDeps {
  llm: LLMProvider;
  known: KnownWordsStore;
  lexicon: LexiconStore;
  levels: LevelSettings;
  /** 有選資料夾才寫檔；null = 只產生單一 Markdown 讓使用者下載 */
  fs: VaultFs | null;
  onStage?: (text: string) => void;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
}

export interface GenerateOutcome {
  lang: Lang;
  level: Level;
  result: NotesResult;
  saved: SaveReport | null;
  /** 分析完成但寫入資料夾失敗：呼叫端應改把 result.markdown 交給使用者，不能讓幾分鐘的結果消失 */
  saveError?: string;
}

export async function generateNotesForRecord(record: HistoryRecord, deps: GenerateDeps): Promise<GenerateOutcome> {
  if (record.segments.length === 0) throw new Error('這筆紀錄沒有任何逐字稿。');
  const lang = studyLang(record);
  const level = deps.levels[lang];
  const target: Lang = record.targetLang;
  const now = deps.now ?? (() => new Date());
  const vault = deps.fs ? { fs: deps.fs, lexicon: deps.lexicon, known: deps.known } : null;

  if (vault) {
    deps.onStage?.('讀取你在筆記裡改過的狀態…');
    await syncStatuses(vault); // 先同步：標成 known 的詞這次就不會再列
  }

  deps.onStage?.(`分析逐字稿（${record.segments.length} 句，程度 ${level}）…`);
  const session = {
    id: record.id,
    url: record.url,
    title: record.title,
    startedAt: record.startedAt,
    sourceLang: record.sourceLang,
    targetLang: record.targetLang,
  };
  const result = await runNotesAgent(
    { session, segments: record.segments, level, langPair: [lang, target] },
    {
      llm: deps.llm,
      known: deps.known,
      videoTimeAt: (ms) => videoTimeAt(record.clock, ms),
      onProgress: (done, total) => deps.onStage?.(`分析逐字稿：${done}/${total} 段`),
      onStage: deps.onStage,
      enrich: vault ? { isCollected: (item) => canReuseDetail(vault, lang, item, record.id) } : {},
      now,
      sleep: deps.sleep,
    },
  );

  let saved: SaveReport | null = null;
  let saveError: string | undefined;
  if (vault) {
    deps.onStage?.('寫入筆記資料夾…');
    try {
      saved = await saveToVault({ session, level, langPair: [lang, target], items: result.items, created: now() }, vault);
    } catch (e) {
      saveError = e instanceof Error ? e.message : String(e);
    }
  }
  return { lang, level, result, saved, ...(saveError ? { saveError } : {}) };
}
