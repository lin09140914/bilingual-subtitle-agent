// offscreen document 入口：接 background 的 START/STOP，串起 TabAudioSource → STTProvider。
import { TabAudioSource } from '../audio/tab-audio-source';
import type { Msg } from '../shared/messages';
import { createSttProvider } from '../stt/factory';
import { isOffscreenCmd, type OffscreenCmd, type OffscreenReply } from './internal-messages';
import { CaptureSession } from './session';

const workletUrl = new URL('../audio/worklet/pcm-capture.worklet.js', import.meta.url);

function send(msg: Msg): void {
  // background 可能暫時沒在聽（service worker 休眠），忽略投遞失敗
  chrome.runtime.sendMessage(msg).catch(() => undefined);
}

let current: { sessionId: string; session: CaptureSession } | null = null;

async function startSession(cmd: Extract<OffscreenCmd, { cmd: 'START' }>) {
  if (current) await current.session.stop();
  let streamIdUsed = false;
  const session = new CaptureSession(
    {
      createSource: (streamId) =>
        new TabAudioSource({
          getStreamId: async () => {
            // stream ID 用一次即失效：同一個 session 不允許重用
            if (streamIdUsed) throw new Error('stream ID 已使用過');
            streamIdUsed = true;
            return streamId;
          },
          workletUrl,
        }),
      createProvider: async (name) => createSttProvider({ provider: name, ...cmd.sttSettings, mode: cmd.mode }),
      send,
    },
    { sessionId: cmd.sessionId, tabId: cmd.tabId, streamId: cmd.streamId, sourceLang: cmd.sourceLang, stt: cmd.stt },
  );
  current = { sessionId: cmd.sessionId, session };
  try {
    await session.start();
  } catch (e) {
    current = null;
    throw e;
  }
}

async function stopSession(sessionId: string) {
  if (current?.sessionId !== sessionId) return;
  const { session } = current;
  current = null;
  await session.stop();
}

chrome.runtime.onMessage.addListener((message: unknown, _sender, sendResponse: (r: OffscreenReply) => void) => {
  if (!isOffscreenCmd(message)) return false;
  const work = message.cmd === 'START' ? startSession(message) : stopSession(message.sessionId);
  work.then(
    () => sendResponse({ ok: true }),
    (e: unknown) => sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) }),
  );
  return true; // 非同步回應
});
