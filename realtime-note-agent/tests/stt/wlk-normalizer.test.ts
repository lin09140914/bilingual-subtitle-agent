// WlkNormalizer 測試。協定行為以「真實 WhisperLiveKit server」為準（見 src/stt/wlk-normalizer.ts 開頭的說明）：
// lines 不是確定後穩定的整句——連續說話時整段話是同一行、text 只會往後長；句子要自己依標點切。
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { AsrResult } from '../../src/shared/types';
import { SttGuardrail } from '../../src/stt/guardrail';
import { splitSentences, WlkNormalizer } from '../../src/stt/wlk-normalizer';

const make = (sourceLang: 'auto' | 'en' | 'ja' | 'zh' = 'auto') => new WlkNormalizer({ sourceLang, segmentPrefix: 'c1' });
const line = (text: string, start: string, end: string, extra: object = {}) => ({ speaker: 1, text, start, end, ...extra });
const results = (e: ReturnType<WlkNormalizer['handle']>): AsrResult[] => (e.kind === 'results' ? e.results : []);

describe('splitSentences', () => {
  const texts = (s: string, flushAll = false) => splitSentences(s, flushAll).sentences.map((x) => x.text);

  it('依句末標點切句；尾巴沒有標點時（開放行）不輸出', () => {
    expect(texts(' Hello everyone. and welcome back to the channel. today we are')).toEqual([
      'Hello everyone.',
      'and welcome back to the channel.',
    ]);
  });

  it('flushAll：沒有句號的尾巴也當成一句，並消耗全部字元', () => {
    const r = splitSentences(' Thank you so much', true);
    expect(r.sentences.map((s) => s.text)).toEqual(['Thank you so much']);
    expect(r.consumed).toBe(' Thank you so much'.length);
  });

  it('標點後面不是空白不切（小數、縮寫網址）：2.5、U.S.A', () => {
    expect(texts('It cost 2.5 million dollars in the U.S.A today.')).toEqual(['It cost 2.5 million dollars in the U.S.A today.']);
  });

  it('縮寫（Mr. Dr.）不切', () => {
    expect(texts('Dr. Smith went home. He slept.')).toEqual(['Dr. Smith went home.', 'He slept.']);
  });

  it('太短的片段（單字）不獨立成句，併入下一句', () => {
    expect(texts('Okay. Let us begin the lesson now.')).toEqual(['Okay. Let us begin the lesson now.']);
    expect(texts('Thank you. Bye now.')).toEqual(['Thank you.', 'Bye now.']);
  });

  it('中日文句末標點不需要空白，太短（< 4 字）併入下一句', () => {
    expect(texts('今日はスマートフォンの歴史についてお話しします。次に進みましょう。')).toEqual([
      '今日はスマートフォンの歴史についてお話しします。',
      '次に進みましょう。',
    ]);
    expect(texts('好。我們今天來學三個新單字。')).toEqual(['好。我們今天來學三個新單字。']);
  });

  it('標點後接引號/括號仍視為句尾', () => {
    expect(texts('He said "we are done." Then he left quickly.')).toEqual(['He said "we are done."', 'Then he left quickly.']);
  });
});

describe('WlkNormalizer：基本訊息', () => {
  it('config / ready_to_stop / error', () => {
    const n = make();
    expect(n.handle({ type: 'config', useAudioWorklet: true })).toEqual({ kind: 'config', useAudioWorklet: true });
    expect(n.handle({ type: 'config', useAudioWorklet: false })).toEqual({ kind: 'config', useAudioWorklet: false });
    expect(n.handle({ type: 'ready_to_stop' })).toEqual({ kind: 'ready_to_stop' });
    expect(n.handle({ status: 'error', error: 'ffmpeg failed' })).toEqual({ kind: 'error', message: 'ffmpeg failed' });
  });

  it('無法辨識的訊息忽略', () => {
    const n = make();
    expect(n.handle(null)).toEqual({ kind: 'ignored' });
    expect(n.handle('x')).toEqual({ kind: 'ignored' });
    expect(n.handle({ status: 'no_audio_detected', lines: [], buffer_transcription: '' })).toEqual({ kind: 'ignored' });
  });
});

