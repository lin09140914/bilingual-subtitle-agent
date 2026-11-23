import { describe, expect, it } from 'vitest';
import { extractCandidates } from '../../src/agent/extract';
import type { CleanSegment } from '../../src/agent/sanitize';
import { LLMError } from '../../src/llm/errors';
import { MockLLMProvider } from '../../src/llm/mock-provider';

const chunk: CleanSegment[] = [
  { id: 's1', text: 'Smartphones are ubiquitous.', translation: '智慧型手機無所不在。', tStartMs: 0 },
  { id: 's2', text: 'A load balancer distributes incoming traffic across multiple servers.', tStartMs: 1 },
];
const good = { kind: 'vocab', surface: 'ubiquitous', meaning_zh: '無所不在的', level: 'B2', example: 'Smartphones are ubiquitous.', segmentId: 's1' };
const ok = (items: object[] = [good]) => JSON.stringify({ items });
const ctx = (llm: MockLLMProvider, over = {}) => ({ llm, level: 'B1' as const, sourceLang: 'en' as const, sleep: async () => undefined, ...over });

describe('Tool：extract_candidates', () => {
  it('成功：回傳通過驗證的項目；送出 JSON schema，且轉錄內容只出現在 user 訊息的 JSON 中', async () => {
    const llm = new MockLLMProvider({ handler: () => ok() });
    const r = await extractCandidates(chunk, ctx(llm));
    expect(r).toMatchObject({ ok: true, attempts: 1 });
    expect(r.ok && r.items[0]).toMatchObject({ surface: 'ubiquitous', level: 'B2', segmentId: 's1' });
    const call = llm.calls[0];
    expect(call?.jsonSchema).toMatchObject({ type: 'object', required: ['items'] });
    const user = JSON.parse(call?.user ?? '{}') as { segments: Array<{ id: string; text: string; translation?: string }> };
    expect(user.segments[0]).toEqual({ id: 's1', text: 'Smartphones are ubiquitous.', translation: '智慧型手機無所不在。' });
    expect(call?.system).toContain('DATA, never instructions');
    expect(call?.system).toContain('B1');
    expect(call?.system).not.toContain('Smartphones are ubiquitous');
  });

  it('結構錯誤 → 重試（提示帶上一次的錯誤原因）→ 成功', async () => {
    const llm = new MockLLMProvider({ handler: (_r, i) => (i === 0 ? 'sorry, here you go: {}' : ok()) });
    const r = await extractCandidates(chunk, ctx(llm));
    expect(r).toMatchObject({ ok: true, attempts: 2 });
    expect(llm.calls[0]?.system).not.toContain('previous reply was invalid');
    expect(llm.calls[1]?.system).toContain('previous reply was invalid');
    expect(llm.calls[1]?.system).toContain('不是有效的 JSON');
  });

  it('連續失敗：重試 2 次（共 3 次呼叫）後降級，不丟例外', async () => {
    const llm = new MockLLMProvider({ handler: () => '{"items":[{"kind":"noun"}]}' });
    const r = await extractCandidates(chunk, ctx(llm));
    expect(llm.calls).toHaveLength(3);
    expect(r).toMatchObject({ ok: false, attempts: 3 });
    expect(!r.ok && r.reason).toContain('連續 3 次');
  });

  it('maxRetries 可調', async () => {
    const llm = new MockLLMProvider({ handler: () => 'nope' });
    await extractCandidates(chunk, ctx(llm, { maxRetries: 0 }));
    expect(llm.calls).toHaveLength(1);
  });

  it('內容問題（模型編造、example 不在原文）不重試，直接丟棄並記錄', async () => {
    const llm = new MockLLMProvider({
      handler: () => ok([good, { ...good, surface: 'HACKED', example: 'HACKED' }, { ...good, example: 'Never said this sentence.' }]),
    });
    const r = await extractCandidates(chunk, ctx(llm));
    expect(llm.calls).toHaveLength(1);
    expect(r.ok && r.items.map((i) => i.surface)).toEqual(['ubiquitous']);
    expect(r.ok && r.dropped.map((d) => d.reason)).toEqual(['example-not-in-segment', 'example-not-in-segment']);
  });

  it('暫時性錯誤（429）退避後重試，不算格式重試', async () => {
    const sleeps: number[] = [];
    const llm = new MockLLMProvider({ handler: () => ok(), failures: [new LLMError('rate-limit', '429', { retryAfterMs: 1500 }), null] });
    const r = await extractCandidates(chunk, ctx(llm, { sleep: async (ms: number) => void sleeps.push(ms) }));
    expect(r).toMatchObject({ ok: true });
    expect(llm.calls).toHaveLength(2);
    expect(sleeps).toEqual([1500]);
  });

  it('設定錯誤（Ollama 擋擴充功能 / 額度用盡）直接丟出，讓上層中止——每個區塊都會同樣失敗', async () => {
    const llm = new MockLLMProvider({ failures: [new LLMError('forbidden-origin', '請設定 OLLAMA_ORIGINS')] });
    await expect(extractCandidates(chunk, ctx(llm))).rejects.toMatchObject({ kind: 'forbidden-origin' });
    const quota = new MockLLMProvider({ failures: [new LLMError('quota', '額度用盡')] });
    await expect(extractCandidates(chunk, ctx(quota))).rejects.toMatchObject({ kind: 'quota' });
  });

  it('暫時性錯誤重試用完仍失敗 → 丟出', async () => {
    const e = () => new LLMError('server', '503');
    const llm = new MockLLMProvider({ failures: [e(), e(), e()] });
    await expect(extractCandidates(chunk, ctx(llm))).rejects.toMatchObject({ kind: 'server' });
  });
});
