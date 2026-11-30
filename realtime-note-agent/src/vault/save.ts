// Tool：save_to_vault —— 把一次筆記寫進使用者的資料夾：
//   筆記/<日期> <標題>.md      這次影片的筆記（新詞摘要 + 以前學過的詞只放連結）
//   單字/<語言>/<詞>.md         每個詞一則，累積每次出現的原句
//   單字表.md                   所有收錄的詞
import type { StudyNote } from '../agent/enrich';
import { knownKey, type KnownWordsStore } from '../agent/known-words';
import { formatDate } from '../agent/markdown';
import type { Lang, Level, NoteItem, Session } from '../shared/types';
import { isNameRejected, type VaultFs } from './fs';
import type { LexiconEntry, LexiconStore, Occurrence } from './lexicon';
import {
  frontmatterValue,
  parseStatus,
  safeFileStem,
  SESSION_DIR,
  sessionNoteBody,
  sessionNoteHeader,
  upsertBlock,
  WORD_DIR,
  WORD_LIST_HEADER,
  WORD_LIST_PATH,
  WORD_NOTE_TAIL,
  wordListBody,
  wordNoteBody,
  wordNoteHeader,
  type SessionNoteItem,
} from './render';

export interface VaultDeps {
  fs: VaultFs;
  lexicon: LexiconStore;
  known: KnownWordsStore;
}

/**
 * 讀回使用者在詞彙筆記裡改的 `status`：改成 known → 標記已掌握；由 known 改回 learning → 取消。
 * 只依「筆記狀態的變化」動作，不會蓋掉用其他方式標記的已掌握。回傳本次新標記的數量。
 */
export async function syncStatuses(deps: VaultDeps): Promise<number> {
  let marked = 0;
  for (const entry of await deps.lexicon.all()) {
    const content = await deps.fs.read(entry.file).catch((e: unknown) => {
      if (isNameRejected(e)) return null;
      throw e;
    });
    const status = content === null ? null : parseStatus(content);
    if (status === null || status === entry.noteStatus) continue;
    if (status === 'known') {
      await deps.known.markKnown(entry.lang, entry.surface, entry.kind);
      marked++;
    } else {
      await deps.known.unmarkKnown(entry.lang, entry.surface);
    }
    await deps.lexicon.put({ ...entry, noteStatus: status });
  }
  return marked;
}

/** 這個詞是否在「別次」擷取就收錄過且已有延伸內容（→ 不用再生成） */
export async function isCollectedElsewhere(lexicon: LexiconStore, lang: Lang, item: NoteItem, sessionId: string): Promise<boolean> {
  const e = await lexicon.get(knownKey(lang, item.surface));
  return !!e?.detail && e.occurrences.some((o) => o.sessionId !== sessionId);
}

/**
 * 這個詞的延伸內容可以沿用、不用再生成：別次收錄過；或本次擷取寫過它、但整次寫入中途失敗
 * （那次的筆記檔不存在）——重按一次時不必把已經生成好的詞再跑一遍模型。
 */
export async function canReuseDetail(deps: Pick<VaultDeps, 'fs' | 'lexicon'>, lang: Lang, item: NoteItem, sessionId: string): Promise<boolean> {
  if (await isCollectedElsewhere(deps.lexicon, lang, item, sessionId)) return true;
  const e = await deps.lexicon.get(knownKey(lang, item.surface));
  const mine = e?.detail ? e.occurrences.find((o) => o.sessionId === sessionId) : undefined;
  if (!mine) return false;
  return (await deps.fs.read(mine.notePath).catch(() => null)) === null;
}

export async function rebuildWordList(deps: VaultDeps): Promise<number> {
  const entries = await deps.lexicon.all();
  const known = new Set<string>();
  for (const lang of ['en', 'ja', 'zh'] as const) for (const k of await deps.known.knownSet(lang)) known.add(k);
  const existing = await deps.fs.read(WORD_LIST_PATH);
  await deps.fs.write(WORD_LIST_PATH, upsertBlock(existing, WORD_LIST_HEADER, wordListBody(entries, known)));
  return entries.length;
}

export interface SaveInput {
  session: Session;
  level: Level;
  langPair: [Lang, Lang];
  items: readonly StudyNote[];
  created: Date;
}

export interface SaveReport {
  sessionNote: string;
  newWords: number;
  reviewedWords: number;
  totalWords: number;
  /** 瀏覽器不接受原本的名稱、改用代號檔名的詞數 */
  renamed: number;
}

/** 短代號（FNV-1a），用在瀏覽器仍拒絕原名稱時 */
function shortHash(s: string): string {
  let h = 0x811c9dc5;
  for (const ch of s) h = Math.imul(h ^ (ch.codePointAt(0) as number), 0x01000193) >>> 0;
  return h.toString(36);
}

