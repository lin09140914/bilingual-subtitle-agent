// Tool：export_markdown —— 輸出 Obsidian 相容的 Markdown（frontmatter + 單字/文法/慣用語）。
import { formatMmSs } from '../shared/video-clock';
import type { Lang, Level, NoteItem } from '../shared/types';
import type { NoteDetail, StudyNote } from './enrich';

export interface MarkdownMeta {
  title: string;
  url: string;
  level: Level;
  langs: [Lang, Lang];
  /** 建立日期 */
  created: Date;
}

/** frontmatter 的字串值：含特殊字元時加雙引號並跳脫。 */
export function yamlString(s: string): string {
  const oneLine = s.replace(/[\r\n]+/g, ' ').trim();
  if (oneLine && !/^[\s\-?:,[\]{}#&*!|>'"%@`]/.test(oneLine) && !/[:#]\s|\s#|:$/.test(oneLine) && !/["\\]/.test(oneLine)) return oneLine;
  return `"${oneLine.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** 內容裡的 Markdown 特殊字元跳脫，避免模型輸出或轉錄文字破壞版面或夾帶連結。 */
export function escapeMd(s: string): string {
  return s
    .replace(/[\r\n]+/g, ' ')
    .replace(/[\\`*_{}[\]<>|]/g, (c) => `\\${c}`)
    .trim();
}

const YOUTUBE_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be']);

/**
 * 回跳連結：只有 YouTube 網址能用 `t=` 參數跳到指定秒數。其他網站只回傳 `[mm:ss]` 純文字，不產生壞連結。
 * 沒有影片時間（非影片頁、時鐘沒資料）時回傳空字串。
 */
export function timeLink(url: string, videoTimeSec: number | undefined): string {
  if (videoTimeSec === undefined || !Number.isFinite(videoTimeSec)) return '';
  const label = formatMmSs(videoTimeSec);
  try {
    const u = new URL(url);
    if (!YOUTUBE_HOSTS.has(u.hostname)) return `[${label}]`;
    u.searchParams.delete('t');
    u.searchParams.delete('start');
    u.searchParams.set('t', `${Math.max(0, Math.floor(videoTimeSec))}s`);
    // 括號與空白會破壞 Markdown 連結語法
    const href = u.toString().replace(/\(/g, '%28').replace(/\)/g, '%29').replace(/ /g, '%20');
    return `[${label}](${href})`;
  } catch {
    return `[${label}]`;
  }
}

const SECTIONS: Array<{ kind: NoteItem['kind']; heading: string }> = [
  { kind: 'vocab', heading: '單字' },
  { kind: 'grammar', heading: '文法' },
  { kind: 'idiom', heading: '慣用語' },
];

const pad = (n: number) => String(n).padStart(2, '0');
export const formatDate = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** 延伸內容（AI 生成）的清單行；`indent` 是每行前面的縮排。 */
export function detailLines(detail: NoteDetail, indent = ''): string[] {
  const out: string[] = [];
  if (detail.usage) out.push(`${indent}- 怎麼用：${escapeMd(detail.usage)}`);
  if (detail.examples.length > 0) {
    out.push(`${indent}- 例句（AI 生成）`);
    for (const e of detail.examples) out.push(`${indent}  - ${escapeMd(e.text)} — ${escapeMd(e.zh)}`);
  }
  if (detail.dialogue) {
    out.push(`${indent}- 對話範例（AI 生成）${detail.dialogue.situation ? `：${escapeMd(detail.dialogue.situation)}` : ''}`);
    for (const l of detail.dialogue.lines) out.push(`${indent}  - **${l.speaker}**：${escapeMd(l.text)}（${escapeMd(l.zh)}）`);
  }
  return out;
}

export function exportMarkdown(items: readonly StudyNote[], meta: MarkdownMeta): string {
  const out: string[] = [
    '---',
    `title: ${yamlString(meta.title || '未命名')}`,
    `url: ${yamlString(meta.url)}`,
    `level: ${meta.level}`,
    `langs: [${meta.langs.join(', ')}]`,
    `created: ${formatDate(meta.created)}`,
    'tags: [language-notes]',
    '---',
  ];
  for (const { kind, heading } of SECTIONS) {
    out.push(`## ${heading}`);
    for (const it of items.filter((x) => x.kind === kind)) {
      const reading = it.reading ? `（${escapeMd(it.reading)}）` : '';
      // 行尾兩個空白 = Markdown 換行，下一行的引用接在同一個清單項目內
      out.push(`- **${escapeMd(it.surface)}**${reading} — ${escapeMd(it.meaning_zh)}（${it.level}）  `);
      const link = timeLink(meta.url, it.videoTimeSec);
      out.push(`  > 原句：${escapeMd(it.example)}${link ? ` ${link}` : ''}`);
      if (it.detail) out.push('', ...detailLines(it.detail, '  '));
    }
  }
  return `${out.join('\n')}\n`;
}
