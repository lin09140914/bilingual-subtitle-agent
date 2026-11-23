// WhisperLiveKit `/asr`（mode=full）訊息 → AsrResult。
//
// 協定行為以「真實 server（WhisperLiveKit 0.2.26、faster-whisper + localagreement，2026-11-14）」為準，
// 與 docs/API.md 的描述不同的地方：
// - `lines[]` 不是「確定後就穩定的整句」。連續說話時整段話都是**同一行**，這一行的 `text` 只會往後長
//   （26 秒的獨白 = 一行），`end` 跟著變大。只有停頓超過 --pause-segmentation-seconds（預設 5 秒）或換講者才會開新行。
// - 句子邊界只存在於標點裡，所以必須自己在「已確定的文字」內切句；句子的時間戳靠字元位置在行的 start/end 間內插。
// - 靜音是獨立的一行（speaker = -2、text 空），時間戳可能與下一行重疊。
// - `buffer_transcription` 是尚未確定的暫定文字，內容可能被修正（"Well," → "Welcome"）。
// - 時間戳格式為 "H:MM:SS.ss"（有小數）。
// - 長靜音後可能冒出幻覺（例如 "© BF-WATCH TV 2021"），由 SttGuardrail 過濾。
// 回歸 fixture：fixtures/wlk-real-continuous.json、wlk-real-pause.json（真實 server 錄下的訊息）。
import type { AsrResult, SourceLang } from '../shared/types';
import { resolveLang } from './util';

export type WlkEvent =
  | { kind: 'config'; useAudioWorklet: boolean }
  | { kind: 'results'; results: AsrResult[] }
  | { kind: 'ready_to_stop' }
  | { kind: 'error'; message: string }
  | { kind: 'ignored' };

interface WlkLine {
  speaker?: number;
  text?: string | null;
  start?: string;
  end?: string;
  detected_language?: string;
}

export function parseWlkTime(s: string | undefined): number {
  const m = /^(\d+):(\d{2}):(\d{2})(?:\.(\d+))?$/.exec(s ?? '');
  if (!m) return 0;
  const ms = m[4] ? Math.round(Number(`0.${m[4]}`) * 1000) : 0;
  return ((Number(m[1]) * 60 + Number(m[2])) * 60 + Number(m[3])) * 1000 + ms;
}

