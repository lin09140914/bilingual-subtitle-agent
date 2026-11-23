import { describe, expect, it } from 'vitest';
import { SttGuardrail } from '../../src/stt/guardrail';
import { parseWlkTime } from '../../src/stt/wlk-normalizer';
import type { AsrResult } from '../../src/shared/types';

const r = (segmentId: string, text: string, final = true): AsrResult => ({
  segmentId,
  text,
  lang: 'en',
  final,
  tStartMs: 0,
  tEndMs: 1000,
});

describe('SttGuardrail', () => {
  it.each([
    ['空白', '   '],
    ['只有音樂符號', '♪♪'],
    ['只有標點', '...'],
    ['[Music] 標記', '[Music]'],
    ['中文標記', '【音樂】'],
    ['已知幻覺句', 'Thanks for watching!'],
    ['已知幻覺句（中文）', '字幕由 Amara.org 社群提供'],
    ['版權署名幻覺（真實 server 在 7 秒靜音後冒出）', '© BF-WATCH TV 2021'],
    ['Subtitles by 類署名', 'Subtitles by the community'],
    ['迴圈：單字重複', 'I I I I I I I I'],
    ['迴圈：短語重複', 'See you later. See you later. See you later. See you later.'],
  ])('丟棄：%s', (_label, text) => {
    expect(new SttGuardrail().filter(r('a', text))).toBeNull();
  });

  it('取捨：真的說出口的 "Thank you for watching." 也會被當成已知幻覺丟掉（短語清單可調，見 docs/decisions.md）', () => {
    expect(new SttGuardrail().filter(r('a', 'Thank you for watching.'))).toBeNull();
  });

  it('正常句子通過，且 trim', () => {
    expect(new SttGuardrail().filter(r('a', '  Hello there.  '))?.text).toBe('Hello there.');
  });

  it('重複 3 次以內的正常語句（"no no no"）不當成迴圈', () => {
    expect(new SttGuardrail().filter(r('a', 'No, no, no.'))).not.toBeNull();
  });

  it('與最近幾句相同的 final 被抑制，標點與大小寫差異不影響', () => {
    const g = new SttGuardrail();
    expect(g.filter(r('1', 'Hello world.'))).not.toBeNull();
    expect(g.filter(r('2', 'hello world'))).toBeNull();
    expect(g.filter(r('3', 'Something else.'))).not.toBeNull();
  });

  it('超過視窗後相同句子可再出現', () => {
    const g = new SttGuardrail({ recentFinals: 2 });
    g.filter(r('1', 'Same.'));
    g.filter(r('2', 'Other one.'));
    g.filter(r('3', 'Another one.'));
    expect(g.filter(r('4', 'Same.'))).not.toBeNull();
  });

  it('同一句重複的 partial 被抑制，文字有變就通過', () => {
    const g = new SttGuardrail();
    expect(g.filter(r('s', 'Hello', false))).not.toBeNull();
    expect(g.filter(r('s', 'Hello', false))).toBeNull();
    expect(g.filter(r('s', 'Hello there', false))).not.toBeNull();
  });

  it('reset 清除狀態', () => {
    const g = new SttGuardrail();
    g.filter(r('1', 'Hello world.'));
    g.reset();
    expect(g.filter(r('2', 'Hello world.'))).not.toBeNull();
  });
});

describe('parseWlkTime', () => {
  it('解析 H:MM:SS', () => {
    expect(parseWlkTime('0:00:03')).toBe(3000);
    expect(parseWlkTime('1:02:03')).toBe(3_723_000);
    expect(parseWlkTime('0:00:01.250')).toBe(1250);
  });
  it('無效輸入回傳 0', () => {
    expect(parseWlkTime(undefined)).toBe(0);
    expect(parseWlkTime('abc')).toBe(0);
  });
});

