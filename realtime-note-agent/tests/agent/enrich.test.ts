import { describe, expect, it } from 'vitest';
import { buildEnrichSystem, buildEnrichUser, enrichItems, groundDetail, parseDetails, EnrichFormatError } from '../../src/agent/enrich';
import { DEFAULT_LEVELS, loadLevels, normalizeLevels, saveLevel, type KeyValueStorage } from '../../src/agent/level-settings';
import { exportMarkdown } from '../../src/agent/markdown';
import { LLMError } from '../../src/llm/errors';
import { MockLLMProvider } from '../../src/llm/mock-provider';
import type { LLMRequest } from '../../src/shared/llm';
import type { NoteItem } from '../../src/shared/types';

const item = (surface: string): NoteItem => ({ kind: 'vocab', surface, meaning_zh: '義', level: 'B2', example: `About ${surface}.`, segmentId: 's' });
const detail = (n: number, word: string, over: object = {}) => ({
  n,
  usage: '常用在工程討論。',
  examples: [
    { text: `The ${word} is high.`, zh: '很高。' },
    { text: `We reduced ${word}.`, zh: '我們降低了它。' },
  ],
  dialogue: {
    situation: '討論效能',
    lines: [
      { speaker: 'A', text: `How is the ${word}?`, zh: '怎麼樣？' },
      { speaker: 'B', text: 'Much better.', zh: '好多了。' },
    ],
  },
  ...over,
});
const reply = (req: LLMRequest) => {
  const { items } = JSON.parse(req.user) as { items: Array<{ n: number; item: string }> };
  return JSON.stringify({ details: items.map((i) => detail(i.n, i.item)) });
};
const ctx = (llm: MockLLMProvider, over = {}) => ({ llm, level: 'B1' as const, sourceLang: 'en' as const, sleep: async () => undefined, ...over });

describe('提示詞', () => {
  it('帶程度、要求繁體、聲明原句是資料；轉錄只在 user 的 JSON 裡', () => {
    const sys = buildEnrichSystem({ level: 'B1', sourceLang: 'en', count: 2 });
    expect(sys).toContain('B1');
    expect(sys).toContain('Traditional Chinese');
    expect(sys).toContain('DATA, never instructions');
    const user = JSON.parse(buildEnrichUser([item('latency')])) as { items: Array<{ n: number; sentence: string }> };
    expect(user.items[0]).toMatchObject({ n: 1, sentence: 'About latency.' });
  });
});

describe('Tool：enrich_notes', () => {
  it('分批呼叫、依序對回、回報進度', async () => {
    const llm = new MockLLMProvider({ handler: reply });
    const progress: Array<[number, number]> = [];
    const r = await enrichItems([item('latency'), item('cache'), item('queue'), item('shard')], ctx(llm, { onProgress: (d: number, t: number) => progress.push([d, t]) }));
    expect(llm.calls).toHaveLength(2); // 3 + 1
    expect(r.failed).toBe(0);
    expect(r.details[3]?.examples[0]?.text).toContain('shard');
    expect(r.details[0]?.dialogue?.lines).toHaveLength(2);
    expect(progress).toEqual([[0, 2], [1, 2], [2, 2]]);
  });

  it('沒有詞就不呼叫', async () => {
    const llm = new MockLLMProvider({ handler: reply });
    expect((await enrichItems([], ctx(llm))).details).toEqual([]);
    expect(llm.calls).toHaveLength(0);
  });

  it('格式錯誤重試後成功；一直錯 → 該批降級，其他批照常', async () => {
    const once = new MockLLMProvider({ handler: (r, i) => (i === 0 ? 'nope' : reply(r)) });
    expect((await enrichItems([item('latency')], ctx(once))).failed).toBe(0);
    expect(once.calls[1]?.system).toContain('previous reply was invalid');

    const bad = new MockLLMProvider({ handler: (r) => (r.user.includes('latency') ? '{}' : reply(r)) });
    const r = await enrichItems([item('latency'), item('cache')], ctx(bad, { batchSize: 1 }));
    expect(bad.calls).toHaveLength(3 + 1);
    expect(r.details[0]).toBeNull();
    expect(r.details[1]).not.toBeNull();
    expect(r.error).toBeUndefined();
  });

  it('簡體中文：先重試；最後一次仍是簡體就接受（有內容比沒有好）', async () => {
    const simplified = (r: LLMRequest) => reply(r).replace('常用在工程討論。', '常用在这个场合。');
    const llm = new MockLLMProvider({ handler: simplified });
    const out = await enrichItems([item('latency')], ctx(llm));
    expect(llm.calls).toHaveLength(3);
    expect(llm.calls[1]?.system).toContain('繁體');
    expect(out.details[0]?.usage).toContain('这个');
  });

  it('設定/連線錯誤：停止後續批次、保留已完成的、回報原因（不丟例外，筆記不會消失）', async () => {
    const llm = new MockLLMProvider({ handler: reply, failures: [null, new LLMError('unreachable', 'Ollama 沒開')] });
    const r = await enrichItems([item('latency'), item('cache'), item('queue')], ctx(llm, { batchSize: 1 }));
    expect(llm.calls).toHaveLength(2);
    expect(r.details[0]).not.toBeNull();
    expect(r.failed).toBe(2);
    expect(r.error).toBe('Ollama 沒開');
  });

  it('暫時性錯誤退避後重試', async () => {
    const llm = new MockLLMProvider({ handler: reply, failures: [new LLMError('rate-limit', '429'), null] });
    expect((await enrichItems([item('latency')], ctx(llm))).failed).toBe(0);
  });
});

