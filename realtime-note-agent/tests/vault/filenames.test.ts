// 檔名規則：模擬瀏覽器資料夾寫入（File System Access）的拒絕行為。
// 真機回報："Failed to execute 'getFileHandle' on 'FileSystemDirectoryHandle': Name is not allowed."（寫到一半整次失敗）。
import { describe, expect, it } from 'vitest';
import type { StudyNote } from '../../src/agent/enrich';
import { DEFAULT_LEVELS } from '../../src/agent/level-settings';
import { InMemoryKnownWords } from '../../src/agent/known-words';
import type { HistoryRecord } from '../../src/history/store';
import { MockLLMProvider } from '../../src/llm/mock-provider';
import { generateNotesForRecord } from '../../src/notes/generate';
import type { LLMRequest } from '../../src/shared/llm';
import { InMemoryVault, isNameRejected } from '../../src/vault/fs';
import { InMemoryLexicon } from '../../src/vault/lexicon';
import { safeFileStem } from '../../src/vault/render';
import { saveToVault, type VaultDeps } from '../../src/vault/save';

/** Chromium base/i18n/file_util_icu.cc 的規則（含 Windows 的短檔名檢查） */
function chromeAllows(name: string): boolean {
  if (name === '' || name === '.' || name === '..') return false;
  if (/["*/:<>?\\|]|[\p{Cc}\p{Cf}\p{Noncharacter_Code_Point}]/u.test(name)) return false;
  const chars = [...name];
  const badEnd = /^[\s.~]$/u;
  if (badEnd.test(chars[0] as string) || badEnd.test(chars.at(-1) as string)) return false;
  const [base = '', ext = '', ...rest] = name.split('.');
  const shortName = name.length <= 12 && name.includes('~') && !/[\s"/[\]:+|<>=;?,*\\]/.test(name) && rest.length === 0 && base.length >= 1 && base.length <= 8 && ext.length <= 3;
  return !shortName;
}

/** 對不合法名稱丟出和瀏覽器一樣的 TypeError；`extraBan` 模擬我們不知道的規則 */
class StrictVault extends InMemoryVault {
  constructor(private readonly extraBan: (name: string) => boolean = () => false) {
    super();
  }
  private check(path: string): void {
    for (const name of path.split('/')) {
      if (!chromeAllows(name) || this.extraBan(name)) {
        throw new TypeError("Failed to execute 'getFileHandle' on 'FileSystemDirectoryHandle': Name is not allowed.");
      }
    }
  }
  override async read(path: string) {
    this.check(path);
    return super.read(path);
  }
  override async write(path: string, content: string) {
    this.check(path);
    return super.write(path, content);
  }
}

const NASTY = [
  '~てしまう', 'てしまう~', '~', '～てもらう', '〜ながら', 'a~1', '.hidden', 'trailing.', ' spaced ', '　全形空白　',
  'zero​width', 'rtl‮override', 'soft­hyphen', 'bom﻿x', 'ctrl\u0007x', 'tab\tx', 'q?a*b:c|d<e>f"g', 'a/b\\c',
  'non￿char', 'CON', 'aux. verbs', 'nul', 'COM1', '😀'.repeat(100), '𠮷'.repeat(79) + '~', 'x'.repeat(79) + '. y', '-って言うなら', '～んの？',
];

describe('safeFileStem 符合瀏覽器的檔名規則', () => {
  it('模擬規則本身：重現真機的拒絕情況', () => {
    expect(chromeAllows('~てしまう.md')).toBe(false); // 舊寫法產生的檔名
    expect(chromeAllows('～てもらう.md')).toBe(true); // 全形波浪號沒問題（真機也寫成功）
  });

  it.each(NASTY)('%j → 合法檔名', (name) => {
    const stem = safeFileStem(name);
    expect(chromeAllows(`${stem}.md`), JSON.stringify(stem)).toBe(true);
    expect(chromeAllows(stem), JSON.stringify(stem)).toBe(true); // 也可能當資料夾名
    expect(/\p{Cs}/u.test(stem)).toBe(false); // 沒有被切半的代理對
    expect(/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(stem)).toBe(false);
  });

  it('波浪號換成全形，保留文法詞的意思', () => {
    expect(safeFileStem('~てしまう')).toBe('～てしまう');
  });
});

const item = (surface: string): StudyNote => ({
  kind: 'grammar', surface, meaning_zh: '義', level: 'N3', example: surface, segmentId: 's',
  detail: { usage: '用法', examples: [] },
});
const input = (items: StudyNote[]) => ({
  session: { id: 'v1', url: 'https://example.com/v', title: '~標題‎. ', startedAt: 0, sourceLang: 'ja' as const, targetLang: 'zh' as const },
  level: 'N3' as const,
  langPair: ['ja', 'zh'] as ['ja', 'zh'],
  items,
  created: new Date(2026, 10, 30),
});

describe('寫入在嚴格的檔名規則下不會中斷', () => {
  it('含波浪號、隱形字元的詞與標題：全部寫成功，之後同步、重建單字表也沒問題', async () => {
    const fs = new StrictVault();
    const deps: VaultDeps = { fs, lexicon: new InMemoryLexicon(), known: new InMemoryKnownWords() };
    const r = await saveToVault(input([item('普通'), item('~てしまう'), item('a​b'), item('~')]), deps);
    expect(r).toMatchObject({ newWords: 4, renamed: 0, totalWords: 4 });
    expect(fs.files.has('單字/ja/～てしまう.md')).toBe(true);
    expect(fs.files.has(r.sessionNote)).toBe(true);
  });

  it('遇到我們不知道的規則：該詞改用代號檔名，其餘照常，連結指向實際寫出的檔案', async () => {
    const fs = new StrictVault((name) => name.includes('禁'));
    const deps: VaultDeps = { fs, lexicon: new InMemoryLexicon(), known: new InMemoryKnownWords() };
    const r = await saveToVault(input([item('一'), item('禁止詞'), item('三')]), deps);
    expect(r).toMatchObject({ newWords: 3, renamed: 1 });
    const renamed = (await deps.lexicon.all()).find((e) => e.surface === '禁止詞');
    expect(renamed?.file).toMatch(/^單字\/ja\/詞-[0-9a-z]+\.md$/);
    expect(fs.files.get(renamed!.file)).toContain('# 禁止詞');
    expect(fs.files.get(r.sessionNote)).toContain(renamed!.file.split('/').at(-1)!.replace('詞', encodeURIComponent('詞')));
  });

  it('權限等其他錯誤照樣丟出，不會被當成檔名問題吞掉', async () => {
    const denied = Object.assign(new Error('The request is not allowed'), { name: 'NotAllowedError' });
    expect(isNameRejected(denied)).toBe(false);
    const fs = new InMemoryVault();
    fs.write = async () => {
      throw denied;
    };
    await expect(saveToVault(input([item('一')]), { fs, lexicon: new InMemoryLexicon(), known: new InMemoryKnownWords() })).rejects.toThrow('not allowed');
  });
});

describe('寫到一半失敗後重試', () => {
  const record: HistoryRecord = {
    id: 'v1', url: 'https://example.com/v', title: 'T', startedAt: 0, endedAt: 1, sourceLang: 'en', targetLang: 'zh', mode: 'realtime', segmentCount: 1,
    segments: [{ id: 's1', sessionId: 'v1', tStartMs: 0, tEndMs: 1, text: 'alpha beta gamma', lang: 'en', translations: {}, status: 'done' }],
    clock: [],
  };
  const model = () =>
    new MockLLMProvider({
      handler: (req: LLMRequest) => {
        const body = JSON.parse(req.user) as { items?: Array<{ n: number; item: string }> };
        return body.items
          ? JSON.stringify({ details: body.items.map((i) => ({ n: i.n, usage: `${i.item} usage`, examples: [] })) })
          : JSON.stringify({ items: ['alpha', 'beta', 'gamma'].map((w) => ({ kind: 'vocab', surface: w, meaning_zh: '義', level: 'C1', example: 'alpha beta gamma', segmentId: 's1' })) });
      },
    });

  it('失敗時回傳分析結果與原因（不丟掉）；重試時已寫好的詞不再生成解說', async () => {
    const fs = new InMemoryVault();
    const realWrite = fs.write.bind(fs);
    let broken = true;
    fs.write = async (path, content) => {
      if (broken && path.endsWith('gamma.md')) throw new Error('磁碟滿了');
      return realWrite(path, content);
    };
    const deps = { fs, lexicon: new InMemoryLexicon(), known: new InMemoryKnownWords(), levels: DEFAULT_LEVELS, now: () => new Date(2026, 10, 30) };

    const first = await generateNotesForRecord(record, { ...deps, llm: model() });
    expect(first.saved).toBeNull();
    expect(first.saveError).toBe('磁碟滿了');
    expect(first.result.markdown).toContain('gamma usage'); // 結果還在，可以下載

    broken = false;
    const llm = model();
    const second = await generateNotesForRecord(record, { ...deps, llm });
    expect(second.saveError).toBeUndefined();
    expect(second.result.report.enrichment).toMatchObject({ done: 1, skipped: 2 }); // 只補 gamma
    expect(second.saved).toMatchObject({ newWords: 3 });
    const note = fs.files.get(second.saved!.sessionNote) as string;
    expect(note).toContain('alpha usage'); // 沿用的解說仍在筆記裡
    expect(note).toContain('gamma usage');

    // 成功存過之後重做同一次擷取：照常重新生成（例如換比較好的模型）
    const third = await generateNotesForRecord(record, { ...deps, llm: model() });
    expect(third.result.report.enrichment).toMatchObject({ done: 3, skipped: 0 });
  });
});