/** 這次擷取的筆記檔名；同名但屬於別次擷取時加序號，同一次重新產生則沿用原檔。 */
async function sessionNotePath(fs: VaultFs, session: Session, date: string): Promise<string> {
  const stem = `${SESSION_DIR}/${date} ${safeFileStem(session.title)}`;
  for (let n = 1; ; n++) {
    const path = `${stem}${n === 1 ? '' : ` (${n})`}.md`;
    const content = await fs.read(path);
    if (content === null || frontmatterValue(content, 'session') === session.id) return path;
  }
}

export async function saveToVault(input: SaveInput, deps: VaultDeps): Promise<SaveReport> {
  const [lang] = input.langPair;
  const { session } = input;
  const date = formatDate(input.created);
  // 同一次擷取重新產生時沿用第一次的檔案（即使隔天重做），舊的連結才不會斷
  const all = await deps.lexicon.all();
  const previous = all.flatMap((e) => e.occurrences).find((o) => o.sessionId === session.id)?.notePath;
  const notePath = previous ?? (await sessionNotePath(deps.fs, session, date));
  const usedFiles = new Set(all.map((e) => e.file.toLowerCase())); // Windows 檔名不分大小寫

  const fresh: SessionNoteItem[] = [];
  const reviewed: SessionNoteItem[] = [];
  const seen = new Set<string>();
  let renamed = 0;
  const writeWord = async (e: LexiconEntry) =>
    deps.fs.write(e.file, upsertBlock(await deps.fs.read(e.file), wordNoteHeader(e), wordNoteBody(e), WORD_NOTE_TAIL));

  for (const item of input.items) {
    const key = knownKey(lang, item.surface);
    if (seen.has(key)) continue; // 同一個詞同時被列為單字和慣用語時只收一次
    seen.add(key);
    const occurrence: Occurrence = {
      sessionId: session.id,
      title: session.title,
      url: session.url,
      date,
      example: item.example,
      ...(item.videoTimeSec === undefined ? {} : { videoTimeSec: item.videoTimeSec }),
      notePath,
    };
    const old = await deps.lexicon.get(key);
    const seenElsewhere = old?.occurrences.some((o) => o.sessionId !== session.id) ?? false;
    let entry: LexiconEntry;
    if (old) {
      // 本次擷取舊的紀錄換成這次的，別次的保留
      const occurrences = [...old.occurrences.filter((o) => o.sessionId !== session.id), occurrence];
      entry = { ...old, occurrences, ...(item.detail && (!old.detail || !seenElsewhere) ? { detail: item.detail } : {}) };
    } else {
      const stem = `${WORD_DIR}/${lang}/${safeFileStem(item.surface)}`;
      let file = `${stem}.md`;
      // 不同的詞清成同一個檔名、或資料夾裡本來就有同名但不是我們的詞彙筆記 → 加序號
      for (let n = 2; usedFiles.has(file.toLowerCase()) || (await isForeignFile(deps.fs, file, item.surface)); n++) file = `${stem} ${n}.md`;
      usedFiles.add(file.toLowerCase());
      entry = {
        key,
        lang,
        surface: item.surface,
        kind: item.kind,
        ...(item.reading ? { reading: item.reading } : {}),
        meaning_zh: item.meaning_zh,
        level: item.level,
        ...(item.detail ? { detail: item.detail } : {}),
        file,
        createdAt: input.created.getTime(),
        occurrences: [occurrence],
        noteStatus: 'learning',
      };
    }
    try {
      await writeWord(entry);
    } catch (e) {
      // 檔名規則未必列得完：新詞改用代號檔名，寧可名稱難看，也不要讓整次筆記失敗
      if (old || !isNameRejected(e)) throw e;
      entry = { ...entry, file: `${WORD_DIR}/${lang}/詞-${shortHash(key)}.md` };
      usedFiles.add(entry.file.toLowerCase());
      await writeWord(entry);
      renamed++;
    }
    await deps.lexicon.put(entry); // 檔案寫成功才記進詞彙庫
    (seenElsewhere ? reviewed : fresh).push({ entry, occurrence });
  }

  const existing = await deps.fs.read(notePath);
  await deps.fs.write(
    notePath,
    upsertBlock(existing, sessionNoteHeader({ session, level: input.level, langs: input.langPair, created: input.created }), sessionNoteBody(notePath, session.url, fresh, reviewed), '## 我的筆記\n'),
  );
  const totalWords = await rebuildWordList(deps);
  return { sessionNote: notePath, newWords: fresh.length, reviewedWords: reviewed.length, totalWords, renamed };
}

/** 檔案已存在，而且不是這個詞的詞彙筆記（使用者自己的檔案）→ 不能寫進去 */
async function isForeignFile(fs: VaultFs, path: string, surface: string): Promise<boolean> {
  const content = await fs.read(path).catch((e: unknown) => {
    if (isNameRejected(e)) return null; // 交給寫入時改用代號檔名
    throw e;
  });
  if (content === null) return false;
  if (frontmatterValue(content, 'type') !== 'vocab-note') return true;
  return (frontmatterValue(content, 'word') ?? '').toLowerCase() !== surface.toLowerCase();
}
