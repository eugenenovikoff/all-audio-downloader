async function ensureOffscreen() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT']
  });
  if (contexts.length > 0) return;
  await chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: ['USER_MEDIA'],
    justification: 'Захват и запись звука вкладки через chrome.tabCapture'
  });
}

importScripts('sniffer.js');

const FORWARD_TYPES = new Set(['START', 'STOP_SEGMENT', 'SAVE', 'RESET']);

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.target === 'background' && msg.type === 'STATE_UPDATE') {
    const { target, type, ...state } = msg;
    chrome.storage.session.set({ recorderState: state }).catch(() => {});
    sendResponse({ ok: true });
    return;
  }

  if (msg.type === 'SAVE_AS') {
    chrome.downloads.download({ url: msg.url, filename: msg.filename, saveAs: true }, () => {
      const err = chrome.runtime.lastError;
      sendResponse({ ok: !err, error: err ? err.message : null });
    });
    return true;
  }

  if (FORWARD_TYPES.has(msg.type)) {
    sendResponse({ ok: true });
    ensureOffscreen()
      .then(() => chrome.runtime.sendMessage(msg).catch(() => {}))
      .catch((err) => {
        chrome.storage.session.set({
          recorderState: { recording: false, waiting: false, segments: 0, duration: 0, error: err.message }
        }).catch(() => {});
      });
    return;
  }

  if (msg.type === 'GET_STATE') {
    chrome.storage.session
      .get('recorderState')
      .then((data) => {
        sendResponse(
          data.recorderState || {
            recording: false,
            waiting: false,
            segments: 0,
            duration: 0,
            sampleRate: 48000,
            error: null
          }
        );
      })
      .catch(() =>
        sendResponse({ recording: false, waiting: false, segments: 0, duration: 0, sampleRate: 48000, error: null })
      );
    return true;
  }

  sendResponse({ ok: false });
});
