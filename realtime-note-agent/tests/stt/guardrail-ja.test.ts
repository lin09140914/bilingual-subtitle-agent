// 日文幻覺：2026-11-16 以使用者提供的片段做串流實測時，small 與 large-v3 都在非語音處吐出「ご視聴…」
import { describe, expect, it } from 'vitest';
import { SttGuardrail } from '../../src/stt/guardrail';
import type { AsrResult } from '../../src/shared/types';

const r = (text: string, id = 'a', final = true): AsrResult => ({
  segmentId: id,
  text,
  lang: 'ja',
  final,
  tStartMs: 0,
  tEndMs: 1000,
});

describe('SttGuardrail：日文幻覺', () => {
  it.each([
    'ご視聴ありがとうございました',
    'ご視聴ありがとうございました。',
    '字幕をご視聴頂きましてありがとうございました。',
    'ご視聴いただきありがとうございました',
    'ご視聴ありがとうございます',
  ])('整句就是幻覺 → 丟棄：%s', (text) => {
    expect(new SttGuardrail().filter(r(text))).toBeNull();
  });

  it('黏在句頭：剝掉幻覺，保留後面的真實內容', () => {
    const out = new SttGuardrail().filter(r('ご視聴ありがとうございました先生には奥さんもいるから'));
    expect(out?.text).toBe('先生には奥さんもいるから');
  });

  it('黏在句尾：剝掉幻覺，保留前面的真實內容', () => {
    const out = new SttGuardrail().filter(r('私は2番目でもいいので。ご視聴ありがとうございました'));
    expect(out?.text).toBe('私は2番目でもいいので');
  });

  it('句頭句尾都有也剝掉', () => {
    const out = new SttGuardrail().filter(r('字幕をご視聴頂きましてありがとうございました。そんなことは。ご視聴ありがとうございました'));
    expect(out?.text).toBe('そんなことは');
  });

  it('句子中間出現「視聴」的正常內容不受影響', () => {
    const text = '昨日の動画を視聴してくれてありがとう';
    expect(new SttGuardrail().filter(r(text))?.text).toBe(text);
  });

  it('partial 也會剝除，且不影響 segmentId', () => {
    const out = new SttGuardrail().filter(r('ご視聴ありがとうございました遅かったね', 's1', false));
    expect(out?.text).toBe('遅かったね');
    expect(out?.segmentId).toBe('s1');
  });
});
