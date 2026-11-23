import { TranslationFormatError } from '../llm/errors';

/**
 * 解析模型回傳的譯文：必須是字串陣列，長度與順序和輸入一致，否則丟 TranslationFormatError 讓管線重試。
 * 容忍：markdown 程式碼框、`{ "translations": [...] }` 這類包一層的物件、n=1 時直接回字串。
 */
export function parseTranslations(text: string, expected: number): string[] {
  let raw = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(raw);
  if (fenced) raw = (fenced[1] as string).trim();

  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new TranslationFormatError('回傳內容不是有效的 JSON');
  }

  if (typeof value === 'string' && expected === 1) value = [value];
  if (!Array.isArray(value) && typeof value === 'object' && value !== null) {
    const arrays = Object.values(value).filter(Array.isArray);
    if (arrays.length === 1) value = arrays[0];
  }
  if (!Array.isArray(value)) throw new TranslationFormatError('回傳內容不是陣列');
  if (value.length !== expected) {
    throw new TranslationFormatError(`回傳 ${value.length} 筆，應為 ${expected} 筆`);
  }
  if (!value.every((v) => typeof v === 'string')) throw new TranslationFormatError('陣列內有非字串的項目');
  return (value as string[]).map((s) => s.trim());
}
