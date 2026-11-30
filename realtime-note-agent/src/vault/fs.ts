// 筆記資料夾的讀寫介面：記憶體實作（測試）＋ File System Access API 實作（使用者選的資料夾）。
// 只需要「讀文字、寫文字」兩個操作；路徑一律是相對於所選資料夾的 `a/b/c.md`。

export interface VaultFs {
  /** 檔案不存在回傳 null */
  read(path: string): Promise<string | null>;
  /** 自動建立中間資料夾；整個覆蓋 */
  write(path: string, content: string): Promise<void>;
}

/**
 * 拆路徑並擋掉危險段落：空段、`.`、`..`、反斜線、以及任何以點開頭的名稱
 * （`.obsidian/` 等設定資料夾絕對不能被碰到）。
 */
export function safeSegments(path: string): string[] {
  const parts = path.split('/');
  if (parts.some((p) => p === '' || p.startsWith('.') || p.includes('\\'))) {
    throw new Error(`不允許的路徑：${path}`);
  }
  return parts;
}

/** 瀏覽器拒絕這個檔名（TypeError "Name is not allowed."）。權限不足是另一種錯誤，不算。 */
export const isNameRejected = (e: unknown): boolean => e instanceof Error && e.name === 'TypeError' && /name is not allowed/i.test(e.message);

export class InMemoryVault implements VaultFs {
  readonly files = new Map<string, string>();

  async read(path: string): Promise<string | null> {
    return this.files.get(safeSegments(path).join('/')) ?? null;
  }
  async write(path: string, content: string): Promise<void> {
    this.files.set(safeSegments(path).join('/'), content);
  }
}

// File System Access API 的最小型別（lib.dom 沒有完整宣告）
export interface FileHandleLike {
  getFile(): Promise<{ text(): Promise<string> }>;
  createWritable(): Promise<{ write(data: string): Promise<void>; close(): Promise<void> }>;
}
export interface DirectoryHandleLike {
  readonly name: string;
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<DirectoryHandleLike>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<FileHandleLike>;
  queryPermission?(descriptor: { mode: 'readwrite' }): Promise<PermissionState>;
  requestPermission?(descriptor: { mode: 'readwrite' }): Promise<PermissionState>;
}

const isNotFound = (e: unknown): boolean => e instanceof Error && e.name === 'NotFoundError';

export class DirectoryVault implements VaultFs {
  constructor(private readonly root: DirectoryHandleLike) {}

  private async dir(parts: string[], create: boolean): Promise<DirectoryHandleLike> {
    let d = this.root;
    for (const p of parts) d = await d.getDirectoryHandle(p, { create });
    return d;
  }

  async read(path: string): Promise<string | null> {
    const parts = safeSegments(path);
    const name = parts.pop() as string;
    try {
      const file = await (await this.dir(parts, false)).getFileHandle(name);
      return await (await file.getFile()).text();
    } catch (e) {
      if (isNotFound(e)) return null;
      throw e;
    }
  }

  async write(path: string, content: string): Promise<void> {
    const parts = safeSegments(path);
    const name = parts.pop() as string;
    const file = await (await this.dir(parts, true)).getFileHandle(name, { create: true });
    const w = await file.createWritable();
    await w.write(content);
    await w.close();
  }
}

/**
 * 取得讀寫權限。`ask` 為 true 時會跳出授權提示，必須在使用者點擊的當下呼叫。
 * 瀏覽器重開後權限可能回到「詢問」，所以每次要寫入前都要檢查。
 */
export async function ensurePermission(handle: DirectoryHandleLike, ask: boolean): Promise<boolean> {
  const descriptor = { mode: 'readwrite' as const };
  if (!handle.queryPermission) return true;
  if ((await handle.queryPermission(descriptor)) === 'granted') return true;
  if (!ask || !handle.requestPermission) return false;
  return (await handle.requestPermission(descriptor)) === 'granted';
}
