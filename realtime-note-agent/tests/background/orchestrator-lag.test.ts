// 辨識落後音訊的量測：用來分辨「字幕延遲」出在辨識（Whisper 慢）還是翻譯。
import { describe, expect, it } from 'vitest';
import { Orchestrator, type OrchestratorDeps } from '../../src/background/orchestrator';
import type { Msg } from '../../src/shared/messages';

function setup() {
  const logs: string[] = [];
  let clock = 0;
  const deps: OrchestratorDeps = {
    getStreamId: async () => 'sid',
    ensureOffscreen: async () => undefined,
    closeOffscreen: async () => undefined,
    sendToOffscreen: async () => ({ ok: true }),
    startVideoClock: async () => undefined,
    stopVideoClock: async () => undefined,
    getTab: async () => ({ url: 'https://example.com', title: 'T' }),
    getSettings: async () => ({
      sourceLang: 'auto',
      targetLang: 'zh',
      stt: 'local-whisper',
      sttSettings: { localWhisperUrl: 'ws://x', geminiApiKey: '', geminiModel: 'm' },
      llm: null,
    }),
    setBadge: () => undefined,
    newId: () => 'sess-1',
    now: () => clock,
    log: (...a) => void logs.push(a.map(String).join(' ')),
  };
  const o = new Orchestrator(deps);
  const at = (t: number) => (clock = t);
  const final = (id: string, tEndMs: number): Msg => ({
    t: 'ASR_RESULT',
    sessionId: 'sess-1',
    result: { segmentId: id, text: `Sentence ${id}.`, lang: 'en', final: true, tStartMs: tEndMs - 1000, tEndMs },
  });
  const partial = (): Msg => ({
    t: 'ASR_RESULT',
    sessionId: 'sess-1',
    result: { segmentId: 'p', text: 'part', lang: 'en', final: false, tStartMs: 0, tEndMs: 500 },
  });
  const capturing: Msg = { t: 'CAPTURE_STATUS', sessionId: 'sess-1', audio: 'capturing', stt: 'ready' };
  return { o, logs, at, final, partial, capturing };
}

describe('辨識落後音訊（STT lag）', () => {
  it('以音訊開始流入為 0，算 final 到達時間 − 句子結束時間；停止時印出統計', async () => {
    const h = setup();
    await h.o.toggle(7);
    h.at(1000);
    h.o.handleMessage(h.capturing); // 擷取時間軸 0 = epoch 1000
    h.at(3100);
    h.o.handleMessage(h.final('a', 2000)); // 句子在 2000ms 結束，3100 - (1000 + 2000) = 100ms
    h.at(5300);
    h.o.handleMessage(h.final('b', 4000)); // 5300 - 5000 = 300ms
    h.at(8800);
    h.o.handleMessage(h.final('c', 6000)); // 8800 - 7000 = 1800ms
    await h.o.toggle(7);
    const summary = h.logs.find((l) => l.startsWith('辨識落後音訊'));
    expect(summary).toContain('共 3 句');
    expect(summary).toContain('p50 300ms');
    expect(summary).toContain('最大 1800ms');
  });

  it('落後超過 3 秒印警告並點出可能原因（GPU 被占用）；10 秒內只警告一次', async () => {
    const h = setup();
    await h.o.toggle(7);
    h.at(0);
    h.o.handleMessage(h.capturing);
    h.at(9000);
    h.o.handleMessage(h.final('a', 2000)); // 落後 7000ms
    h.at(9500);
    h.o.handleMessage(h.final('b', 3000)); // 落後 6500ms，但在 10 秒內
    const warnings = h.logs.filter((l) => l.startsWith('[延遲警告]'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('7.0 秒');
    expect(warnings[0]).toContain('GPU');
    h.at(20_000);
    h.o.handleMessage(h.final('c', 4000)); // 距離上次警告超過 10 秒，再警告一次
    expect(h.logs.filter((l) => l.startsWith('[延遲警告]'))).toHaveLength(2);
  });

  it('partial 不算；還沒收到擷取開始狀態時不算；時間軸不合理（負很多）的不計入', async () => {
    const h = setup();
    await h.o.toggle(7);
    h.at(5000);
    h.o.handleMessage(h.final('x', 1000)); // 尚未 capturing → 不算
    h.o.handleMessage(h.capturing);
    h.o.handleMessage(h.partial()); // partial 不算
    h.at(5000);
    h.o.handleMessage(h.final('y', 60_000)); // 句子結束時間遠在未來 → 負很多 → 不計入
    h.at(7500);
    h.o.handleMessage(h.final('z', 2000)); // 7500 - (5000 + 2000) = 500ms
    await h.o.toggle(7);
    expect(h.logs.find((l) => l.startsWith('辨識落後音訊'))).toContain('共 1 句');
  });

  it('停止流程中補送的尾句不計入（那是 flush，不是辨識變慢）', async () => {
    const h = setup();
    await h.o.toggle(7);
    h.at(0);
    h.o.handleMessage(h.capturing);
    h.at(2500);
    h.o.handleMessage(h.final('a', 2000)); // 落後 500ms
    const stopping = h.o.stop();
    h.at(60_000);
    h.o.handleMessage(h.final('tail', 3000)); // 停止中 → 不計入，也不會觸發警告
    await stopping;
    expect(h.logs.find((l) => l.startsWith('辨識落後音訊'))).toContain('共 1 句');
    expect(h.logs.some((l) => l.startsWith('[延遲警告]'))).toBe(false);
  });

  it('沒有任何 final 時不印統計', async () => {
    const h = setup();
    await h.o.toggle(7);
    await h.o.toggle(7);
    expect(h.logs.some((l) => l.startsWith('辨識落後音訊'))).toBe(false);
  });
});
