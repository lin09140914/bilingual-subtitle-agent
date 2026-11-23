// 沒有句末標點時的「軟切點」測試。背景：Whisper 的日文/中文常漏掉句號（真機：「今日は…話し」連「ます。」都沒有，
// 和下一句黏成一長串，要等下一個 。才送翻譯 → 使用者看到「拖了好幾行都沒翻譯」）。
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { splitSentences, WlkNormalizer } from '../../src/stt/wlk-normalizer';

const texts = (rest: string, flushAll = false) => splitSentences(rest, flushAll).sentences.map((s) => s.text);
const cjk = (n: number, ch = 'あ') => ch.repeat(n);

describe('軟切點：中日文', () => {
  it('Whisper 分段銜接處的空白（中日文字之間）：前面夠長就切，不用等句號', () => {
    // 真機：'今日はシステム設計について話し まずロード…'
    const r = splitSentences('今日はシステム設計について話し まずロードバランサーとは何', false);
    expect(r.sentences.map((s) => s.text)).toEqual(['今日はシステム設計について話し']);
    // 尾巴（還在長）留著，之後會變成下一句
    expect('今日はシステム設計について話し まずロードバランサーとは何'.slice(r.consumed).trim()).toBe('まずロードバランサーとは何');
  });

  it('空白前面太短（< 12 字）不切：避免切出碎片', () => {
    expect(texts('今日は まずロードバランサーとは何かという')).toEqual([]);
  });

  it('中日文字與英文單字之間的空白不算分段銜接處', () => {
    expect(texts('今日は Docker について話します ')).toEqual([]);
  });

  it('尾巴超過 40 字還沒結束：在逗號類標點切（尾巴可以很短，因為還在長）', () => {
    const rest = `${cjk(20)}、${cjk(25)}`;
    expect(texts(rest)).toEqual([`${cjk(20)}、`]);
  });

  it('已有句號的句子很長：在逗號切成兩段，兩段都夠長才切', () => {
    const rest = `${cjk(25)}、${cjk(25)}。`;
    expect(texts(rest)).toEqual([`${cjk(25)}、`, `${cjk(25)}。`]);
    // 後段太短（< 8 字）就不切，整句保留
    expect(texts(`${cjk(45)}、${cjk(5)}。`)).toEqual([`${cjk(45)}、${cjk(5)}。`]);
  });

  it('超過 80 字連逗號都沒有才硬切（切在第 40 字）；剩下的尾巴未達 80 字就繼續等', () => {
    const rest = cjk(85);
    const r = splitSentences(rest, false);
    expect(r.sentences.map((s) => s.text)).toEqual([cjk(40)]);
    expect(rest.slice(r.consumed)).toBe(cjk(45));
    expect(texts(cjk(79))).toEqual([]); // 79 字還不硬切
  });

  it('不夠長的句子不受影響', () => {
    expect(texts('次にデータベースが重くなった時はキャッシュを使って負荷を減らします。')).toEqual([
      '次にデータベースが重くなった時はキャッシュを使って負荷を減らします。',
    ]);
  });

  it('flushAll：結束時整段送出（含軟切點）', () => {
    expect(texts(`${cjk(20)}、${cjk(25)}`, true)).toEqual([`${cjk(20)}、`, cjk(25)]);
  });
});

describe('軟切點：英文長句', () => {
  const words = (n: number, w = 'word') => Array.from({ length: n }, () => w).join(' ');

  it('超過 40 個字還沒結束：在逗號切', () => {
    const rest = `${words(20)}, ${words(25)}`;
    const out = texts(rest);
    expect(out).toHaveLength(1);
    expect(out[0]?.endsWith(',')).toBe(true);
  });

  it('沒有逗號時先等（< 60 字），超過 60 字才在第 40 個字硬切', () => {
    expect(texts(words(50))).toEqual([]);
    const out = texts(words(65));
    expect(out).toHaveLength(1);
    expect(out[0]?.split(' ')).toHaveLength(40);
  });

  it('一般長度的英文句子完全不受影響', () => {
    expect(texts('Hello everyone, and welcome back to the channel. Today we talk about systems.')).toEqual([
      'Hello everyone, and welcome back to the channel.',
      'Today we talk about systems.',
    ]);
  });
});

describe('回歸：真實日文語音（language=ja，Windows SAPI Haruka，WhisperLiveKit 0.2.26）', () => {
  interface Fixture {
    messages: Array<Record<string, unknown> & { t?: number }>;
  }
  const f = JSON.parse(readFileSync('fixtures/wlk-real-ja.json', 'utf8')) as Fixture;

  function replay() {
    const n = new WlkNormalizer({ sourceLang: 'ja', segmentPrefix: 'c1' });
    const finals: Array<{ at: number; text: string; id: string }> = [];
    for (const m of f.messages) {
      const e = n.handle(m);
      const rs = e.kind === 'results' ? e.results : e.kind === 'ready_to_stop' ? n.flush() : [];
      for (const r of rs) if (r.final) finals.push({ at: m.t ?? 0, text: r.text, id: r.segmentId });
    }
    return finals;
  }

  it('每句都獨立送出，不會黏成一長串', () => {
    const finals = replay();
    expect(finals.length).toBeGreaterThanOrEqual(5);
    expect(finals.every((x) => x.text.length < 60)).toBe(true);
    expect(new Set(finals.map((x) => x.id)).size).toBe(finals.length);
  });

  it('第一句不必等到第一個「。」：Whisper 漏掉句號時也能在分段銜接處提早送出', () => {
    const finals = replay();
    // 真機：第一個 。 出現在約 10.6 秒；修正前第一句要等到那時才送出，現在不到 8 秒就送
    expect(finals[0]?.at).toBeLessThan(8);
    expect(finals[0]?.text.startsWith('今日は')).toBe(true);
  });

  it('串起來涵蓋全部內容（沒有漏字）', () => {
    const joined = replay()
      .map((x) => x.text)
      .join('');
    for (const key of ['ロードバランサー', 'データベース', 'キャッシュ', 'シャーディング']) expect(joined).toContain(key);
  });
});
