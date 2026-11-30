// 記住使用者選的筆記資料夾：FileSystemDirectoryHandle 可以直接存進 IndexedDB。
import type { DirectoryHandleLike } from './fs';

const DB_NAME = 'note-agent-vault';
const STORE = 'handles';
const KEY = 'root';

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error ?? new Error('IndexedDB 請求失敗'));
  });
}

function open(factory: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const r = factory.open(DB_NAME, 1);
    r.onupgradeneeded = () => void r.result.createObjectStore(STORE);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error ?? new Error('無法開啟 IndexedDB'));
  });
}

async function withStore<T>(mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T>, factory: IDBFactory): Promise<T> {
  const db = await open(factory);
  try {
    return await req(run(db.transaction(STORE, mode).objectStore(STORE)));
  } finally {
    db.close();
  }
}

export async function saveVaultHandle(handle: DirectoryHandleLike, factory: IDBFactory = indexedDB): Promise<void> {
  await withStore('readwrite', (s) => s.put(handle, KEY), factory);
}

export async function loadVaultHandle(factory: IDBFactory = indexedDB): Promise<DirectoryHandleLike | null> {
  return ((await withStore('readonly', (s) => s.get(KEY), factory)) as DirectoryHandleLike | undefined) ?? null;
}

export async function clearVaultHandle(factory: IDBFactory = indexedDB): Promise<void> {
  await withStore('readwrite', (s) => s.delete(KEY), factory);
}
