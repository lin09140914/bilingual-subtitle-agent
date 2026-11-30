// 把詞彙庫與本次筆記排版成 Markdown（Obsidian 相容）。
// 原則：程式只改自己的「受管區塊」；使用者在區塊外寫的東西、改過的 frontmatter 都保留。
import { detailLines, escapeMd, formatDate, timeLink, yamlString } from '../agent/markdown';
import type { Lang, Level, NoteKind, Session } from '../shared/types';
import type { LexiconEntry } from './lexicon';

export const BLOCK_START = '<!-- agent:start 自動產生的區塊，重新產生時會覆蓋；自己的筆記請寫在區塊外 -->';
export const BLOCK_END = '<!-- agent:end -->';
const BLOCK_RE = /<!-- agent:start[^>]*-->[\s\S]*?<!-- agent:end -->/;

export const SESSION_DIR = '筆記';
export const WORD_DIR = '單字';
export const WORD_LIST_PATH = '單字表.md';

const KIND_LABEL: Record<NoteKind, string> = { vocab: '單字', grammar: '文法', idiom: '慣用語' };
const LANG_LABEL: Record<Lang, string> = { en: '英文', ja: '日文', zh: '中文' };

/**
 * 沒有舊內容 → 標頭 + 區塊 + 尾段；有區塊 → 只換掉區塊；
 * 區塊被使用者刪掉了 → 在最後面補一個新區塊（不覆蓋任何既有內容）。
 */
export function upsertBlock(existing: string | null, header: string, body: string, tail = ''): string {
  const block = `${BLOCK_START}\n${body.trimEnd()}\n${BLOCK_END}`;
  if (existing === null) return `${header.trimEnd()}\n${block}\n${tail ? `\n${tail.trimEnd()}\n` : ''}`;
  if (BLOCK_RE.test(existing)) return existing.replace(BLOCK_RE, () => block);
  return `${existing.trimEnd()}\n\n${block}\n`;
}

