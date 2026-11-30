// 打真實本機 Ollama：歷史紀錄 → 抽取 → 延伸內容 → 寫入（記憶體）資料夾。預設跳過。
//   $env:OLLAMA_INTEGRATION='1'; $env:OUT_DIR='<可選：把產生的檔案寫到這裡供人檢查>'
//   npx vitest run tests/integration/ollama-vault-live.test.ts
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_LEVELS } from '../../src/agent/level-settings';
import { InMemoryKnownWords } from '../../src/agent/known-words';
import type { HistoryRecord } from '../../src/history/store';
import { OllamaProvider } from '../../src/llm/ollama-provider';
import { generateNotesForRecord } from '../../src/notes/generate';
import type { Segment } from '../../src/shared/types';
import { InMemoryVault } from '../../src/vault/fs';
import { InMemoryLexicon } from '../../src/vault/lexicon';

const enabled = process.env.OLLAMA_INTEGRATION === '1';
const model = process.env.OLLAMA_MODEL ?? 'qwen3.5:4b';

const load = (name: string): HistoryRecord => {
  const f = JSON.parse(readFileSync(`fixtures/${name}.json`, 'utf8')) as {
    session: HistoryRecord;
    segments: Array<Omit<Segment, 'sessionId' | 'status'>>;
  };
  return {
    ...f.session,
    endedAt: f.session.startedAt,
    mode: 'realtime',
    segmentCount: f.segments.length,
    segments: f.segments.map((s) => ({ ...s, sessionId: f.session.id, status: 'done' as const })),
    clock: [],
  };
};

describe.runIf(enabled)(`真實 Ollama：筆記寫入資料夾（${model}）`, () => {
  it(
    '英文與日文：多數詞拿到合格的延伸內容，檔案互相連結',
    async () => {
      const deps = { llm: new OllamaProvider({ model }), known: new InMemoryKnownWords(), lexicon: new InMemoryLexicon(), fs: new InMemoryVault(), levels: DEFAULT_LEVELS };
      for (const name of (process.env.FIXTURES ?? 'transcript-en.sample,transcript-ja.sample').split(',')) {
        const t0 = Date.now();
        const out = await generateNotesForRecord(load(name), deps);
        const e = out.result.report.enrichment;
        console.log(`${name}: ${Math.round((Date.now() - t0) / 100) / 10}s items=${out.result.items.length} enrichment=${JSON.stringify(e)} saved=${JSON.stringify(out.saved)}`);
        expect(out.result.report.degraded).toBe(false);
        expect(e?.error).toBeUndefined();
        expect(e!.done).toBeGreaterThanOrEqual(Math.ceil(out.result.items.length * 0.7));
      }
      const outDir = process.env.OUT_DIR;
      if (outDir) {
        for (const [path, content] of deps.fs.files) {
          const target = join(outDir, ...path.split('/'));
          mkdirSync(dirname(target), { recursive: true });
          writeFileSync(target, content, 'utf8');
        }
        const details = (await deps.lexicon.all()).map((x) => ({ surface: x.surface, lang: x.lang, examples: x.detail?.examples.length ?? 0, dialogue: !!x.detail?.dialogue }));
        writeFileSync(join(outDir, 'summary.json'), JSON.stringify(details, null, 1), 'utf8');
      }
    },
    600_000,
  );
});

describe.skipIf(enabled)('真實 Ollama 資料夾測試（已跳過）', () => {
  it('設定 OLLAMA_INTEGRATION=1 才會執行', () => {
    expect(enabled).toBe(false);
  });
});
