import type { Lang } from '../shared/types';

/**
 * 譯文快取（LRU）。鍵 = 模型 + 語言對 + 原文，直接用字串而不是雜湊：沒有碰撞風險，記憶體也不大（上限筆數）。
 * 同一句話（例如口頭禪、重複的歌詞/台詞）不用再付一次 LLM 呼叫。
 */
export class TranslationCache {
  private readonly map = new Map<string, string>();

  constructor(private readonly maxSize: number) {}

  static key(model: string, source: Lang | undefined, target: Lang, text: string): string {
    return `${model}\u0000${source ?? '?'}>${target}\u0000${text}`;
  }

  get(key: string): string | undefined {
    const v = this.map.get(key);
    if (v === undefined) return undefined;
    this.map.delete(key); // 移到最新
    this.map.set(key, v);
    return v;
  }

  set(key: string, value: string): void {
    this.map.delete(key);
    this.map.set(key, value);
    while (this.map.size > this.maxSize) {
      const oldest = this.map.keys().next().value as string;
      this.map.delete(oldest);
    }
  }

  get size(): number {
    return this.map.size;
  }
}
