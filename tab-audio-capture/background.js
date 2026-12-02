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

const FORWARD_TYPES = new Set(['START', 'STOP_SEGMENT', 'SAVE', 'RESET']);

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.target === 'background' && msg.type === 'STATE_UPDATE') {
    const { target, type, ...state } = msg;
    chrome.storage.session.set({ recorderState: state }).catch(() => {});
    sendResponse({ ok: true });
    return;
  }

  if (FORWARD_TYPES.has(msg.type)) {
    sendResponse({ ok: true });
    ensureOffscreen()
      .then(() => chrome.runtime.sendMessage(msg).catch(() => {}))
      .catch((err) => {
        chrome.storage.session.set({
          recorderState: { recording: false, segments: 0, duration: 0, error: err.message }
        }).catch(() => {});
      });
    return;
  }

  if (msg.type === 'GET_STATE') {
    chrome.storage.session
      .get('recorderState')
      .then((data) => {
        sendResponse(
          data.recorderState || { recording: false, segments: 0, duration: 0, sampleRate: 48000, error: null }
        );
      })
      .catch(() => sendResponse({ recording: false, segments: 0, duration: 0, sampleRate: 48000, error: null }));
    return true;
  }

  sendResponse({ ok: false });
});