describe('WlkNormalizer：一行一直長大（真實 server 的連續說話）', () => {
  it('只有句子「已確定且有句末標點」才變 final，每句只送一次，已送出的部分不重複', () => {
    const n = make('en');
    const L = (text: string, end: string) => [line(text, '0:00:00.00', end)];

    expect(results(n.handle({ lines: L(' Hello', '0:00:00.40'), buffer_transcription: ' everyone and' }))).toMatchObject([
      { final: false, text: 'Hello everyone and' },
    ]);
    // 句子還沒結束：只有 partial 在更新
    expect(results(n.handle({ lines: L(' Hello everyone and welcome', '0:00:01.26'), buffer_transcription: '' }))).toMatchObject([
      { final: false, text: 'Hello everyone and welcome' },
    ]);
    // 出現句號 → 這句變 final
    const r1 = results(n.handle({ lines: L(' Hello everyone and welcome back.', '0:00:02.00'), buffer_transcription: '' }));
    expect(r1).toMatchObject([{ segmentId: 'c1-0-0', final: true, text: 'Hello everyone and welcome back.', tStartMs: 0, tEndMs: 2000 }]);
    // 同一訊息重送：沒有新東西
    expect(results(n.handle({ lines: L(' Hello everyone and welcome back.', '0:00:02.00'), buffer_transcription: '' }))).toEqual([]);
    // 行繼續長：第二句只含新增的部分
    const r2 = results(
      n.handle({ lines: L(' Hello everyone and welcome back. Today we start the lesson.', '0:00:04.00'), buffer_transcription: '' }),
    );
    expect(r2.filter((r) => r.final)).toMatchObject([{ segmentId: 'c1-0-1', text: 'Today we start the lesson.' }]);
  });

  it('partial 的 id 與它之後變成 final 時相同（同一句的 partial/final 共用 segmentId）', () => {
    const n = make('en');
    const p = results(n.handle({ lines: [line(' We will learn', '0:00:00.00', '0:00:01.00')], buffer_transcription: ' three' }));
    const f = results(n.handle({ lines: [line(' We will learn three words.', '0:00:00.00', '0:00:02.00')], buffer_transcription: '' }));
    expect(p[0]?.segmentId).toBe('c1-0-0');
    expect(f.find((r) => r.final)?.segmentId).toBe('c1-0-0');
  });

  it('暫定文字（buffer）被修正時會再送一次；相同內容不重複送', () => {
    const n = make('en');
    const msg = (buffer: string) => ({ lines: [], buffer_transcription: buffer });
    expect(results(n.handle(msg(' Well,')))).toMatchObject([{ final: false, text: 'Well,' }]);
    expect(results(n.handle(msg(' Well,')))).toEqual([]);
    expect(results(n.handle(msg(' Welcome')))).toMatchObject([{ final: false, text: 'Welcome' }]);
  });

  it('時間戳：依字元位置在行的 start/end 之間內插，並加上 offset', () => {
    const n = make('en');
    n.setOffset(5000);
    const text = ' Aaaa bbbb. Cccc dddd.'; // 兩句等長
    const r = results(n.handle({ lines: [line(text, '0:00:00.00', '0:00:10.00')], buffer_transcription: '' }));
    expect(r).toHaveLength(2);
    expect(r[0]).toMatchObject({ tStartMs: 5000 });
    expect(r[1]?.tStartMs).toBeGreaterThan(r[0]?.tStartMs ?? 0);
    expect(r[1]?.tEndMs).toBe(15_000);
  });
});

describe('WlkNormalizer：換行、靜音與結束', () => {
  it('新行出現 → 前一行沒有句號的尾巴也送出（它已經關閉，不會再長）', () => {
    const n = make('en');
    n.handle({ lines: [line(' Thanks everyone for coming', '0:00:00.00', '0:00:03.00')], buffer_transcription: '' });
    const r = results(
      n.handle({
        lines: [line(' Thanks everyone for coming', '0:00:00.00', '0:00:03.00'), line(' Next topic starts here.', '0:00:09.00', '0:00:11.00', { speaker: 2 })],
        buffer_transcription: '',
      }),
    );
    expect(r.filter((x) => x.final).map((x) => [x.segmentId, x.text])).toEqual([
      ['c1-0-0', 'Thanks everyone for coming'],
      ['c1-1-0', 'Next topic starts here.'],
    ]);
  });

  it('靜音行（speaker -2、空文字）不輸出；靜音後的暫定文字 id 與之後的 final 相同（時間戳重疊也沒關係）', () => {
    const n = make('en');
    const sentence = line(' First part is done.', '0:00:00.00', '0:00:04.80');
    const silence = { speaker: -2, text: '', start: '0:00:05.10', end: '0:00:13.73' };
    n.handle({ lines: [sentence], buffer_transcription: '' });
    const p = results(n.handle({ lines: [sentence, silence], buffer_transcription: ' Now this is the second part.' }));
    expect(p).toMatchObject([{ final: false, segmentId: 'c1-2-0', text: 'Now this is the second part.' }]);
    const f = results(
      n.handle({ lines: [sentence, silence, line(' Now this is the second part.', '0:00:13.43', '0:00:14.85')], buffer_transcription: '' }),
    );
    expect(f.find((r) => r.final)).toMatchObject({ segmentId: 'c1-2-0', text: 'Now this is the second part.' });
  });

  it('flush：把最後沒有句號的尾巴與暫定文字送出一次；重複 flush 不會重複送', () => {
    const n = make('en');
    n.handle({ lines: [line(' Hello everyone. And thanks for', '0:00:00.00', '0:00:03.00')], buffer_transcription: ' watching' });
    const f1 = n.flush();
    expect(f1.map((r) => [r.final, r.text])).toEqual([[true, 'And thanks for watching']]);
    expect(n.flush()).toEqual([]);
  });

  it('flush：最後一行是靜音但還有暫定文字，也要送出', () => {
    const n = make('en');
    n.handle({ lines: [{ speaker: -2, text: '', start: '0:00:00.00', end: '0:00:05.00' }], buffer_transcription: ' Late words' });
    expect(n.flush().map((r) => r.text)).toEqual(['Late words']);
  });

  it('server 重置（lines 變少）：重新開始計算，不會漏句', () => {
    const n = make('en');
    n.handle({ lines: [line(' One is done here.', '0:00:00.00', '0:00:02.00'), line(' Two is done here.', '0:00:03.00', '0:00:05.00')], buffer_transcription: '' });
    const r = results(n.handle({ lines: [line(' Fresh start for us.', '0:00:00.00', '0:00:02.00')], buffer_transcription: '' }));
    expect(r.filter((x) => x.final).map((x) => x.text)).toEqual(['Fresh start for us.']);
  });
});

