// Guardrail 2：LLM 輸出的結構驗證（失敗 → 重試 → 降級）＋ 內容落地檢查（模型說的要真的出現在轉錄裡）。
import type { Lang, Level, NoteItem, NoteKind } from '../shared/types';
import { convertLevel, isLevel, scaleForLang } from './levels';
import type { CleanSegment } from './sanitize';

/** 回傳不是預期結構：由管線決定是否重試 */
export class ExtractionFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExtractionFormatError';
  }
}

export interface RawItem {
  kind: NoteKind;
  surface: string;
  reading?: string;
  meaning_zh: string;
  level: Level;
  example: string;
  segmentId: string;
}

const KINDS: readonly string[] = ['vocab', 'grammar', 'idiom'];
const MAX = { surface: 80, reading: 80, meaning: 200, example: 400 };

function str(o: Record<string, unknown>, key: string, where: string, optional = false): string | undefined {
  const v = o[key];
  if (v === undefined || v === null || v === '') {
    if (optional) return undefined;
    throw new ExtractionFormatError(`${where}.${key} 缺少或為空`);
  }
  if (typeof v !== 'string') throw new ExtractionFormatError(`${where}.${key} 不是字串`);
  return v.trim();
}

/**
 * 解析模型回傳：必須是 `{"items":[…]}`（也容忍直接回陣列、markdown 程式碼框），
 * 每個項目欄位齊全、型別正確、kind 與 level 在允許範圍內，否則丟 ExtractionFormatError。
 */
export function parseExtraction(text: string): RawItem[] {
  let raw = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(raw);
  if (fenced) raw = (fenced[1] as string).trim();

  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new ExtractionFormatError('不是有效的 JSON');
  }
  const list = Array.isArray(value) ? value : (value as { items?: unknown } | null)?.items;
  if (!Array.isArray(list)) throw new ExtractionFormatError('缺少 items 陣列');

  return list.map((it, i) => {
    const where = `items[${i}]`;
    if (typeof it !== 'object' || it === null || Array.isArray(it)) throw new ExtractionFormatError(`${where} 不是物件`);
    const o = it as Record<string, unknown>;
    const kind = str(o, 'kind', where) as string;
    if (!KINDS.includes(kind)) throw new ExtractionFormatError(`${where}.kind 必須是 vocab/grammar/idiom`);
    const levelRaw = (str(o, 'level', where) as string).toUpperCase();
    if (!isLevel(levelRaw)) throw new ExtractionFormatError(`${where}.level「${levelRaw}」不是 CEFR/JLPT 等級`);
    const reading = str(o, 'reading', where, true);
    return {
      kind: kind as NoteKind,
      surface: str(o, 'surface', where) as string,
      ...(reading ? { reading } : {}),
      meaning_zh: str(o, 'meaning_zh', where) as string,
      level: levelRaw,
      example: str(o, 'example', where) as string,
      segmentId: str(o, 'segmentId', where) as string,
    };
  });
}

// ── 內容落地檢查 ────────────────────────────────────
/** 比對用的正規化：NFKC、小寫、去掉所有空白與標點 */
export function normalizeForMatch(s: string): string {
  return s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

/**
 * surface 是否真的出自 example：整串包含，或（動詞變化、單複數）共用字首。
 * 英文字首至少 4 個字母；中日文至少 2 個字。
 */
export function isGrounded(surface: string, example: string): boolean {
  const s = normalizeForMatch(surface);
  const e = normalizeForMatch(example);
  if (!s) return false;
  if (e.includes(s)) return true;
  const cjk = /[぀-ヿ一-鿿]/.test(s);
  const stemLen = cjk ? 2 : 4;
  if (s.length < stemLen) return false;
  // 多詞片語：每個詞都要找得到字首
  const words = surface.normalize('NFKC').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  if (!cjk && words.length > 1) {
    const exWords = example.normalize('NFKC').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    return words.every((w) => w.length < 3 || exWords.some((x) => x.startsWith(w.slice(0, Math.min(4, w.length)))));
  }
  const stem = s.slice(0, Math.min(stemLen + (cjk ? 0 : 1), s.length));
  return e.includes(stem);
}

const HAS_KANJI = /[一-鿿]/;
const KANA_ONLY = /^[぀-ヿー・\s]+$/;

/**
 * 讀音只在「表記含漢字」且「全是假名」時保留。小模型常替片假名外來語編出讀音
 * （實測 qwen3.5:4b 把 スマートフォン 標成「しもうとふん」），這種一律丟掉。
 * 保留下來的讀音仍由模型產生，可能有誤（無法用規則驗證）。
 */
export function cleanReading(surface: string, reading: string | undefined): string | undefined {
  if (!reading || !HAS_KANJI.test(surface) || !KANA_ONLY.test(reading)) return undefined;
  return reading.trim();
}

export interface DroppedItem {
  reason: 'unknown-segment' | 'example-not-in-segment' | 'surface-not-in-example' | 'too-long';
  surface: string;
}

/**
 * 把模型回傳的項目對回轉錄：segmentId 必須存在、example 必須是該句的原文片段、surface 必須出自 example。
 * 通不過的丟棄並記錄（不重試：這是內容問題，不是格式問題）。level 轉成該語言使用的尺度。
 */
export function groundItems(
  raw: readonly RawItem[],
  chunk: readonly CleanSegment[],
  sourceLang: Lang,
): { items: NoteItem[]; dropped: DroppedItem[] } {
  const byId = new Map(chunk.map((s) => [s.id, s]));
  const scale = scaleForLang(sourceLang);
  const items: NoteItem[] = [];
  const dropped: DroppedItem[] = [];
  for (const r of raw) {
    const seg = byId.get(r.segmentId);
    if (!seg) {
      dropped.push({ reason: 'unknown-segment', surface: r.surface });
      continue;
    }
    if (
      r.surface.length > MAX.surface ||
      r.example.length > MAX.example ||
      r.meaning_zh.length > MAX.meaning ||
      (r.reading?.length ?? 0) > MAX.reading
    ) {
      dropped.push({ reason: 'too-long', surface: r.surface });
      continue;
    }
    if (!normalizeForMatch(seg.text).includes(normalizeForMatch(r.example))) {
      dropped.push({ reason: 'example-not-in-segment', surface: r.surface });
      continue;
    }
    if (!isGrounded(r.surface, r.example)) {
      dropped.push({ reason: 'surface-not-in-example', surface: r.surface });
      continue;
    }
    const reading = cleanReading(r.surface, r.reading);
    items.push({
      kind: r.kind,
      surface: r.surface,
      ...(reading ? { reading } : {}),
      meaning_zh: r.meaning_zh,
      level: convertLevel(r.level, scale),
      example: r.example,
      segmentId: r.segmentId,
    });
  }
  return { items, dropped };
}
