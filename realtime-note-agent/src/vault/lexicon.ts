// Memory：詞彙庫。記住每個收錄過的詞（內容、在哪些影片出現過、它的筆記檔在哪），
// 是「不重複、改用連結」和單字表的依據。IndexedDB 實作 + 記憶體實作（測試用）。
import type { NoteDetail } from '../agent/enrich';
import type { Lang, Level, NoteKind } from '../shared/types';

export interface Occurrence {
  sessionId: string;
  /** 影片/頁面標題與網址 */
  title: string;
  url: string;
  date: string; // YYYY-MM-DD
  /** 影片原句 */
  example: string;
  videoTimeSec?: number;
  /** 那次的筆記檔（相對於筆記資料夾） */
  notePath: string;
}

export interface LexiconEntry {
  key: string; // knownKey(lang, surface)
  lang: Lang;
  surface: string;
  kind: NoteKind;
  reading?: string;
  meaning_zh: string;
  level: Level;
  detail?: NoteDetail;
  /** 這個詞的筆記檔路徑；建立後固定不變，連結才不會壞 */
  file: string;
  createdAt: number;
  occurrences: Occurrence[];
  /** 上次從詞彙筆記讀到的狀態，用來偵測使用者在 Obsidian 改回「學習中」 */
  noteStatus: 'learning' | 'known';
}

export interface LexiconStore {
  get(key: string): Promise<LexiconEntry | null>;
  put(entry: LexiconEntry): Promise<void>;
  all(): Promise<LexiconEntry[]>;
}

export class InMemoryLexicon implements LexiconStore {
  private readonly map = new Map<string, LexiconEntry>();
  async get(key: string): Promise<LexiconEntry | null> {
    const e = this.map.get(key);
    return e ? structuredClone(e) : null;
  }
  async put(entry: LexiconEntry): Promise<void> {
    this.map.set(entry.key, structuredClone(entry));
  }
  async all(): Promise<LexiconEntry[]> {
    return [...this.map.values()].map((e) => structuredClone(e));
  }
}

const DB_NAME = 'note-agent-lexicon';
const STORE = 'words';

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error ?? new Error('IndexedDB 請求失敗'));
  });
}

export class IndexedDbLexicon implements LexiconStore {
  private dbPromise: Promise<IDBDatabase> | null = null;

  constructor(private readonly factory: IDBFactory = indexedDB) {}

  private open(): Promise<IDBDatabase> {
    this.dbPromise ??= new Promise<IDBDatabase>((resolve, reject) => {
      const r = this.factory.open(DB_NAME, 1);
      r.onupgradeneeded = () => void r.result.createObjectStore(STORE, { keyPath: 'key' });
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error ?? new Error('無法開啟 IndexedDB'));
    });
    return this.dbPromise;
  }

  private async store(mode: IDBTransactionMode): Promise<IDBObjectStore> {
    return (await this.open()).transaction(STORE, mode).objectStore(STORE);
  }

  async get(key: string): Promise<LexiconEntry | null> {
    return ((await req((await this.store('readonly')).get(key))) as LexiconEntry | undefined) ?? null;
  }
  async put(entry: LexiconEntry): Promise<void> {
    await req((await this.store('readwrite')).put(entry));
  }
  async all(): Promise<LexiconEntry[]> {
    return (await req((await this.store('readonly')).getAll())) as LexiconEntry[];
  }
  close(): void {
    void this.dbPromise?.then((db) => db.close());
    this.dbPromise = null;
  }
}
