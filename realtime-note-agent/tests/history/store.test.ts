import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import { IndexedDbHistoryStore, InMemoryHistoryStore, type HistoryRecord, type HistoryStore } from '../../src/history/store';

const rec = (id: string, startedAt: number, extra: Partial<HistoryRecord> = {}): HistoryRecord => ({
  id,
  url: `https://example.com/${id}`,
  title: `影片 ${id}`,
  startedAt,
  endedAt: startedAt + 60_000,
  sourceLang: 'ja',
  targetLang: 'zh',
  mode: 'realtime',
  segmentCount: 1,
  segments: [{ id: 's1', sessionId: id, tStartMs: 0, tEndMs: 1000, text: 'こんにちは', lang: 'ja', translations: { zh: '你好' }, status: 'done' }],
  clock: [{ captureMs: 0, videoTimeSec: 10, rate: 1 }],
  ...extra,
});

const stores: Array<[string, (max?: number) => HistoryStore]> = [
  ['InMemoryHistoryStore', (max) => new InMemoryHistoryStore(max)],
  ['IndexedDbHistoryStore（fake-indexeddb）', (max) => new IndexedDbHistoryStore(new IDBFactory(), max)],
];

describe.each(stores)('%s', (_name, make) => {
  it('存 → 取回完整內容（逐字稿、譯文、影片時鐘）', async () => {
    const s = make();
    await s.save(rec('a', 1000));
    expect(await s.get('a')).toEqual(rec('a', 1000));
  });

  it('list 新的在前，且不含逐字稿與時鐘', async () => {
    const s = make();
    await s.save(rec('old', 1000));
    await s.save(rec('new', 3000));
    await s.save(rec('mid', 2000));
    const list = await s.list();
    expect(list.map((e) => e.id)).toEqual(['new', 'mid', 'old']);
    expect(list[0]).not.toHaveProperty('segments');
    expect(list[0]).not.toHaveProperty('clock');
    expect(list[0]).toMatchObject({ title: '影片 new', segmentCount: 1, mode: 'realtime' });
  });

  it('同 id 再存會覆蓋，不會多一筆', async () => {
    const s = make();
    await s.save(rec('a', 1000, { title: '舊標題' }));
    await s.save(rec('a', 1000, { title: '新標題' }));
    expect(await s.list()).toHaveLength(1);
    expect((await s.get('a'))?.title).toBe('新標題');
  });

  it('不同筆互不影響；取不到回 null；刪除只刪指定那筆', async () => {
    const s = make();
    await s.save(rec('a', 1000));
    await s.save(rec('b', 2000));
    expect(await s.get('zzz')).toBeNull();
    await s.delete('a');
    expect((await s.list()).map((e) => e.id)).toEqual(['b']);
    await s.delete('not-there'); // 不存在也不報錯
  });

  it('超過保留上限：刪掉最舊的', async () => {
    const s = make(3);
    for (let i = 1; i <= 5; i++) await s.save(rec(`r${i}`, i * 1000));
    expect((await s.list()).map((e) => e.id)).toEqual(['r5', 'r4', 'r3']);
    expect(await s.get('r1')).toBeNull();
  });

  it('clear 全部清空', async () => {
    const s = make();
    await s.save(rec('a', 1000));
    await s.save(rec('b', 2000));
    await s.clear();
    expect(await s.list()).toEqual([]);
  });

  it('取回的是副本：改它不會影響儲存內容', async () => {
    const s = make();
    await s.save(rec('a', 1000));
    const got = await s.get('a');
    if (!got) throw new Error('missing');
    got.title = '被改掉';
    got.segments.length = 0;
    expect((await s.get('a'))?.title).toBe('影片 a');
    expect((await s.get('a'))?.segments).toHaveLength(1);
  });
});
