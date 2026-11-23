import { describe, expect, it } from 'vitest';
import { CaptureStateMachine } from '../../src/audio/capture-state';
import { CaptureError, classifyCaptureError, formatCaptureDetail } from '../../src/audio/errors';
import { FrameChunker } from '../../src/audio/frame-chunker';
import { FrameDispatcher } from '../../src/audio/frame-dispatcher';
import type { CaptureState } from '../../src/shared/audio';

describe('FrameChunker', () => {
  it('切成固定 1600 樣本，tCaptureMs 以 100ms 遞增，尾巴留到下次', () => {
    const c = new FrameChunker();
    const a = c.push(new Float32Array(2500));
    expect(a).toHaveLength(1);
    expect(a[0]?.pcm.length).toBe(1600);
    const b = c.push(new Float32Array(2500));
    expect(b.map((f) => f.tCaptureMs)).toEqual([100, 200]);
    expect(b.every((f) => f.pcm.length === 1600)).toBe(true);
  });

  it('樣本內容與順序保持', () => {
    const c = new FrameChunker(4, 100);
    const frames = c.push(Float32Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9]));
    expect(frames.map((f) => Array.from(f.pcm))).toEqual([
      [1, 2, 3, 4],
      [5, 6, 7, 8],
    ]);
    expect(Array.from(c.push(Float32Array.from([10, 11, 12]))[0]?.pcm ?? [])).toEqual([9, 10, 11, 12]);
  });
});

describe('FrameDispatcher 背壓', () => {
  it('同步訂閱者：幀同步送達、不丟幀', () => {
    const d = new FrameDispatcher(3);
    const got: number[] = [];
    d.subscribe((_p, t) => got.push(t));
    for (let i = 0; i < 10; i++) d.push(new Float32Array(1), i);
    expect(got).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(d.droppedFrames).toBe(0);
  });

  it('下游過慢：佇列有上限，丟最舊的並計數', async () => {
    const d = new FrameDispatcher(3);
    const got: number[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    d.subscribe(async (_p, t) => {
      got.push(t);
      if (t === 0) await gate; // 第一幀卡住
    });
    for (let i = 0; i < 10; i++) d.push(new Float32Array(1), i);
    // 幀 0 處理中；1..9 進佇列，只保留最新 3 幀（7,8,9），丟掉 6 幀
    expect(d.droppedFrames).toBe(6);
    release();
    await new Promise((r) => setTimeout(r, 0));
    expect(got).toEqual([0, 7, 8, 9]);
  });

  it('訂閱者丟例外不會中斷後續幀', () => {
    const errors: unknown[] = [];
    const d = new FrameDispatcher(5, (e) => errors.push(e));
    const got: number[] = [];
    d.subscribe(() => {
      throw new Error('boom');
    });
    d.subscribe((_p, t) => got.push(t));
    d.push(new Float32Array(1), 1);
    d.push(new Float32Array(1), 2);
    expect(got).toEqual([1, 2]);
    expect(errors).toHaveLength(2);
  });
});

describe('CaptureStateMachine', () => {
  it('合法轉換與通知', () => {
    const sm = new CaptureStateMachine();
    const seen: CaptureState[] = [];
    sm.onState((s) => seen.push(s));
    expect(sm.transition('starting')).toBe(true);
    expect(sm.transition('capturing')).toBe(true);
    expect(sm.transition('idle')).toBe(true);
    expect(seen).toEqual(['starting', 'capturing', 'idle']);
  });

  it('不合法或重複的轉換被忽略（stop 可重複呼叫）', () => {
    const sm = new CaptureStateMachine();
    expect(sm.transition('capturing')).toBe(false);
    expect(sm.transition('idle')).toBe(false);
    expect(sm.state).toBe('idle');
  });

  it('error 後可重新 starting', () => {
    const sm = new CaptureStateMachine();
    sm.transition('starting');
    sm.transition('error', 'x');
    expect(sm.transition('starting')).toBe(true);
  });
});

describe('classifyCaptureError', () => {
  it.each([
    ['Cannot capture a tab with an active stream.', 'busy'],
    ['Extension has not been invoked for the current page (see activeTab permission). Chrome pages cannot be captured.', 'no-permission'],
    ['Permission denied', 'no-permission'],
    ['Requested device not found', 'unknown'],
  ])('%s → %s', (msg, kind) => {
    expect(classifyCaptureError(new Error(msg)).kind).toBe(kind);
  });

  it('依 error.name 歸類', () => {
    const e = new Error('x');
    e.name = 'NotReadableError';
    expect(classifyCaptureError(e).kind).toBe('busy');
    e.name = 'NotFoundError';
    expect(classifyCaptureError(e).kind).toBe('no-audio');
  });

  it('已分類的錯誤原樣回傳；detail 帶種類前綴', () => {
    const ce = new CaptureError('no-audio');
    expect(classifyCaptureError(ce)).toBe(ce);
    expect(formatCaptureDetail(ce).startsWith('no-audio: ')).toBe(true);
  });
});
