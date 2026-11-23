// 由 background 在開始擷取後用 chrome.scripting 注入到分頁（含 iframe）的腳本；不需要 <all_urls> 權限，
// 靠使用者點圖示取得的 activeTab 即可。沒有 <video> 的 frame 不會送任何訊息。
import type { Msg } from '../shared/messages';
import { pickMainVideo, VideoClockReporter } from './video-clock-core';

interface Globals {
  __noteAgentSessionId?: string;
  __noteAgentClock?: VideoClockReporter;
}

const g = globalThis as unknown as Globals;
g.__noteAgentClock?.stop(); // 重複注入時先停掉舊的

const sessionId = g.__noteAgentSessionId;
if (sessionId) {
  const reporter = new VideoClockReporter({
    findVideo: () => pickMainVideo(document.getElementsByTagName('video')),
    now: () => Date.now(),
    send: (samples) => {
      const msg: Msg = { t: 'VIDEO_CLOCK', sessionId, samples, url: location.href, title: document.title };
      chrome.runtime.sendMessage(msg).catch(() => undefined);
    },
  });
  g.__noteAgentClock = reporter;
  chrome.runtime.onMessage.addListener((m: unknown) => {
    const cmd = m as { target?: string; cmd?: string } | null;
    if (cmd?.target === 'video-clock' && cmd.cmd === 'STOP') reporter.stop();
    return false;
  });
  reporter.start();
}