// ── 切句 ────────────────────────────────────────────
const TERMINATOR = /[.!?。！？…]+["'”’)\]」』）]*/g;
const CJK_TERMINATOR = /[。！？]/;
const ABBREVIATION = /^(mr|mrs|ms|dr|prof|sr|jr|st|vs|etc|inc|ltd|co|no|e\.g|i\.e|u\.s|a\.m|p\.m)\.$/i;
const CJK_CHAR = /[぀-ヿ一-鿿]/g;

/** 太短的片段（單字、一兩個字）不獨立成句，併入下一句，避免字幕閃一個字就被當成確定句 */
function substantial(candidate: string): boolean {
  const t = candidate.trim();
  const cjk = t.match(CJK_CHAR)?.length ?? 0;
  if (cjk > 0) return cjk >= 4;
  return t.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length >= 2;
}

interface Sentence {
  text: string;
  /** 在 rest 內的字元位置（不含前導空白的修剪，用於時間內插） */
  start: number;
  end: number;
}

// ── 沒有句末標點時的「軟切點」──────────────────────
// Whisper 的日文/中文常常漏掉句號（實測：第一句連「ます。」都沒有，和下一句黏成一長串，要等到下一個 。才一起送翻譯），
// 自然口語更嚴重。只認句末標點會讓翻譯拖很久，所以長句要在比較不會切壞的地方先切出去。
const SOFT_SPACE_MIN_CJK = 12; // 中日文字之間的空白（Whisper 在自己的分段銜接處塞的）前面至少要有幾個字才切
const SOFT_MAX_CJK = 40; // 尾巴超過這麼多字還沒結束，找逗號類標點切
const SOFT_MIN_PREFIX_CJK = 10;
const HARD_MAX_CJK = 80; // 超過這個長度連逗號都沒有，才硬切
const SOFT_MAX_WORDS = 40;
const SOFT_MIN_WORDS = 8;
const HARD_MAX_WORDS = 60;
const CLAUSE_DELIMITER = /[、，,；;]/g;
const CJK_GAP = /(?<=[぀-ヿ一-鿿])\s+(?=[぀-ヿ一-鿿])/;

const cjkCount = (s: string) => s.match(CJK_CHAR)?.length ?? 0;
const wordCount = (s: string) => s.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;

/**
 * 在 seg 內找一個軟切點，回傳「前一段」的結尾位置（相對 seg）；找不到回傳 -1。
 * open = 這段文字還在長（沒有句末標點確認結束），切點之後的尾巴可以很短；closed 時尾巴要夠長，避免切出碎片。
 */
function findSoftCut(seg: string, open: boolean): number {
  if (cjkCount(seg) >= 4) {
    // 1. Whisper 自己的分段銜接處（中日文字之間的空白）
    const gap = CJK_GAP.exec(seg);
    if (gap && cjkCount(seg.slice(0, gap.index)) >= SOFT_SPACE_MIN_CJK) return gap.index;
    if (cjkCount(seg) < SOFT_MAX_CJK) return -1;
    // 2. 太長：在逗號類標點切（前後都不要太短）
    let best = -1;
    CLAUSE_DELIMITER.lastIndex = 0;
    for (let m = CLAUSE_DELIMITER.exec(seg); m !== null; m = CLAUSE_DELIMITER.exec(seg)) {
      const end = m.index + 1;
      if (cjkCount(seg.slice(0, end)) >= SOFT_MIN_PREFIX_CJK && (open || cjkCount(seg.slice(end)) >= 8)) best = end;
    }
    if (best > 0) return best;
    // 3. 連逗號都沒有：超過硬上限才在第 SOFT_MAX_CJK 個字後切
    if (open && cjkCount(seg) >= HARD_MAX_CJK) {
      let n = 0;
      for (let i = 0; i < seg.length; i++) {
        if (CJK_CHAR_TEST.test(seg[i] as string) && ++n === SOFT_MAX_CJK) return i + 1;
      }
    }
    return -1;
  }
  // 拉丁文字：用詞數
  if (wordCount(seg) < SOFT_MAX_WORDS) return -1;
  let best = -1;
  CLAUSE_DELIMITER.lastIndex = 0;
  for (let m = CLAUSE_DELIMITER.exec(seg); m !== null; m = CLAUSE_DELIMITER.exec(seg)) {
    const end = m.index + 1;
    if (wordCount(seg.slice(0, end)) >= SOFT_MIN_WORDS && (open || wordCount(seg.slice(end)) >= 4)) best = end;
  }
  if (best > 0) return best;
  if (open && wordCount(seg) >= HARD_MAX_WORDS) {
    const re = /\S+\s*/g;
    let n = 0;
    for (let m = re.exec(seg); m !== null; m = re.exec(seg)) {
      if (++n === SOFT_MAX_WORDS) return m.index + m[0].length;
    }
  }
  return -1;
}
const CJK_CHAR_TEST = /[぀-ヿ一-鿿]/;

/** 在 rest 內依句末標點切句；沒有標點但太長時用軟切點。flushAll 時把最後沒有句號的尾巴也當成一句。回傳已消耗的字元數。 */
export function splitSentences(rest: string, flushAll: boolean): { sentences: Sentence[]; consumed: number } {
  const sentences: Sentence[] = [];
  const push = (start: number, end: number) => {
    const text = rest.slice(start, end).trim();
    if (text) sentences.push({ text, start, end });
  };
  /** 把 [start,end) 內需要的軟切點都切出去；closed 時最後一段也送出。回傳還沒送出的那一段的起點。 */
  const emit = (start: number, end: number, closed: boolean): number => {
    let from = start;
    for (;;) {
      const cut = findSoftCut(rest.slice(from, end), !closed);
      if (cut <= 0) break;
      push(from, from + cut);
      from += cut;
    }
    if (closed) {
      push(from, end);
      return end;
    }
    return from;
  };

  let segStart = 0;
  TERMINATOR.lastIndex = 0;
  for (let m = TERMINATOR.exec(rest); m !== null; m = TERMINATOR.exec(rest)) {
    const end = m.index + m[0].length;
    const next = rest[end];
    // 句末標點後必須是空白 / 結尾（避開 "2.5"、"U.S.A"）；中日文的 。！？ 不需要空白
    const boundary = end === rest.length || CJK_TERMINATOR.test(m[0]) || /\s/.test(next ?? '');
    if (!boundary) continue;
    const candidate = rest.slice(segStart, end);
    const lastToken = candidate.trim().split(/\s+/).pop() ?? '';
    if (ABBREVIATION.test(lastToken) || !substantial(candidate)) continue;
    segStart = emit(segStart, end, true);
  }
  // 最後一個標點之後的尾巴：flushAll 時全部送出；否則只送出「已經長到該切」的部分，其餘繼續等
  segStart = emit(segStart, rest.length, flushAll);
  return { sentences, consumed: segStart };
}

interface LineState {
  /** 這一行的 text 已經有多少字元被送出成 final */
  flushed: number;
  /** 這一行已送出幾句 final（用來組 segmentId） */
  count: number;
}

export class WlkNormalizer {
  private states: LineState[] = [];
  private lastPartialKey = '';
  private lastEndMs = 0;
  private offsetMs = 0;
  private snapshot: { lines: WlkLine[]; buffer: string } = { lines: [], buffer: '' };

  constructor(
    private readonly opts: {
      sourceLang: SourceLang;
      /** segmentId 前綴；每次重連換一個，避免不同連線的 id 撞在一起 */
      segmentPrefix: string;
    },
  ) {}

  /**
   * server 的時間軸從「這條連線收到的第一個音訊」算起；
   * 設定該音訊的 tCaptureMs，輸出的時間戳就會對齊擷取時間軸。
   */
  setOffset(ms: number): void {
    this.offsetMs = ms;
  }

  handle(msg: unknown): WlkEvent {
    if (typeof msg !== 'object' || msg === null) return { kind: 'ignored' };
    const m = msg as {
      type?: string;
      status?: string;
      error?: string;
      useAudioWorklet?: boolean;
      lines?: WlkLine[];
      buffer_transcription?: string;
    };

    if (m.type === 'config') return { kind: 'config', useAudioWorklet: m.useAudioWorklet === true };
    if (m.type === 'ready_to_stop') return { kind: 'ready_to_stop' };
    if (m.status === 'error' || (typeof m.error === 'string' && m.error)) {
      return { kind: 'error', message: m.error ?? 'whisper-server 回報錯誤' };
    }
    if (!Array.isArray(m.lines)) return { kind: 'ignored' };

    if (m.lines.length < this.states.length) this.states = []; // server 重置
    const buffer = (m.buffer_transcription ?? '').trim();
    this.snapshot = { lines: m.lines, buffer };
    const results = this.run(m.lines, buffer, false);
    return results.length > 0 ? { kind: 'results', results } : { kind: 'ignored' };
  }

  /**
   * 結束或斷線時呼叫：把還沒變成 final 的文字（最後一行沒有句號的尾巴、暫定文字）當成最後一句送出，
   * 避免停止時漏掉最後一句話。重複呼叫不會重複送出。
   */
  flush(): AsrResult[] {
    const { lines, buffer } = this.snapshot;
    const results = this.run(lines, buffer, true);
    this.snapshot = { lines, buffer: '' };
    return results;
  }

  private run(lines: WlkLine[], buffer: string, closeAll: boolean): AsrResult[] {
    const results: AsrResult[] = [];
    const lastIdx = lines.length - 1;
    const lastLine = lines[lastIdx];
    const lastIsSpeech = lastLine !== undefined && lastLine.speaker !== -2 && (lastLine.text ?? '').trim() !== '';

    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx] as WlkLine;
      const raw = line.text ?? '';
      const endMs = parseWlkTime(line.end) + this.offsetMs;
      if (endMs > this.lastEndMs) this.lastEndMs = endMs;
      if (line.speaker === -2 || raw.trim() === '') continue; // 靜音段

      const st = (this.states[idx] ??= { flushed: 0, count: 0 });
      // 最後一行還在長（開放）；前面的行已經關閉，剩下的尾巴要全部送出
      const open = idx === lastIdx && !closeAll;
      // 結束時，最後一行後面的暫定文字也併進來一起送出
      const text = idx === lastIdx && closeAll && buffer ? `${raw} ${buffer}` : raw;
      const { sentences, consumed } = splitSentences(text.slice(st.flushed), !open);

      const startMs = parseWlkTime(line.start) + this.offsetMs;
      const total = Math.max(1, text.length);
      const at = (pos: number) => Math.round(startMs + (pos / total) * Math.max(0, endMs - startMs));
      for (const s of sentences) {
        results.push({
          segmentId: `${this.opts.segmentPrefix}-${idx}-${st.count++}`,
          text: s.text,
          lang: resolveLang(line.detected_language, this.opts.sourceLang, s.text),
          final: true,
          tStartMs: at(st.flushed + s.start),
          tEndMs: at(st.flushed + s.end),
        });
      }
      st.flushed += consumed;
    }

    if (closeAll) {
      // 最後一行是靜音（或還沒有任何行）但有暫定文字：把它當成下一行的第一句送出
      if (!lastIsSpeech && buffer) {
        results.push({
          segmentId: `${this.opts.segmentPrefix}-${lines.length}-0`,
          text: buffer,
          lang: resolveLang(undefined, this.opts.sourceLang, buffer),
          final: true,
          tStartMs: this.lastEndMs,
          tEndMs: this.lastEndMs,
        });
      }
      this.lastPartialKey = '';
      return results;
    }

    // 暫定文字 = 最後一行尚未送出的已確定文字 + buffer。id 與它之後變成 final 時相同。
    let partialId: string;
    let partialText: string;
    let partialStart = Math.max(this.lastEndMs, this.offsetMs);
    let partialEnd = partialStart;
    if (lastIsSpeech && lastLine) {
      const st = this.states[lastIdx] as LineState;
      partialId = `${this.opts.segmentPrefix}-${lastIdx}-${st.count}`;
      const raw = lastLine.text ?? '';
      partialText = `${raw.slice(st.flushed)} ${buffer}`.trim();
      const startMs = parseWlkTime(lastLine.start) + this.offsetMs;
      const endMs = parseWlkTime(lastLine.end) + this.offsetMs;
      partialStart = Math.round(startMs + (st.flushed / Math.max(1, raw.length)) * Math.max(0, endMs - startMs));
      partialEnd = Math.max(partialStart, endMs);
    } else {
      partialId = `${this.opts.segmentPrefix}-${lines.length}-0`;
      partialText = buffer;
    }
    const key = `${partialId}\u0000${partialText}`;
    if (partialText && key !== this.lastPartialKey) {
      results.push({
        segmentId: partialId,
        text: partialText,
        lang: resolveLang(undefined, this.opts.sourceLang, partialText),
        final: false,
        tStartMs: partialStart,
        tEndMs: partialEnd,
      });
    }
    this.lastPartialKey = key;
    return results;
  }
}
