import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import { DirectoryVault, ensurePermission, type DirectoryHandleLike, type FileHandleLike } from '../../src/vault/fs';
import { clearVaultHandle, loadVaultHandle, saveVaultHandle } from '../../src/vault/handle-store';
import { IndexedDbLexicon, type LexiconEntry } from '../../src/vault/lexicon';

const notFound = () => Object.assign(new Error('not found'), { name: 'NotFoundError' });

/** 假的 FileSystemDirectoryHandle（行為比照瀏覽器：沒有且未要求建立時丟 NotFoundError） */
class FakeDir implements DirectoryHandleLike {
  dirs = new Map<string, FakeDir>();
  files = new Map<string, string>();
  constructor(readonly name = 'root') {}
  async getDirectoryHandle(name: string, o?: { create?: boolean }) {
    let d = this.dirs.get(name);
    if (!d) {
      if (!o?.create) throw notFound();
      d = new FakeDir(name);
      this.dirs.set(name, d);
    }
    return d;
  }
  async getFileHandle(name: string, o?: { create?: boolean }): Promise<FileHandleLike> {
    if (!this.files.has(name)) {
      if (!o?.create) throw notFound();
      this.files.set(name, '');
    }
    return {
      getFile: async () => ({ text: async () => this.files.get(name) as string }),
      createWritable: async () => {
        let buf = '';
        return { write: async (s: string) => void (buf += s), close: async () => void this.files.set(name, buf) };
      },
    };
  }
}

describe('DirectoryVault', () => {
  it('寫入時建立中間資料夾、覆蓋舊內容；讀得回來', async () => {
    const root = new FakeDir();
    const v = new DirectoryVault(root);
    await v.write('單字/en/a.md', 'one');
    await v.write('單字/en/a.md', 'two');
    expect(await v.read('單字/en/a.md')).toBe('two');
    expect(root.dirs.get('單字')?.dirs.get('en')?.files.get('a.md')).toBe('two');
  });

  it('讀不存在的檔案或資料夾回傳 null，且不會順便建立資料夾', async () => {
    const root = new FakeDir();
    expect(await new DirectoryVault(root).read('沒有/的/檔.md')).toBeNull();
    expect(root.dirs.size).toBe(0);
  });

  it('其他錯誤（例如沒有權限）照樣丟出，不能當成「檔案不存在」而覆蓋', async () => {
    const root = new FakeDir();
    root.getFileHandle = async () => {
      throw Object.assign(new Error('denied'), { name: 'NotAllowedError' });
    };
    await expect(new DirectoryVault(root).read('a.md')).rejects.toThrow('denied');
  });

  it('拒絕危險路徑', async () => {
    await expect(new DirectoryVault(new FakeDir()).write('.obsidian/app.json', '{}')).rejects.toThrow();
  });
});

describe('ensurePermission', () => {
  const handle = (query: PermissionState, request: PermissionState) => {
    const calls: string[] = [];
    const h = Object.assign(new FakeDir(), {
      queryPermission: async () => (calls.push('query'), query),
      requestPermission: async () => (calls.push('request'), request),
    });
    return { h, calls };
  };
  it('已授權：不跳提示', async () => {
    const { h, calls } = handle('granted', 'denied');
    expect(await ensurePermission(h, true)).toBe(true);
    expect(calls).toEqual(['query']);
  });
  it('需要詢問：ask 才跳提示；依使用者的決定', async () => {
    expect(await ensurePermission(handle('prompt', 'granted').h, true)).toBe(true);
    expect(await ensurePermission(handle('prompt', 'denied').h, true)).toBe(false);
    const quiet = handle('prompt', 'granted');
    expect(await ensurePermission(quiet.h, false)).toBe(false);
    expect(quiet.calls).toEqual(['query']);
  });
});

describe('IndexedDB（fake-indexeddb）', () => {
  it('詞彙庫存取、覆蓋，重新開啟後仍在', async () => {
    const factory = new IDBFactory();
    const a = new IndexedDbLexicon(factory);
    const e: LexiconEntry = { key: 'en:x', lang: 'en', surface: 'x', kind: 'vocab', meaning_zh: '義', level: 'B1', file: '單字/en/x.md', createdAt: 1, occurrences: [], noteStatus: 'learning' };
    await a.put(e);
    await a.put({ ...e, meaning_zh: '新' });
    a.close();
    const b = new IndexedDbLexicon(factory);
    expect(await b.get('en:x')).toMatchObject({ meaning_zh: '新' });
    expect(await b.get('en:y')).toBeNull();
    expect(await b.all()).toHaveLength(1);
  });

  it('資料夾 handle：存、取、清除', async () => {
    const factory = new IDBFactory();
    expect(await loadVaultHandle(factory)).toBeNull();
    await saveVaultHandle({ name: '語言筆記' } as unknown as DirectoryHandleLike, factory);
    expect((await loadVaultHandle(factory))?.name).toBe('語言筆記');
    await clearVaultHandle(factory);
    expect(await loadVaultHandle(factory)).toBeNull();
  });
});
