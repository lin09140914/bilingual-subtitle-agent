// 打真實本機 Ollama 的筆記 Agent 測試：預設跳過。
//   $env:OLLAMA_INTEGRATION='1'; $env:OLLAMA_MODEL='qwen3.5:4b'; npx vitest run tests/integration/ollama-notes-live.test.ts
// 驗證規格的完成條件：真實模型的輸出可通過 schema 驗證（沒有區塊被降級），並印出實際筆記讓人檢查品質。
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { InMemoryKnownWords } from '../../src/agent/known-words';
import { runNotesAgent, type NotesInput } from '../../src/agent/pipeline';
import { OllamaProvider } from '../../src/llm/ollama-provider';
import type { Level, Segment, Session } from '../../src/shared/types';

const enabled = process.env.OLLAMA_INTEGRATION === '1';
const model = process.env.OLLAMA_MODEL ?? 'qwen3.5:4b';

interface Fixture {
  session: Session;
  segments: Array<Omit<Segment, 'sessionId' | 'status'>>;
}
const load = (name: string, level: Level, langPair: NotesInput['langPair']): NotesInput => {
  const f = JSON.parse(readFileSync(`fixtures/${name}.json`, 'utf8')) as Fixture;
  return {
    session: f.session,
    segments: f.segments.map((s) => ({ ...s, sessionId: f.session.id, status: 'done' as const })),
    level,
    langPair,
  };
};

describe.runIf(enabled)(`真實 Ollama 筆記 Agent（${model}）`, () => {
  for (const [label, name, level, pair] of [
    ['英文逐字稿 · B1', 'transcript-en.sample', 'B1', ['en', 'zh']],
    ['日文逐字稿 · N3', 'transcript-ja.sample', 'N3', ['ja', 'zh']],
  ] as const) {
    it(
      `${label}：真實輸出通過 schema 驗證、沒有區塊降級、項目都有落在轉錄裡`,
      async () => {
        const input = load(name, level, [...pair] as NotesInput['langPair']);
        const t0 = Date.now();
        const r = await runNotesAgent(input, { llm: new OllamaProvider({ model }), known: new InMemoryKnownWords(), videoTimeAt: (ms) => ms / 1000 });
        const secs = Math.round((Date.now() - t0) / 100) / 10;
        console.log(`\n===== ${label} · ${model} · ${secs}s\n${JSON.stringify(r.report)}\n${r.markdown}`);

        expect(r.report.failedChunks).toEqual([]); // 沒有降級 = 真實輸出都通過了結構驗證
        expect(r.report.degraded).toBe(false);
        expect(r.items.length).toBeGreaterThanOrEqual(2);
        // 每一項的 example 都真的來自某一句轉錄（落地檢查已保證，這裡再確認一次）
        const texts = input.segments.map((s) => s.text.toLowerCase().replace(/\s+/g, ' '));
        for (const it of r.items) expect(texts.some((t) => t.includes(it.example.toLowerCase().replace(/\s+/g, ' ')))).toBe(true);
      },
      240_000,
    );
  }
});

describe.skipIf(enabled)('真實 Ollama 筆記 Agent 測試（已跳過）', () => {
  it('設定 OLLAMA_INTEGRATION=1 才會執行', () => {
    expect(enabled).toBe(false);
  });
});
