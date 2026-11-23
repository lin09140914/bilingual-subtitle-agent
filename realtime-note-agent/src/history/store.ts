// 歷史紀錄：每次擷取結束時把逐字稿、譯文與影片時鐘存起來，之後可以重看字幕、匯出、產生筆記。
// IndexedDB 實作 + 記憶體實作（測試用）。擴充功能各頁面（service worker、popup）同源，可直接使用 `IndexedDbHistoryStore`。
// 只存文字，不存音訊。與 known-words 用不同的資料庫，互不影響版本升級。
import type { CaptureMode } from '../shared/ui-settings';
import type { Lang, Segment, SourceLang, VideoClockSample } from '../shared/types';

export interface HistoryRecord {
  id: string;
  url: string;
  title: string;
  startedAt: number; // epoch ms
  endedAt: number;
  sourceLang: SourceLang;
  targetLang: Lang;
  mode: CaptureMode;
  segmentCount: number;
  segments: Segment[];
  clock: VideoClockSample[];
}

/** 列表用：不含逐字稿與時鐘（它們可能有數百 KB）。 */
export type HistoryEntry = Omit<HistoryRecord, 'segments' | 'clock'>;

export interface HistoryStore {
  /** 存一筆（同 id 覆蓋）；超過保留上限時刪掉最舊的。 */
  save(record: HistoryRecord): Promise<void>;
  /** 新的在前 */
  list(): Promise<HistoryEntry[]>;
  get(id: string): Promise<HistoryRecord | null>;
  delete(id: string): Promise<void>;
  clear(): Promise<void>;
}

/** 最多保留幾筆；超過就刪最舊的（逐字稿存在使用者的瀏覽器裡，不無限累積） */
export const HISTORY_MAX_RECORDS = 100;

export function toEntry(r: HistoryRecord): HistoryEntry {
  const { segments: _s, clock: _c, ...entry } = r;
  void _s;
  void _c;
  return entry;
}

// ── 記憶體實作 ──────────────────────────────────────
export class InMemoryHistoryStore implements HistoryStore {
  private readonly map = new Map<string, HistoryRecord>();

  constructor(private readonly maxRecords: number = HISTORY_MAX_RECORDS) {}

  async save(record: HistoryRecord): Promise<void> {
    this.map.set(record.id, structuredClone(record));
    const all = [...this.map.values()].sort((a, b) => b.startedAt - a.startedAt);
    for (const old of all.slice(this.maxRecords)) this.map.delete(old.id);
  }
  async list(): Promise<HistoryEntry[]> {
    return [...this.map.values()].sort((a, b) => b.startedAt - a.startedAt).map(toEntry);
  }
  async get(id: string): Promise<HistoryRecord | null> {
    const r = this.map.get(id);
    return r ? structuredClone(r) : null;
  }
  async delete(id: string): Promise<void> {
    this.map.delete(id);
  }
  async clear(): Promise<void> {
    this.map.clear();
  }
}

// ── IndexedDB 實作 ──────────────────────────────────
const DB_NAME = 'note-agent-history';
const DB_VERSION = 1;
const STORE = 'sessions';

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error ?? new Error('IndexedDB 請求失敗'));
  });
}

export class IndexedDbHistoryStore implements HistoryStore {
  private dbPromise: Promise<IDBDatabase> | null = null;

  constructor(
    private readonly factory: IDBFactory = indexedDB,
    private readonly maxRecords: number = HISTORY_MAX_RECORDS,
  ) {}

  private open(): Promise<IDBDatabase> {
    this.dbPromise ??= new Promise<IDBDatabase>((resolve, reject) => {
      const r = this.factory.open(DB_NAME, DB_VERSION);
      r.onupgradeneeded = () => {
        const store = r.result.createObjectStore(STORE, { keyPath: 'id' });
        store.createIndex('startedAt', 'startedAt');
      };
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error ?? new Error('無法開啟 IndexedDB'));
    });
    return this.dbPromise;
  }

  private async store(mode: IDBTransactionMode): Promise<IDBObjectStore> {
    return (await this.open()).transaction(STORE, mode).objectStore(STORE);
  }

  async save(record: HistoryRecord): Promise<void> {
    await req((await this.store('readwrite')).put(record));
    // 超過上限：刪最舊的（以 startedAt 索引由舊到新取 key）
    const s = await this.store('readwrite');
    const total = await req(s.count());
    if (total > this.maxRecords) {
      const keys = await req(s.index('startedAt').getAllKeys(undefined, total - this.maxRecords));
      // getAllKeys 在索引上回傳的是主鍵（id）
      for (const k of keys) await req((await this.store('readwrite')).delete(k));
    }
  }

  async list(): Promise<HistoryEntry[]> {
    const all = await req((await this.store('readonly')).getAll() as IDBRequest<HistoryRecord[]>);
    return all.sort((a, b) => b.startedAt - a.startedAt).map(toEntry);
  }

  async get(id: string): Promise<HistoryRecord | null> {
    return ((await req((await this.store('readonly')).get(id))) as HistoryRecord | undefined) ?? null;
  }

  async delete(id: string): Promise<void> {
    await req((await this.store('readwrite')).delete(id));
  }

  async clear(): Promise<void> {
    await req((await this.store('readwrite')).clear());
  }

  close(): void {
    void this.dbPromise?.then((db) => db.close());
    this.dbPromise = null;
  }
}
