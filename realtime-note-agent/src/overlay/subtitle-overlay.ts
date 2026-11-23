// 字幕覆蓋層：由 background 在開始擷取後用 chrome.scripting 注入分頁（含 iframe）；必須是不含 import 的單一檔案。
// 兩種顯示方式：
//   即時：擷取期間，final 一到先顯示原文，譯文回來再補上（realtime 模式）。
//   字幕軌：擷取結束後 background 送來整條字幕軌，之後重看影片時依 video.currentTime 顯示（兩種模式都有）。
// 只有「含主要影片」的 frame 會顯示；全部用 textContent 寫入文字（轉錄與譯文來自網頁音訊與模型，不可當 HTML）。
import type { Msg } from '../shared/messages';
import type { Cue, OverlayCmd } from '../shared/subtitle-track';
import type { Lang } from '../shared/types';
import { findCue, fontSizeFor, LiveSubtitleBuffer, shouldRenderInFrame } from './subtitle-core';

interface Globals {
  __noteAgentOverlay?: { destroy(): void };
  __noteAgentOverlayConfig?: { sessionId: string; targetLang: Lang; live: boolean };
}

const g = globalThis as unknown as Globals;
g.__noteAgentOverlay?.destroy(); // 重複注入時先清掉舊的
const initial = g.__noteAgentOverlayConfig;
if (initial) start(initial);

function pickVideo(): HTMLVideoElement | null {
  // 與 video-clock-core 的 pickMainVideo 相同規則；不能 import（會讓注入腳本不再是單一檔案）
  let best: HTMLVideoElement | null = null;
  let bestScore = -1;
  for (const v of Array.from(document.getElementsByTagName('video'))) {
    if (v.readyState < 1 || v.clientWidth < 120 || v.clientHeight < 70) continue;
    const score = (v.paused ? 0 : 1e9) + v.clientWidth * v.clientHeight;
    if (score > bestScore) {
      best = v;
      bestScore = score;
    }
  }
  return best;
}

function start(cfg: { sessionId: string; targetLang: Lang; live: boolean }): void {
  let sessionId = cfg.sessionId;
  let targetLang = cfg.targetLang;
  let liveEnabled = cfg.live;
  let cues: Cue[] | null = null;
  const live = new LiveSubtitleBuffer();

  const host = document.createElement('div');
  host.setAttribute('data-note-agent', 'subtitle-overlay');
  host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
  const shadow = host.attachShadow({ mode: 'closed' });
  const style = document.createElement('style');
  style.textContent = `
    .box { position: fixed; display: none; text-align: center; box-sizing: border-box; }
    .line { display: inline-block; max-width: 100%; margin: 2px 0; padding: 4px 12px; border-radius: 6px;
            background: rgba(0,0,0,.62); color: #fff; line-height: 1.35; white-space: pre-wrap;
            text-shadow: 0 1px 2px rgba(0,0,0,.8); font-family: system-ui, 'Noto Sans TC', 'Noto Sans JP', sans-serif; }
    .orig { color: #d0d0d0; font-size: .72em; }
    .tr { font-weight: 600; }
    .row { display: block; }
  `;
  const box = document.createElement('div');
  box.className = 'box';
  shadow.append(style, box);

  let lastKey = '';
  const render = (): void => {
    const video = pickVideo();
    if (!shouldRenderInFrame(video !== null) || video === null) {
      box.style.display = 'none';
      return;
    }
    // 掛在全螢幕元素內才看得到（YouTube 全螢幕的是播放器容器）；全螢幕元素是 <video> 本身時放不進去
    const fs = document.fullscreenElement;
    const parent = fs && !(fs instanceof HTMLVideoElement) ? fs : document.documentElement;
    if (host.parentNode !== parent) parent.appendChild(host);

    let lines: Array<{ text: string; translation?: string }> = [];
    if (cues) {
      const c = findCue(cues, video.currentTime);
      if (c) lines = [c.translation !== undefined ? { text: c.text, translation: c.translation } : { text: c.text }];
    } else if (liveEnabled) {
      lines = live.visible(Date.now()).map((l) => (l.translation !== undefined ? { text: l.text, translation: l.translation } : { text: l.text }));
    }
    if (lines.length === 0) {
      box.style.display = 'none';
      lastKey = '';
      return;
    }

    const r = video.getBoundingClientRect();
    const size = fontSizeFor(r.width);
    box.style.display = 'block';
    box.style.left = `${Math.round(r.left + r.width * 0.05)}px`;
    box.style.width = `${Math.round(r.width * 0.9)}px`;
    // 以影片底邊定位（往上留 8%），字幕往上長；不用 bottom（iframe／全螢幕時 innerHeight 不一定等於影片所在的視窗）
    box.style.top = `${Math.round(r.bottom - r.height * 0.08)}px`;
    box.style.transform = 'translateY(-100%)';
    box.style.fontSize = `${size}px`;

    const key = JSON.stringify(lines);
    if (key === lastKey) return;
    lastKey = key;
    box.replaceChildren(
      ...lines.map((l) => {
        const row = document.createElement('div');
        row.className = 'row';
        const span = document.createElement('span');
        span.className = 'line';
        if (l.translation !== undefined) {
          const tr = document.createElement('div');
          tr.className = 'tr';
          tr.textContent = l.translation;
          const orig = document.createElement('div');
          orig.className = 'orig';
          orig.textContent = l.text;
          span.append(tr, orig);
        } else {
          const only = document.createElement('div');
          only.className = 'tr';
          only.textContent = l.text; // 還沒有譯文（或本來就是目標語言）：只顯示原文
          span.append(only);
        }
        row.append(span);
        return row;
      }),
    );
  };

  const onMessage = (m: unknown): boolean => {
    if (typeof m !== 'object' || m === null) return false;
    const o = m as Partial<OverlayCmd> & Partial<Msg>;
    if ((o as { target?: string }).target === 'overlay') {
      const c = o as OverlayCmd;
      if (c.cmd === 'CONFIG') {
        sessionId = c.sessionId;
        targetLang = c.targetLang;
        liveEnabled = c.live;
        cues = null; // 新的擷取開始：丟掉上一次的字幕軌
        live.clear();
        lastKey = '';
      } else if (c.cmd === 'TRACK' && Array.isArray(c.cues)) {
        cues = c.cues;
        lastKey = '';
      } else if (c.cmd === 'CLEAR') {
        cues = null;
        live.clear();
        lastKey = '';
      }
      return false;
    }
    const msg = m as Msg;
    if (msg.t === 'ASR_RESULT' && msg.sessionId === sessionId && msg.result.final) {
      live.upsertOriginal(msg.result.segmentId, msg.result.text, Date.now());
    } else if (msg.t === 'TRANSLATION_UPDATE' && msg.sessionId === sessionId) {
      for (const s of msg.segments) {
        const tr = s.translations[targetLang];
        if (tr && s.lang !== targetLang) live.setTranslation(s.id, s.text, tr, Date.now());
      }
    }
    return false;
  };
  chrome.runtime.onMessage.addListener(onMessage);

  const timer = setInterval(render, 250);
  g.__noteAgentOverlay = {
    destroy() {
      clearInterval(timer);
      chrome.runtime.onMessage.removeListener(onMessage);
      host.remove();
    },
  };
}
