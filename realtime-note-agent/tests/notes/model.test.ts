import { describe, expect, it } from 'vitest';
import { listOllamaModels, pickNotesModel } from '../../src/notes/model';

describe('pickNotesModel', () => {
  const both = ['qwen3.5:9b', 'qwen3.5:4b'];
  it('沒選過：有 9b 就用 9b，沒有就退回翻譯用的模型', () => {
    expect(pickNotesModel(both, undefined, 'qwen3.5:4b')).toBe('qwen3.5:9b');
    expect(pickNotesModel(['qwen3.5:4b'], undefined, 'qwen3.5:4b')).toBe('qwen3.5:4b');
  });
  it('使用者選過且還在就用它；已被移除就重新挑', () => {
    expect(pickNotesModel(both, 'qwen3.5:4b', 'x')).toBe('qwen3.5:4b');
    expect(pickNotesModel(both, 'gone:1b', 'x')).toBe('qwen3.5:9b');
  });
  it('列不出模型（Ollama 沒開）時保留使用者的選擇', () => {
    expect(pickNotesModel([], 'mine:7b', 'qwen3.5:4b')).toBe('mine:7b');
    expect(pickNotesModel([], undefined, 'qwen3.5:4b')).toBe('qwen3.5:4b');
  });
});

describe('listOllamaModels', () => {
  const json = (o: unknown, status = 200) => (async () => new Response(JSON.stringify(o), { status })) as typeof fetch;
  it('回傳名稱', async () => {
    expect(await listOllamaModels('http://x/', json({ models: [{ name: 'a' }, { name: 'b' }] }))).toEqual(['a', 'b']);
  });
  it('錯誤一律回傳空陣列', async () => {
    expect(await listOllamaModels('http://x', json({}, 403))).toEqual([]);
    expect(await listOllamaModels('http://x', (async () => { throw new TypeError('x'); }) as typeof fetch)).toEqual([]);
  });
});