/** frontmatter 裡的某個欄位（只讀第一個 --- 區塊） */
export function frontmatterValue(content: string, key: string): string | null {
  const fm = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(content)?.[1];
  const m = fm ? new RegExp(`^${key}:[ \\t]*(.*)$`, 'm').exec(fm) : null;
  return m ? (m[1] as string).trim().replace(/^["']|["']$/g, '') : null;
}

/** 詞彙筆記的狀態；使用者把 status 改成 known / 已掌握 就代表會了 */
export function parseStatus(content: string): 'learning' | 'known' | null {
  const v = frontmatterValue(content, 'status')?.toLowerCase();
  if (!v) return null;
  return /^(known|mastered|已掌握|已學會|會了)$/.test(v) ? 'known' : 'learning';
}

/**
 * 詞或標題 → 檔名。要同時滿足 Windows、Obsidian 連結，以及瀏覽器的資料夾寫入（File System Access）。
 * 瀏覽器比 Windows 嚴：控制字元與隱形格式字元、開頭或結尾的空白 / `.` / `~`、某些含 `~` 的短檔名
 * 都會以 "Name is not allowed." 拒絕（依 Chromium base/i18n/file_util_icu.cc）。
 */
export function safeFileStem(name: string, fallback = '未命名'): string {
  const replaced = name
    .normalize('NFC')
    .replace(/[\p{Cf}\p{Cs}\p{Noncharacter_Code_Point}]/gu, '') // 看不見的字元直接拿掉
    .replace(/[\p{Cc}\\/:*?"<>|#^[\]]/gu, ' ')
    .replace(/~/g, '～') // 文法詞常寫成「~てしまう」：換成全形，意思不變
    .replace(/\s+/g, ' ');
  const trimEnds = (s: string) => s.replace(/^[.\s]+|[.\s]+$/g, '');
  // 依「字」截斷，不能把代理對（emoji、罕用漢字）切成一半
  const cleaned = trimEnds([...trimEnds(replaced)].slice(0, 80).join(''));
  const base = cleaned || fallback;
  // Windows 保留裝置名：第一個 "." 之前是保留名就不行（"CON"、"aux. verbs"）
  return base.replace(/^(con|prn|aux|nul|com\d|lpt\d|conin\$|conout\$|clock\$)(?=\s*(\.|$))/i, '$1_');
}

const encodeSegment = (s: string) => encodeURIComponent(s).replace(/\(/g, '%28').replace(/\)/g, '%29');

/** 從 `from` 檔到 `to` 檔的相對 Markdown 連結網址（不依賴 vault 根目錄在哪） */
export function relativeHref(from: string, to: string): string {
  const a = from.split('/').slice(0, -1);
  const b = to.split('/');
  let i = 0;
  while (i < a.length && i < b.length - 1 && a[i] === b[i]) i++;
  return [...a.slice(i).map(() => '..'), ...b.slice(i).map(encodeSegment)].join('/');
}

export const mdLink = (label: string, from: string, to: string): string => `[${escapeMd(label)}](${relativeHref(from, to)})`;

// ── 詞彙筆記 ────────────────────────────────────────
export function wordNoteHeader(e: LexiconEntry): string {
  return [
    '---',
    'type: vocab-note',
    `lang: ${e.lang}`,
    `word: ${yamlString(e.surface)}`,
    `level: ${e.level}`,
    `kind: ${e.kind}`,
    'status: learning',
    `tags: [language-notes, ${e.kind}]`,
    '---',
    `# ${escapeMd(e.surface)}`,
  ].join('\n');
}

export const WORD_NOTE_TAIL = '> 學會了就把上面的 `status: learning` 改成 `status: known`，之後的筆記就不會再列它。\n\n## 我的筆記\n';

export function wordNoteBody(e: LexiconEntry): string {
  const reading = e.reading ? `（${escapeMd(e.reading)}）` : '';
  const out = [`**意思**：${escapeMd(e.meaning_zh)}${reading ? ` ${reading}` : ''} · ${e.level} · ${KIND_LABEL[e.kind]}`, ''];
  if (e.detail) {
    out.push('> 以下的用法、例句與對話由 AI 生成，可能有錯；重要的用法請再查證。', '');
    if (e.detail.usage) out.push('## 怎麼用', escapeMd(e.detail.usage), '');
    if (e.detail.examples.length > 0) {
      out.push('## 例句（AI 生成）', ...e.detail.examples.map((x) => `- ${escapeMd(x.text)}\n  ${escapeMd(x.zh)}`), '');
    }
    if (e.detail.dialogue) {
      out.push('## 對話範例（AI 生成）');
      if (e.detail.dialogue.situation) out.push(`情境：${escapeMd(e.detail.dialogue.situation)}`, '');
      out.push(...e.detail.dialogue.lines.map((l) => `- **${l.speaker}**：${escapeMd(l.text)}\n  ${escapeMd(l.zh)}`), '');
    }
  }
  out.push('## 在影片中出現（原句）');
  for (const o of e.occurrences) {
    const time = timeLink(o.url, o.videoTimeSec);
    out.push(`- ${o.date} ${mdLink(o.title || '筆記', e.file, o.notePath)}：${escapeMd(o.example)}${time ? ` ${time}` : ''}`);
  }
  return out.join('\n');
}

// ── 每次擷取的筆記 ──────────────────────────────────
export interface SessionNoteMeta {
  session: Session;
  level: Level;
  langs: [Lang, Lang];
  created: Date;
}

export function sessionNoteHeader(m: SessionNoteMeta): string {
  return [
    '---',
    `title: ${yamlString(m.session.title || '未命名')}`,
    `url: ${yamlString(m.session.url)}`,
    `level: ${m.level}`,
    `langs: [${m.langs.join(', ')}]`,
    `created: ${formatDate(m.created)}`,
    'tags: [language-notes]',
    `session: ${yamlString(m.session.id)}`,
    '---',
  ].join('\n');
}

export interface SessionNoteItem {
  entry: LexiconEntry;
  /** 本次影片裡的原句 */
  occurrence: Occurrence_;
}
type Occurrence_ = LexiconEntry['occurrences'][number];

/** 新詞列出摘要並連到詞彙筆記；以前收錄過的詞只放連結，不重複內容。 */
export function sessionNoteBody(notePath: string, url: string, fresh: readonly SessionNoteItem[], reviewed: readonly SessionNoteItem[]): string {
  const out: string[] = [`單字表：${mdLink('單字表', notePath, WORD_LIST_PATH)}`, ''];
  for (const kind of ['vocab', 'grammar', 'idiom'] as const) {
    out.push(`## ${KIND_LABEL[kind]}`);
    for (const { entry, occurrence } of fresh.filter((x) => x.entry.kind === kind)) {
      const reading = entry.reading ? `（${escapeMd(entry.reading)}）` : '';
      const time = timeLink(url, occurrence.videoTimeSec);
      out.push(`- **${mdLink(entry.surface, notePath, entry.file)}**${reading} — ${escapeMd(entry.meaning_zh)}（${entry.level}）  `);
      out.push(`  > 原句：${escapeMd(occurrence.example)}${time ? ` ${time}` : ''}`);
      if (entry.detail) out.push('', ...detailLines(entry.detail, '  '));
    }
  }
  if (reviewed.length > 0) {
    out.push('## 之前學過（本次又出現）');
    for (const { entry, occurrence } of reviewed) {
      const time = timeLink(url, occurrence.videoTimeSec);
      out.push(`- ${mdLink(entry.surface, notePath, entry.file)}${time ? ` ${time}` : ''}`);
    }
  }
  return out.join('\n');
}

// ── 單字表 ──────────────────────────────────────────
/** `known` = 已掌握詞的 key 集合 */
export function wordListBody(entries: readonly LexiconEntry[], known: ReadonlySet<string>): string {
  const learning = entries.filter((e) => !known.has(e.key));
  const done = entries.filter((e) => known.has(e.key));
  const out = [`共 ${entries.length} 個：學習中 ${learning.length}、已掌握 ${done.length}`, ''];
  const table = (list: readonly LexiconEntry[]) => {
    out.push('| 詞 | 讀音 | 意思 | 程度 | 類型 | 出現次數 |', '| --- | --- | --- | --- | --- | --- |');
    const sorted = [...list].sort((a, b) => a.level.localeCompare(b.level) || a.surface.localeCompare(b.surface));
    for (const e of sorted) {
      out.push(
        `| ${mdLink(e.surface, WORD_LIST_PATH, e.file)} | ${escapeMd(e.reading ?? '')} | ${escapeMd(e.meaning_zh)} | ${e.level} | ${KIND_LABEL[e.kind]} | ${e.occurrences.length} |`,
      );
    }
    out.push('');
  };
  for (const lang of ['en', 'ja', 'zh'] as const) {
    const list = learning.filter((e) => e.lang === lang);
    if (list.length === 0) continue;
    out.push(`## 學習中：${LANG_LABEL[lang]}（${list.length}）`);
    table(list);
  }
  if (done.length > 0) {
    out.push(`## 已掌握（${done.length}）`);
    table(done);
  }
  return out.join('\n');
}

export const WORD_LIST_HEADER = ['---', 'type: vocab-list', 'tags: [language-notes]', '---', '# 單字表'].join('\n');
