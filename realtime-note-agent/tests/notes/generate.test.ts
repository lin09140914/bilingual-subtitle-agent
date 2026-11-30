// 筆記中心整條流程：歷史紀錄 → Agent（抽取 + 延伸內容）→ 寫進資料夾。
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DEFAULT_LEVELS } from '../../src/agent/level-settings';
import { InMemoryKnownWords } from '../../src/agent/known-words';
import type { HistoryRecord } from '../../src/history/store';
import { MockLLMProvider } from '../../src/llm/mock-provider';
import { generateNotesForRecord, studyLang } from '../../src/notes/generate';
import type { LLMRequest } from '../../src/shared/llm';
import type { Segment } from '../../src/shared/types';
import { InMemoryVault } from '../../src/vault/fs';
import { InMemoryLexicon } from '../../src/vault/lexicon';

const fixture = JSON.parse(readFileSync('fixtures/transcript-en.sample.json', 'utf8')) as {
  segments: Array<Omit<Segment, 'sessionId' | 'status'>>;
};
const record = (id: string, title: string): HistoryRecord => ({
  id,
  url: `https://www.youtube.com/watch?v=${id}`,
  title,
  startedAt: 0,
  endedAt: 1,
  sourceLang: 'auto',
  targetLang: 'zh',
  mode: 'realtime',
  segmentCount: fixture.segments.length,
  segments: fixture.segments.map((s) => ({ ...s, sessionId: id, status: 'done' as const })),
  clock: [{ captureMs: 0, videoTimeSec: 100, rate: 1 }, { captureMs: 4000, videoTimeSec: 104, rate: 1 }],
});

const llm = () =>
  new MockLLMProvider({
    handler: (req: LLMRequest) => {
      const body = JSON.parse(req.user) as { segments?: unknown; items?: Array<{ n: number; item: string }> };
      if (body.items) {
        return JSON.stringify({
          details: body.items.map((i) => ({ n: i.n, usage: `${i.item} 用法`, examples: [{ text: `Use ${i.item} now.`, zh: '用。' }] })),
        });
      }
      return JSON.stringify({
        items: [
          { kind: 'vocab', surface: 'load balancer', meaning_zh: '負載平衡器', level: 'B2', example: 'A load balancer distributes incoming traffic across multiple servers.', segmentId: 's2' },
          { kind: 'vocab', surface: 'availability', meaning_zh: '可用性', level: 'B1', example: 'This improves availability', segmentId: 's3' },
        ],
      });
    },
  });

const setup = () => ({ known: new InMemoryKnownWords(), lexicon: new InMemoryLexicon(), fs: new InMemoryVault(), now: () => new Date(2026, 10, 30), sleep: async () => undefined });

describe('studyLang', () => {
  it('指定語言優先；auto 取逐字稿中最多的', () => {
    expect(studyLang({ sourceLang: 'ja', segments: [] })).toBe('ja');
    expect(studyLang(record('a', 't'))).toBe('en');
    expect(studyLang({ sourceLang: 'auto', segments: [] })).toBe('en');
  });
});

describe('generateNotesForRecord', () => {
  it('用使用者設定的程度；產生延伸內容並寫進資料夾', async () => {
    const deps = setup();
    const model = llm();
    const stages: string[] = [];
    const out = await generateNotesForRecord(record('v1', 'Talk'), { ...deps, llm: model, levels: { ...DEFAULT_LEVELS, en: 'B2' }, onStage: (t) => stages.push(t) });
    expect(out.level).toBe('B2');
    expect(out.result.items.map((i) => i.surface)).toEqual(['load balancer']); // B1 低於 B2，剔除
    expect(out.result.report.enrichment).toEqual({ done: 1, skipped: 0, failed: 0 });
    expect(out.saved).toMatchObject({ newWords: 1, reviewedWords: 0, totalWords: 1 });
    expect(deps.fs.files.get('單字/en/load balancer.md')).toContain('load balancer 用法');
    expect(deps.fs.files.get(out.saved!.sessionNote)).toContain('&t=103s'); // 影片時間由紀錄的時鐘內插
    expect(stages.some((s) => s.includes('例句'))).toBe(true);
  });

  it('第二次遇到收錄過的詞：不再向 LLM 要延伸內容，筆記只放連結', async () => {
    const deps = setup();
    await generateNotesForRecord(record('v1', 'One'), { ...deps, llm: llm(), levels: DEFAULT_LEVELS });
    const model = llm();
    const out = await generateNotesForRecord(record('v2', 'Two'), { ...deps, llm: model, levels: DEFAULT_LEVELS });
    expect(model.calls).toHaveLength(1); // 只有抽取，沒有延伸內容
    expect(out.result.report.enrichment).toEqual({ done: 0, skipped: 2, failed: 0 });
    expect(out.saved).toMatchObject({ newWords: 0, reviewedWords: 2 });
  });

  it('在詞彙筆記改成 known 後，下一次產生就不再列出該詞', async () => {
    const deps = setup();
    await generateNotesForRecord(record('v1', 'One'), { ...deps, llm: llm(), levels: DEFAULT_LEVELS });
    const path = '單字/en/availability.md';
    await deps.fs.write(path, (deps.fs.files.get(path) as string).replace('status: learning', 'status: known'));
    const out = await generateNotesForRecord(record('v2', 'Two'), { ...deps, llm: llm(), levels: DEFAULT_LEVELS });
    expect(out.result.items.map((i) => i.surface)).toEqual(['load balancer']);
    expect(out.result.report.knownRemoved).toBe(1);
  });

  it('沒選資料夾：不寫檔，回傳含延伸內容的單一 Markdown', async () => {
    const deps = setup();
    const out = await generateNotesForRecord(record('v1', 'Talk'), { ...deps, fs: null, llm: llm(), levels: DEFAULT_LEVELS });
    expect(out.saved).toBeNull();
    expect(out.result.markdown).toContain('怎麼用：load balancer 用法');
    expect(await deps.lexicon.all()).toEqual([]);
  });

  it('沒有逐字稿的紀錄：丟出清楚的錯誤', async () => {
    await expect(generateNotesForRecord({ ...record('v', 't'), segments: [] }, { ...setup(), llm: llm(), levels: DEFAULT_LEVELS })).rejects.toThrow('沒有任何逐字稿');
  });
});
