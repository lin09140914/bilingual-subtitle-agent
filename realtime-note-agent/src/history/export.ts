// 歷史紀錄的匯出格式（純函式）：SRT 字幕檔、雙語逐字稿文字。
import { buildCues, type Cue } from '../shared/subtitle-track';
import { formatMmSs, videoTimeAt } from '../shared/video-clock';
import type { HistoryRecord } from './store';

const pad = (n: number, w = 2): string => String(n).padStart(w, '0');

/** 秒 → SRT 時間碼 `HH:MM:SS,mmm` */
export function srtTime(sec: number): string {
  const ms = Math.max(0, Math.round(sec * 1000));
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  return `${pad(h)}:${pad(m)}:${pad(s)},${pad(ms % 1000, 3)}`;
}

/** 這筆紀錄的字幕軌（影片時間軸）；沒有影片時鐘的紀錄會是空的。 */
export function cuesOf(r: HistoryRecord): Cue[] {
  return buildCues(r.segments, (ms) => videoTimeAt(r.clock, ms), r.targetLang);
}

/** SRT：譯文在上、原文在下；沒有譯文只放原文。沒有影片時鐘時回傳 null（無法對應影片時間）。 */
export function formatSrt(r: HistoryRecord): string | null {
  const cues = cuesOf(r);
  if (cues.length === 0) return null;
  return (
    cues
      .map((c, i) => `${i + 1}\n${srtTime(c.startSec)} --> ${srtTime(c.endSec)}\n${c.translation ? `${c.translation}\n${c.text}` : c.text}\n`)
      .join('\n')
  );
}

const fmtDate = (ms: number): string => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

/** 雙語逐字稿（純文字／Markdown 都能讀）：每句一行原文、一行譯文；有影片時間就標 `[mm:ss]`。 */
export function formatTranscript(r: HistoryRecord): string {
  const lines: string[] = [
    `# ${r.title || r.url || '（無標題）'}`,
    '',
    `- 網址：${r.url || '（無）'}`,
    `- 擷取時間：${fmtDate(r.startedAt)}`,
    `- 語言：${r.sourceLang} → ${r.targetLang}（${r.mode === 'record' ? '先錄後處理' : '即時'}）`,
    `- 句數：${r.segmentCount}`,
    '',
  ];
  const sorted = [...r.segments].sort((a, b) => a.tStartMs - b.tStartMs);
  for (const s of sorted) {
    const vt = videoTimeAt(r.clock, s.tStartMs);
    const stamp = vt !== undefined ? `[${formatMmSs(vt)}] ` : '';
    lines.push(`${stamp}${s.text}`);
    const t = s.translations[r.targetLang]?.trim();
    if (t && t !== s.text) lines.push(`    ${t}`);
    lines.push('');
  }
  return lines.join('\n');
}

/** 下載用的檔名：去掉檔名不允許的字元、限制長度 */
export function safeFileName(title: string, fallback: string): string {
  const base = title.replace(/[\\/:*?"<>|\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
  return base || fallback;
}