describe('WlkNormalizer：語言', () => {
  it('指定語言優先；auto 用 detected_language，沒有就依文字系統猜', () => {
    const lang = (n: WlkNormalizer, text: string, dl?: string) =>
      results(n.handle({ lines: [line(text, '0:00:00.00', '0:00:01.00', dl ? { detected_language: dl } : {})], buffer_transcription: '' })).find((r) => r.final)?.lang;
    expect(lang(make('ja'), ' hello there friend.', 'en')).toBe('ja');
    expect(lang(make('auto'), ' こんにちは、元気ですか。', 'ja')).toBe('ja');
    expect(lang(make('auto'), ' 今天天氣很好，我們出去走走。')).toBe('zh');
    expect(lang(make('auto'), ' hello there friend.')).toBe('en');
    expect(lang(make('auto'), ' 你好嗎，我很好。', 'zh-TW')).toBe('zh');
  });
});

// ── 真實 server 錄下的訊息（Windows SAPI 合成語音；WhisperLiveKit 0.2.26、faster-whisper + localagreement、small、CUDA）──
interface Fixture {
  reference: string;
  messages: Array<Record<string, unknown>>;
}
const fixture = (name: string) => JSON.parse(readFileSync(`fixtures/${name}.json`, 'utf8')) as Fixture;

function replay(f: Fixture) {
  const n = make('en');
  const all: AsrResult[] = [];
  for (const m of f.messages) {
    const e = n.handle(m);
    if (e.kind === 'results') all.push(...e.results);
    if (e.kind === 'ready_to_stop') all.push(...n.flush());
  }
  return all;
}

describe('回歸：真實 server 訊息重播', () => {
  it('連續說話（26 秒一整行）：每句都切出來，串起來與朗讀原文一致', () => {
    const finals = replay(fixture('wlk-real-continuous')).filter((r) => r.final);
    expect(finals.map((r) => r.text)).toEqual([
      'Hello everyone and welcome back to the channel.',
      'Today we are going to talk about how smartphones changed our daily lives.',
      'The first iPhone was released in 2007.',
      'It really took the industry by storm.',
      'Smartphones are ubiquitous.',
      'They help us communicate, navigate and learn new things every single day.',
      'Thank you for watching.', // 結尾這句靠 flush 補上（沒有後續文字可確認）
    ]);
    // 這是舊實作的失敗情境：只會送出第一個字 "Hello"
    expect(finals[0]?.text).not.toBe('Hello');
    expect(new Set(finals.map((r) => r.segmentId)).size).toBe(finals.length);
    for (let i = 1; i < finals.length; i++) expect(finals[i]?.tStartMs).toBeGreaterThanOrEqual(finals[i - 1]?.tStartMs ?? 0);
    expect(finals.every((r) => r.tEndMs >= r.tStartMs)).toBe(true);
  });

  it('中間停頓 7 秒：兩段話都完整，靜音行不輸出，停頓後的第一句 id 與其 partial 相同', () => {
    const all = replay(fixture('wlk-real-pause'));
    expect(all.filter((r) => r.final).map((r) => r.text)).toEqual([
      'Welcome to the first part of the lesson.',
      'We will learn three new words today.',
      'Now this is the second part.',
      'Please listen carefully and repeat after me.',
    ]);
    const second = all.find((r) => r.final && r.text === 'Now this is the second part.');
    expect(all.some((r) => !r.final && r.segmentId === second?.segmentId)).toBe(true);
  });

  it('經過 Guardrail：長靜音後的幻覺 "© BF-WATCH TV 2021" 被擋掉，不會出現在任何輸出', () => {
    const g = new SttGuardrail();
    const passed = replay(fixture('wlk-real-pause')).flatMap((r) => g.filter(r) ?? []);
    expect(passed.some((r) => r.text.includes('BF-WATCH'))).toBe(false);
    expect(passed.filter((r) => r.final)).toHaveLength(4);
  });
});
