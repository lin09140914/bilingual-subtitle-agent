import { beforeEach, describe, expect, it } from 'vitest';
import type { StudyNote } from '../../src/agent/enrich';
import { InMemoryKnownWords } from '../../src/agent/known-words';
import type { Session } from '../../src/shared/types';
import { InMemoryVault, safeSegments } from '../../src/vault/fs';
import { InMemoryLexicon } from '../../src/vault/lexicon';
import { BLOCK_END, parseStatus, relativeHref, safeFileStem, upsertBlock, WORD_LIST_PATH } from '../../src/vault/render';
import { isCollectedElsewhere, saveToVault, syncStatuses, type SaveInput, type VaultDeps } from '../../src/vault/save';

const session = (id: string, title: string): Session => ({
  id,
  url: `https://www.youtube.com/watch?v=${id}`,
  title,
  startedAt: 0,
  sourceLang: 'en',
  targetLang: 'zh',
});
const item = (surface: string, over: Partial<StudyNote> = {}): StudyNote => ({
  kind: 'vocab',
  surface,
  meaning_zh: `${surface}的意思`,
  level: 'B2',
  example: `We say ${surface} here.`,
  segmentId: 's1',
  videoTimeSec: 42,
  detail: {
    usage: `${surface} 的用法`,
    examples: [{ text: `Another ${surface} example.`, zh: '另一個例句。' }],
    dialogue: { situation: '開會時', lines: [{ speaker: 'A', text: `Is it ${surface}?`, zh: '是嗎？' }, { speaker: 'B', text: 'Yes.', zh: '是。' }] },
  },
  ...over,
});
const input = (id: string, title: string, items: StudyNote[], day = 30): SaveInput => ({
  session: session(id, title),
  level: 'B1',
  langPair: ['en', 'zh'],
  items,
  created: new Date(2026, 10, day),
});

let vault: InMemoryVault;
let deps: VaultDeps & { lexicon: InMemoryLexicon; known: InMemoryKnownWords };
beforeEach(() => {
  vault = new InMemoryVault();
  deps = { fs: vault, lexicon: new InMemoryLexicon(), known: new InMemoryKnownWords() };
});
const file = (path: string) => vault.files.get(path) ?? '';

describe('saveToVault：第一次', () => {
  it('建立本次筆記、每個詞一則詞彙筆記、單字表，彼此用相對連結互連', async () => {
    const r = await saveToVault(input('v1', 'System Design', [item('latency'), item('cut down on', { kind: 'idiom' })]), deps);
    expect(r).toEqual({ sessionNote: '筆記/2026-11-30 System Design.md', newWords: 2, reviewedWords: 0, totalWords: 2, renamed: 0 });
    expect([...vault.files.keys()].sort()).toEqual([
      '單字/en/cut down on.md',
      '單字/en/latency.md',
      '單字表.md',
      '筆記/2026-11-30 System Design.md',
    ]);

    const note = file(r.sessionNote);
    expect(note).toContain('title: System Design');
    expect(note).toContain('level: B1');
    expect(note).toContain('session: v1');
    expect(note).toContain('## 單字');
    expect(note).toContain(`**[latency](../${encodeURIComponent('單字')}/en/latency.md)**`);
    expect(note).toContain('[00:42](https://www.youtube.com/watch?v=v1&t=42s)');
    expect(note).not.toContain('之前學過');

    const word = file('單字/en/latency.md');
    expect(word).toContain('type: vocab-note');
    expect(word).toContain('status: learning');
    expect(word).toContain('## 怎麼用');
    expect(word).toContain('## 例句（AI 生成）');
    expect(word).toContain('## 對話範例（AI 生成）');
    expect(word).toContain('## 在影片中出現（原句）');
    expect(word).toContain('We say latency here.');
    expect(word).toContain('## 我的筆記');

    const list = file(WORD_LIST_PATH);
    expect(list).toContain('共 2 個：學習中 2、已掌握 0');
    expect(list).toContain(`| [latency](${encodeURIComponent('單字')}/en/latency.md) |`);
    expect(list).toContain('## 學習中：英文（2）');
  });
});

