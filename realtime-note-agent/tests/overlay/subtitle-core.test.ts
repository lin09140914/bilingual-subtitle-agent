import { describe, expect, it } from 'vitest';
import { findCue, fontSizeFor, LiveSubtitleBuffer, shouldRenderInFrame } from '../../src/overlay/subtitle-core';
import type { Cue } from '../../src/shared/subtitle-track';

describe('LiveSubtitleBuffer', () => {
  it('final 先顯示原文，譯文回來再補上', () => {
    const b = new LiveSubtitleBuffer();
    b.upsertOriginal('a', 'こんにちは', 1000);
    expect(b.visible(1500)).toEqual([{ id: 'a', text: 'こんにちは', at: 1000 }]);
    expect(b.setTranslation('a', 'こんにちは', '你好', 2000)).toBe(true);
    expect(b.visible(2100)[0]).toMatchObject({ translation: '你好' });
  });

  it('只顯示最新的 maxLines 句，超過 holdMs 沒更新就淡出', () => {
    const b = new LiveSubtitleBuffer({ maxLines: 2, holdMs: 5000 });
    b.upsertOriginal('a', 'あ', 0);
    b.upsertOriginal('b', 'い', 1000);
    b.upsertOriginal('c', 'う', 2000);
    expect(b.visible(2500).map((l) => l.id)).toEqual(['b', 'c']);
    expect(b.visible(6500).map((l) => l.id)).toEqual(['c']); // a、b 已過期（b 1000+5000 < 6500）
    expect(b.visible(20_000)).toEqual([]);
  });

  it('譯文晚到時，句子已被擠出顯示範圍仍可回填；對不上的（文字不同／不存在）忽略', () => {
    const b = new LiveSubtitleBuffer({ maxLines: 2 });
    for (const [i, id] of ['a', 'b', 'c', 'd'].entries()) b.upsertOriginal(id, `文${id}`, i * 100);
    expect(b.setTranslation('a', '文a', '甲', 500)).toBe(true);
    expect(b.setTranslation('a', '別的字', '乙', 500)).toBe(false);
    expect(b.setTranslation('zzz', '文z', '丙', 500)).toBe(false);
    expect(b.setTranslation('b', '文b', '   ', 500)).toBe(false); // 空譯文
  });

  it('同一句文字被修正：舊譯文作廢', () => {
    const b = new LiveSubtitleBuffer();
    b.upsertOriginal('a', '舊', 0);
    b.setTranslation('a', '舊', '舊譯', 10);
    b.upsertOriginal('a', '新', 20);
    expect(b.visible(30)[0]).toEqual({ id: 'a', text: '新', at: 20 });
  });

  it('空白文字不進緩衝；clear 清空', () => {
    const b = new LiveSubtitleBuffer();
    b.upsertOriginal('a', '   ', 0);
    expect(b.visible(1)).toEqual([]);
    b.upsertOriginal('b', 'は', 0);
    b.clear();
    expect(b.visible(1)).toEqual([]);
  });
});

describe('findCue', () => {
  const cues: Cue[] = [
    { startSec: 10, endSec: 12, text: 'a' },
    { startSec: 12, endSec: 15, text: 'b' },
    { startSec: 30, endSec: 33, text: 'c' },
  ];

  it('落在區間內回傳該條；邊界以後一條為準', () => {
    expect(findCue(cues, 10)?.text).toBe('a');
    expect(findCue(cues, 11.9)?.text).toBe('a');
    expect(findCue(cues, 12)?.text).toBe('b');
    expect(findCue(cues, 32)?.text).toBe('c');
  });

  it('區間外：第一條之前、條與條之間（超過 slack）、最後一條之後 → null', () => {
    expect(findCue(cues, 5)).toBeNull();
    expect(findCue(cues, 20)).toBeNull();
    expect(findCue(cues, 40)).toBeNull();
  });

  it('結束後 slack 秒內仍顯示（避免時間更新抖動造成閃爍）', () => {
    expect(findCue(cues, 15.2, 0.25)?.text).toBe('b');
    expect(findCue(cues, 15.4, 0.25)).toBeNull();
  });

  it('空字幕軌、拖曳到很前面', () => {
    expect(findCue([], 5)).toBeNull();
    expect(findCue(cues, 0)).toBeNull();
  });
});

describe('其他', () => {
  it('只有含主要影片的 frame 顯示', () => {
    expect(shouldRenderInFrame(true)).toBe(true);
    expect(shouldRenderInFrame(false)).toBe(false);
  });

  it('字級依影片寬度，夾在 14–40px', () => {
    expect(fontSizeFor(200)).toBe(14);
    expect(fontSizeFor(1280)).toBe(31);
    expect(fontSizeFor(4000)).toBe(40);
  });
});
