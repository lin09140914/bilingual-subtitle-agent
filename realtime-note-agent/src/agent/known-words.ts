// Memory：known_words（已掌握的單字）。IndexedDB 實作 + 記憶體實作（測試用）。
// 擴充功能的各頁面（service worker、side panel）同源，可直接使用 `IndexedDbKnownWords`，不需要經過訊息。
import type { Lang, NoteItem, NoteKind } from '../shared/types';

export interface KnownWord {
  key: string; // `${lang}:${normalizeSurface(surface)}`
  lang: Lang;
  surface: string;
  kind: NoteKind;
  markedAt: number;
}

export interface KnownWordsStore {
  isKnown(lang: Lang, surface: string): Promise<boolean>;
  /** 一次取回某語言所有已掌握詞的正規化 key（過濾時只查一次） */
  knownSet(lang: Lang): Promise<Set<string>>;
  /** 標記為已掌握（「標記已掌握」API；下次匯出筆記就會被剔除） */
  markKnown(lang: Lang, surface: string, kind?: NoteKind): Promise<void>;
  unmarkKnown(lang: Lang, surface: string): Promise<void>;
  list(lang?: Lang): Promise<KnownWord[]>;
}

/** 比對用：NFKC、小寫、去頭尾標點與引號、空白合併。 */
export function normalizeSurface(surface: string): string {
  return surface
    .normalize('NFKC')
    .toLowerCase()
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export const knownKey = (lang: Lang, surface: string): string => `${lang}:${normalizeSurface(surface)}`;

/** Tool：lookup_known_words —— 剔除已掌握的項目。回傳保留的項目與剔除數量。 */
export async function dropKnownWords(
  items: readonly NoteItem[],
  store: KnownWordsStore,
  lang: Lang,
): Promise<{ kept: NoteItem[]; removed: number }> {
  const known = await store.knownSet(lang);
  const kept = items.filter((it) => !known.has(knownKey(lang, it.surface)));
  return { kept, removed: items.length - kept.length };
}

// ── 記憶體實作 ──────────────────────────────────────
export class InMemoryKnownWords implements KnownWordsStore {
  private readonly map = new Map<string, KnownWord>();

  constructor(private readonly now: () => number = () => Date.now()) {}

  async isKnown(lang: Lang, surface: string): Promise<boolean> {
    return this.map.has(knownKey(lang, surface));
  }
  async knownSet(lang: Lang): Promise<Set<string>> {
    return new Set([...this.map.values()].filter((w) => w.lang === lang).map((w) => w.key));
  }
  async markKnown(lang: Lang, surface: string, kind: NoteKind = 'vocab'): Promise<void> {
    const key = knownKey(lang, surface);
    this.map.set(key, { key, lang, surface: surface.trim(), kind, markedAt: this.now() });
  }
  async unmarkKnown(lang: Lang, surface: string): Promise<void> {
    this.map.delete(knownKey(lang, surface));
  }
  async list(lang?: Lang): Promise<KnownWord[]> {
    return [...this.map.values()].filter((w) => !lang || w.lang === lang);
  }
}

// ── IndexedDB 實作 ──────────────────────────────────
const DB_NAME = 'note-agent';
const DB_VERSION = 1;
const STORE = 'known_words';

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error ?? new Error('IndexedDB 請求失敗'));
  });
}

export class IndexedDbKnownWords implements KnownWordsStore {
  private dbPromise: Promise<IDBDatabase> | null = null;

  constructor(
    private readonly factory: IDBFactory = indexedDB,
    private readonly now: () => number = () => Date.now(),
  ) {}

  private open(): Promise<IDBDatabase> {
    this.dbPromise ??= new Promise<IDBDatabase>((resolve, reject) => {
      const r = this.factory.open(DB_NAME, DB_VERSION);
      r.onupgradeneeded = () => {
        const store = r.result.createObjectStore(STORE, { keyPath: 'key' });
        store.createIndex('lang', 'lang');
      };
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error ?? new Error('無法開啟 IndexedDB'));
    });
    return this.dbPromise;
  }

  private async store(mode: IDBTransactionMode): Promise<IDBObjectStore> {
    return (await this.open()).transaction(STORE, mode).objectStore(STORE);
  }

  async isKnown(lang: Lang, surface: string): Promise<boolean> {
    return (await req((await this.store('readonly')).count(knownKey(lang, surface)))) > 0;
  }

  async knownSet(lang: Lang): Promise<Set<string>> {
    const keys = await req((await this.store('readonly')).index('lang').getAllKeys(lang));
    // index.getAllKeys 回傳的是主鍵（key 欄位）
    return new Set(keys.map(String));
  }

  async markKnown(lang: Lang, surface: string, kind: NoteKind = 'vocab'): Promise<void> {
    const word: KnownWord = { key: knownKey(lang, surface), lang, surface: surface.trim(), kind, markedAt: this.now() };
    await req((await this.store('readwrite')).put(word));
  }

  async unmarkKnown(lang: Lang, surface: string): Promise<void> {
    await req((await this.store('readwrite')).delete(knownKey(lang, surface)));
  }

  async list(lang?: Lang): Promise<KnownWord[]> {
    const s = await this.store('readonly');
    return req(lang ? s.index('lang').getAll(lang) : s.getAll());
  }

  close(): void {
    void this.dbPromise?.then((db) => db.close());
    this.dbPromise = null;
  }
}
