import { describe, expect, it } from 'vitest';
import { escapeMd, exportMarkdown, timeLink, yamlString } from '../../src/agent/markdown';
import type { NoteItem } from '../../src/shared/types';

const meta = {
  title: 'System Design Basics',
  url: 'https://www.youtube.com/watch?v=abc123',
  level: 'B1' as const,
  langs: ['en', 'zh'] as ['en', 'zh'],
  created: new Date(2026, 10, 13),
};
const item = (over: Partial<NoteItem> = {}): NoteItem => ({
  kind: 'vocab',
  surface: 'ubiquitous',
  meaning_zh: '無所不在的',
  level: 'B2',
  example: 'Smartphones are ubiquitous.',
  segmentId: 's1',
  videoTimeSec: 42,
  ...over,
});

describe('timeLink：回跳連結', () => {
  it('YouTube：加上 &t=42s，且取代原本的 t / start 參數', () => {
    expect(timeLink('https://www.youtube.com/watch?v=abc', 42)).toBe('[00:42](https://www.youtube.com/watch?v=abc&t=42s)');
    expect(timeLink('https://www.youtube.com/watch?v=abc&t=5s&start=9', 75.9)).toBe('[01:15](https://www.youtube.com/watch?v=abc&t=75s)');
    expect(timeLink('https://youtu.be/abc', 3700)).toBe('[1:01:40](https://youtu.be/abc?t=3700s)');
  });

  it('非 YouTube 網站：只有 [mm:ss] 純文字，不產生壞連結', () => {
    expect(timeLink('https://example.com/video/42', 42)).toBe('[00:42]');
    expect(timeLink('https://vimeo.com/123', 90)).toBe('[01:30]');
  });

  it('沒有影片時間 / 網址壞掉 → 空字串或純文字，不丟例外', () => {
    expect(timeLink('https://www.youtube.com/watch?v=abc', undefined)).toBe('');
    expect(timeLink('https://www.youtube.com/watch?v=abc', Number.NaN)).toBe('');
    expect(timeLink('not a url', 42)).toBe('[00:42]');
    expect(timeLink('', 42)).toBe('[00:42]');
  });

  it('網址中的括號與空白被編碼，不會破壞 Markdown 連結', () => {
    expect(timeLink('https://www.youtube.com/watch?v=a(b)c&x=1 2', 5)).toBe('[00:05](https://www.youtube.com/watch?v=a%28b%29c&x=1+2&t=5s)');
  });
});

describe('exportMarkdown', () => {
  it('frontmatter 與三個段落、單字格式符合規格範例', () => {
    const md = exportMarkdown([item()], meta);
    expect(md).toBe(
      [
        '---',
        'title: System Design Basics',
        'url: https://www.youtube.com/watch?v=abc123',
        'level: B1',
        'langs: [en, zh]',
        'created: 2026-11-13',
        'tags: [language-notes]',
        '---',
        '## 單字',
        '- **ubiquitous** — 無所不在的（B2）  ',
        '  > 原句：Smartphones are ubiquitous. [00:42](https://www.youtube.com/watch?v=abc123&t=42s)',
        '## 文法',
        '## 慣用語',
        '',
      ].join('\n'),
    );
  });

  it('依種類分段；日文帶讀音；非 YouTube 只有 [mm:ss]；沒有影片時間就不加時間', () => {
    const md = exportMarkdown(
      [
        item({ kind: 'vocab', surface: '歴史', reading: 'れきし', meaning_zh: '歷史', level: 'N3', example: '歴史について話します。', videoTimeSec: 7 }),
        item({ kind: 'grammar', surface: 'に伴って', meaning_zh: '隨著', level: 'N2', example: '変化に伴って増える。', videoTimeSec: undefined }),
        item({ kind: 'idiom', surface: 'cut down on', meaning_zh: '減少', level: 'B2', example: 'cut down on latency', videoTimeSec: 100 }),
      ],
      { ...meta, url: 'https://example.com/video/42', level: 'N3', langs: ['ja', 'zh'] },
    );
    expect(md).toContain('level: N3\nlangs: [ja, zh]');
    expect(md).toContain('## 單字\n- **歴史**（れきし） — 歷史（N3）  \n  > 原句：歴史について話します。 [00:07]\n## 文法');
    expect(md).toContain('- **に伴って** — 隨著（N2）  \n  > 原句：変化に伴って増える。\n## 慣用語');
    expect(md).toContain('  > 原句：cut down on latency [01:40]\n');
    expect(md).not.toMatch(/\]\(https:\/\/example\.com/); // 不產生壞連結
  });

  it('標題含冒號、引號時 frontmatter 仍是合法 YAML（加引號並跳脫）', () => {
    const md = exportMarkdown([], { ...meta, title: 'Part 1: "Intro" #1' });
    expect(md).toContain('title: "Part 1: \\"Intro\\" #1"');
    expect(yamlString('plain title')).toBe('plain title');
    expect(yamlString('- leading dash')).toBe('"- leading dash"');
    expect(yamlString('line1\nline2')).toBe('line1 line2');
    expect(exportMarkdown([], { ...meta, title: '' })).toContain('title: 未命名');
  });

  it('內容中的 Markdown / 連結語法被跳脫：模型輸出或轉錄不能夾帶連結或破壞版面', () => {
    const md = exportMarkdown(
      [item({ surface: '**bold** [x](javascript:alert(1))', meaning_zh: 'a\nb', example: '[click](http://evil.example) <script>' })],
      meta,
    );
    // 唯一合法的連結是我們自己產生的回跳連結；其餘內容不得出現「未跳脫的 ](」，也就不會變成可點的連結
    const ourLink = '[00:42](https://www.youtube.com/watch?v=abc123&t=42s)';
    expect(md).toContain(ourLink);
    // 只檢查項目內容（frontmatter 的 langs: [en, zh] 本來就有方括號）
    const body = md.slice(md.indexOf('## 單字')).replace(ourLink, '');
    const unescapedCloseOpen = /(?<!\\)\]\(/; // 未跳脫的 ]( 才會形成連結
    const unescapedBracket = /(?<!\\)\[/;
    expect(body).not.toMatch(unescapedCloseOpen);
    expect(body).not.toMatch(unescapedBracket);
    expect(md).not.toContain('<script>');
    expect(md).toContain('\\*\\*bold\\*\\*');
    expect(md.split('\n').filter((l) => l.startsWith('- ')).length).toBe(1); // 沒有被換行拆成多個項目
  });

  it('escapeMd：換行變空白', () => {
    expect(escapeMd('a\r\nb_c')).toBe('a b\\_c');
  });

  it('沒有任何項目：只有 frontmatter 與三個標題', () => {
    expect(exportMarkdown([], meta).split('\n').filter((l) => l.startsWith('## '))).toEqual(['## 單字', '## 文法', '## 慣用語']);
  });
});