describe('重複的詞：不再重複列內容，改成連結', () => {
  it('第二部影片又出現：本次筆記只在「之前學過」放連結，詞彙筆記累積原句，單字表出現次數 2', async () => {
    await saveToVault(input('v1', 'First', [item('latency')]), deps);
    const r = await saveToVault(
      input('v2', 'Second', [item('latency', { example: 'Latency matters again.', videoTimeSec: 5, detail: undefined }), item('throughput')]),
      deps,
    );
    expect(r).toMatchObject({ newWords: 1, reviewedWords: 1, totalWords: 2 });

    const note = file(r.sessionNote);
    expect(note).toContain('## 之前學過（本次又出現）');
    const reviewed = note.split('## 之前學過（本次又出現）')[1] as string;
    expect(reviewed).toContain('[latency](');
    expect(reviewed).toContain('[00:05](https://www.youtube.com/watch?v=v2&t=5s)');
    expect(note).not.toContain('latency 的用法'); // 內容不重複
    expect(note).not.toContain('latency的意思');
    expect(note).toContain('throughput 的用法'); // 新詞照常列

    const word = file('單字/en/latency.md');
    expect(word).toContain('We say latency here.');
    expect(word).toContain('Latency matters again.');
    expect(word).toContain('latency 的用法'); // 原有延伸內容保留
    expect([...vault.files.keys()].filter((k) => k.startsWith('單字/'))).toHaveLength(2);
    expect(file(WORD_LIST_PATH)).toMatch(/\[latency\]\([^)]*\) \|[^\n]*\| 2 \|/);
  });

  it('大小寫、標點不同視為同一個詞；同一批裡重複只收一次', async () => {
    const r = await saveToVault(input('v1', 'T', [item('Latency'), item('latency!', { kind: 'idiom' })]), deps);
    expect(r.newWords).toBe(1);
    expect(await deps.lexicon.all()).toHaveLength(1);
  });

  it('同一次擷取重新產生：仍算新詞、不產生重複紀錄、沿用同一個筆記檔（隔天重做也是）', async () => {
    const first = await saveToVault(input('v1', 'T', [item('latency')], 30), deps);
    const again = await saveToVault(input('v1', 'T', [item('latency')], 31), deps);
    expect(again.sessionNote).toBe(first.sessionNote);
    expect(again).toMatchObject({ newWords: 1, reviewedWords: 0 });
    expect((await deps.lexicon.all())[0]?.occurrences).toHaveLength(1);
    expect([...vault.files.keys()].filter((k) => k.startsWith('筆記/'))).toHaveLength(1);
  });

  it('不同擷取、同標題同一天：筆記檔加序號，不互相覆蓋', async () => {
    const a = await saveToVault(input('v1', 'Same', [item('one')]), deps);
    const b = await saveToVault(input('v2', 'Same', [item('two')]), deps);
    expect(b.sessionNote).toBe('筆記/2026-11-30 Same (2).md');
    expect(file(a.sessionNote)).toContain('[one]');
  });

  it('isCollectedElsewhere：只有「別次收錄且已有延伸內容」才不用再生成', async () => {
    await saveToVault(input('v1', 'T', [item('latency'), item('bare', { detail: undefined })]), deps);
    expect(await isCollectedElsewhere(deps.lexicon, 'en', item('Latency'), 'v2')).toBe(true);
    expect(await isCollectedElsewhere(deps.lexicon, 'en', item('latency'), 'v1')).toBe(false); // 同一次
    expect(await isCollectedElsewhere(deps.lexicon, 'en', item('bare'), 'v2')).toBe(false); // 沒有延伸內容，補生成
    expect(await isCollectedElsewhere(deps.lexicon, 'ja', item('latency'), 'v2')).toBe(false);
  });
});

describe('不破壞使用者的內容', () => {
  it('使用者在詞彙筆記與本次筆記寫的內容、改過的 frontmatter，重新產生後都還在', async () => {
    const r = await saveToVault(input('v1', 'T', [item('latency')]), deps);
    const path = '單字/en/latency.md';
    await vault.write(path, file(path).replace('---\n# ', 'aliases: [lag]\n---\n# ') + '我自己的聯想：跟「延遲」有關\n');
    await vault.write(r.sessionNote, `${file(r.sessionNote)}這部影片很棒\n`);
    await saveToVault(input('v2', 'U', [item('latency', { example: 'New one.' })]), deps);
    await saveToVault(input('v1', 'T', [item('latency')]), deps);
    expect(file(path)).toContain('aliases: [lag]');
    expect(file(path)).toContain('我自己的聯想');
    expect(file(path)).toContain('New one.');
    expect(file(r.sessionNote)).toContain('這部影片很棒');
    expect(file(path).split('<!-- agent:start')).toHaveLength(2); // 受管區塊只有一個
  });

  it('資料夾裡本來就有同名的使用者檔案：不覆蓋，改用加序號的檔名', async () => {
    await vault.write('單字/en/latency.md', '# 我手寫的筆記\n');
    await saveToVault(input('v1', 'T', [item('latency')]), deps);
    expect(file('單字/en/latency.md')).toBe('# 我手寫的筆記\n');
    expect(file('單字/en/latency 2.md')).toContain('type: vocab-note');
  });

  it('upsertBlock：沒有舊檔 / 換掉區塊 / 區塊被刪掉時只在後面補上', () => {
    const created = upsertBlock(null, '# H', 'v1', '## 我的筆記');
    expect(created).toContain('v1');
    const replaced = upsertBlock(`${created}尾巴\n`, '# H', 'v2 $& $1');
    expect(replaced).toContain('v2 $& $1'); // 內容中的 $ 不會被當成取代語法
    expect(replaced).not.toContain('\nv1\n');
    expect(replaced).toContain('尾巴');
    const appended = upsertBlock('# 使用者重寫過的檔案\n', '# H', 'v3');
    expect(appended.startsWith('# 使用者重寫過的檔案\n')).toBe(true);
    expect(appended).toContain(BLOCK_END);
  });
});