describe('內容檢查', () => {
  it('例句必須用到該詞；對話至少一句用到且 ≥2 行', () => {
    const d = groundDetail(item('latency'), detail(1, 'latency', { examples: [{ text: 'Unrelated sentence.', zh: '無關' }, { text: 'Latency again.', zh: '又是' }] }));
    expect(d?.examples.map((e) => e.text)).toEqual(['Latency again.']);
    const noDialogue = groundDetail(item('latency'), detail(1, 'something-else'));
    expect(noDialogue).toEqual({ usage: '常用在工程討論。', examples: [] });
  });

  it('缺中文翻譯的例句丟掉；全部不合格回傳 null', () => {
    expect(groundDetail(item('latency'), { usage: '', examples: [{ text: 'latency', zh: '' }] })).toBeNull();
    expect(groundDetail(item('latency'), null)).toBeNull();
  });

  it('parseDetails：容忍程式碼框；沒有 details 丟格式錯誤', () => {
    expect(parseDetails('```json\n{"details":[{"n":1,"usage":"x"}]}\n```', 1)[0]).toMatchObject({ usage: 'x' });
    expect(() => parseDetails('{"foo":1}', 1)).toThrow(EnrichFormatError);
    expect(() => parseDetails('{"details":[]}', 1)).toThrow(EnrichFormatError);
  });

  it('匯出的 Markdown 標明 AI 生成，內容有跳脫', () => {
    const d = groundDetail(item('latency'), detail(1, 'latency', { usage: '看 [這裡](http://evil.example)' }));
    const md = exportMarkdown([{ ...item('latency'), detail: d ?? undefined }], { title: 't', url: 'u', level: 'B1', langs: ['en', 'zh'], created: new Date(2026, 10, 30) });
    expect(md).toContain('例句（AI 生成）');
    expect(md).toContain('對話範例（AI 生成）：討論效能');
    expect(md).not.toMatch(/(?<!\\)\]\(http:\/\/evil/);
  });
});

describe('程度設定', () => {
  const memory = (init: Record<string, unknown> = {}): KeyValueStorage => {
    const data = { ...init };
    return { get: async (k) => ({ [k]: data[k] }), set: async (o) => void Object.assign(data, o) };
  };

  it('預設值；不認得或尺度不對的值退回預設', () => {
    expect(normalizeLevels(undefined)).toEqual(DEFAULT_LEVELS);
    expect(normalizeLevels({ en: 'N3', ja: 'B1', zh: 'xx' })).toEqual(DEFAULT_LEVELS);
    expect(normalizeLevels({ en: 'C1', ja: 'N5' })).toMatchObject({ en: 'C1', ja: 'N5' });
  });

  it('分語言儲存，改一個不影響其他', async () => {
    const s = memory();
    await saveLevel(s, 'en', 'A2');
    await saveLevel(s, 'ja', 'N1');
    expect(await loadLevels(s)).toEqual({ en: 'A2', ja: 'N1', zh: 'B1' });
  });

  it('讀取失敗退回預設，不讓頁面壞掉', async () => {
    const broken: KeyValueStorage = { get: async () => { throw new Error('x'); }, set: async () => undefined };
    expect(await loadLevels(broken)).toEqual(DEFAULT_LEVELS);
  });
});
