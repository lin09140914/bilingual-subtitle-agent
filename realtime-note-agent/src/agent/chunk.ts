import type { CleanSegment } from './sanitize';

export interface ChunkOptions {
  maxChars?: number;
  maxSegments?: number;
}

/** 依順序把句子切成適合一次丟給 LLM 的區塊（小模型一次塞太多會漏項或亂掉）。 */
export function chunkSegments(segments: readonly CleanSegment[], opts: ChunkOptions = {}): CleanSegment[][] {
  const maxChars = opts.maxChars ?? 1500;
  const maxSegments = opts.maxSegments ?? 15;
  const chunks: CleanSegment[][] = [];
  let cur: CleanSegment[] = [];
  let chars = 0;
  for (const s of segments) {
    const len = s.text.length + (s.translation?.length ?? 0);
    if (cur.length > 0 && (cur.length >= maxSegments || chars + len > maxChars)) {
      chunks.push(cur);
      cur = [];
      chars = 0;
    }
    cur.push(s);
    chars += len;
  }
  if (cur.length > 0) chunks.push(cur);
  return chunks;
}