describe('在 Obsidian 改狀態 → 同步回 Memory', () => {
  it('status 改 known → 標記已掌握、單字表移到「已掌握」；改回 learning → 取消', async () => {
    await saveToVault(input('v1', 'T', [item('latency'), item('throughput')]), deps);
    const path = '單字/en/latency.md';
    await vault.write(path, file(path).replace('status: learning', 'status: known'));
    expect(await syncStatuses(deps)).toBe(1);
    expect(await deps.known.isKnown('en', 'latency')).toBe(true);
    await saveToVault(input('v2', 'U', [item('queue')]), deps);
    expect(file(WORD_LIST_PATH)).toContain('## 已掌握（1）');
    expect(file(WORD_LIST_PATH)).toContain('學習中 2、已掌握 1');

    await vault.write(path, file(path).replace('status: known', 'status: learning'));
    await syncStatuses(deps);
    expect(await deps.known.isKnown('en', 'latency')).toBe(false);
  });

  it('用其他方式標記的已掌握，不會因為筆記仍是 learning 而被取消', async () => {
    await saveToVault(input('v1', 'T', [item('latency')]), deps);
    await deps.known.markKnown('en', 'latency');
    await syncStatuses(deps);
    expect(await deps.known.isKnown('en', 'latency')).toBe(true);
  });

  it('parseStatus', () => {
    expect(parseStatus('---\nstatus: known\n---\n')).toBe('known');
    expect(parseStatus('---\nstatus: "已掌握"\n---\n')).toBe('known');
    expect(parseStatus('---\nstatus: learning\n---\n')).toBe('learning');
    expect(parseStatus('# 沒有 frontmatter\nstatus: known\n')).toBeNull();
  });
});

describe('檔名與路徑安全', () => {
  it('safeFileStem 去掉不允許的字元與 Windows 保留名', () => {
    expect(safeFileStem('a/b\\c:d*e?f"g<h>i|j#k^l[m]n')).toBe('a b c d e f g h i j k l m n');
    expect(safeFileStem('  ..hidden.. ')).toBe('hidden');
    expect(safeFileStem('CON')).toBe('CON_');
    expect(safeFileStem('///')).toBe('未命名');
    expect(safeFileStem('x'.repeat(200)).length).toBe(80);
    expect(safeFileStem('～と引き換えに')).toBe('～と引き換えに');
  });

  it('惡意標題不能跳出資料夾或碰到 .obsidian', async () => {
    const r = await saveToVault(input('v1', '../../.obsidian/app', [item('../x')]), deps);
    expect(r.sessionNote.startsWith('筆記/2026-11-30 ')).toBe(true);
    for (const path of vault.files.keys()) {
      expect(path.split('/').some((p) => p.startsWith('.'))).toBe(false);
    }
  });

  it('safeSegments 拒絕危險路徑', () => {
    for (const bad of ['../a', 'a/../b', '.obsidian/app.json', 'a//b', '', 'a\\b', './a']) {
      expect(() => safeSegments(bad), bad).toThrow();
    }
    expect(safeSegments('單字/en/a b.md')).toEqual(['單字', 'en', 'a b.md']);
  });

  it('relativeHref：相對路徑、空白與括號編碼', () => {
    expect(relativeHref('單字表.md', '單字/en/cut (down).md')).toBe(`${encodeURIComponent('單字')}/en/cut%20%28down%29.md`);
    expect(relativeHref('筆記/a.md', '單字/en/x.md')).toBe(`../${encodeURIComponent('單字')}/en/x.md`);
    expect(relativeHref('單字/en/x.md', '筆記/a.md')).toBe(`../../${encodeURIComponent('筆記')}/a.md`);
  });
});
