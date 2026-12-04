const AUDIO_EXT_RE = /\.(mp3|aac|ogg|oga|opus|wav|flac|m4a|m4b|weba|webm)(\?|#|$)/i;
const HLS_RE = /\.m3u8(\?|#|$)/i;
const MAX_PER_TAB = 100;
const ENTRY_TTL = 60 * 60 * 1000;

let sniffed = new Map();
let sniffLoaded = false;
let hlsBusy = false;

function contentTypeOf(headers) {
  const h = (headers || []).find((x) => x.name.toLowerCase() === 'content-type');
  return h ? h.value : '';
}

function classify(url, contentType) {
  if (HLS_RE.test(url) || /mpegurl/i.test(contentType)) return 'hls';
  if (AUDIO_EXT_RE.test(url) && !/^image\//i.test(contentType)) return 'file';
  if (/^audio\//i.test(contentType)) return 'file';
  if (/^video\/mp2t/i.test(contentType)) return 'file';
  return null;
}

function sanitizeName(name) {
  return name.replace(/[\\/:*?"<>|]/g, '_').slice(0, 80);
}

function nameFromUrl(url, kind, contentType) {
  let name = '';
  try {
    const u = new URL(url);
    name = decodeURIComponent((u.pathname.split('/').pop() || '').trim());
  } catch (e) {}
  name = sanitizeName(name);
  if (!name) name = kind === 'hls' ? 'stream.m3u8' : 'audio';
  if (kind === 'file' && !/\.[a-z0-9]+$/i.test(name)) {
    if (/mp2t/i.test(contentType)) name += '.ts';
    else if (/mpeg$/i.test(contentType)) name += '.mp3';
    else if (/^audio\//i.test(contentType)) name += '.' + (contentType.split('/')[1] || 'bin').split(';')[0];
  }
  return name;
}

async function ensureSniffLoaded() {
  if (sniffLoaded) return;
  sniffLoaded = true;
  try {
    const data = await chrome.storage.session.get('sniffed');
    if (data && data.sniffed) {
      sniffed = new Map(
        Object.entries(data.sniffed).map(([tabId, list]) => [tabId, new Map(list.map((e) => [e.url, e]))])
      );
    }
  } catch (e) {}
}

function persistSniffed() {
  const obj = {};
  for (const [tabId, m] of sniffed) obj[tabId] = [...m.values()];
  chrome.storage.session.set({ sniffed: obj }).catch(() => {});
}

chrome.webRequest.onCompleted.addListener(
  (details) => {
    if (details.tabId < 0) return;
    const ct = contentTypeOf(details.responseHeaders);
    const kind = classify(details.url, ct);
    if (!kind) return;
    ensureSniffLoaded().then(() => {
      let m = sniffed.get(details.tabId);
      if (!m) {
        m = new Map();
        sniffed.set(details.tabId, m);
      }
      const now = Date.now();
      for (const [k, v] of m) if (now - v.ts > ENTRY_TTL) m.delete(k);
      const lenHeader = (details.responseHeaders || []).find((x) => x.name.toLowerCase() === 'content-length');
      m.set(details.url, {
        url: details.url,
        kind,
        name: nameFromUrl(details.url, kind, ct),
        contentType: ct,
        size: lenHeader ? parseInt(lenHeader.value, 10) || 0 : 0,
        ts: now
      });
      while (m.size > MAX_PER_TAB) m.delete(m.keys().next().value);
      persistSniffed();
    });
  },
  { urls: ['<all_urls>'], types: ['media', 'xmlhttprequest', 'other'] },
  ['responseHeaders']
);

chrome.tabs.onRemoved.addListener((tabId) => {
  if (sniffed.delete(tabId)) persistSniffed();
});

async function downloadHls(playlistUrl) {
  hlsBusy = true;
  const setProgress = (done, total) =>
    chrome.storage.session.set({ hlsProgress: done == null ? null : { done, total } }).catch(() => {});
  const fail = (message) => {
    hlsBusy = false;
    setProgress(null);
    chrome.storage.session.set({ hlsError: message }).catch(() => {});
  };

  try {
    const segs = [];
    let initUri = null;
    let target = playlistUrl;
    for (let i = 0; i < 3; i++) {
      const res = await fetch(target);
      if (!res.ok) return fail('Плейлист: HTTP ' + res.status);
      const text = await res.text();
      if (/#EXT-X-STREAM-INF/.test(text)) {
        const lines = text.split('\n').map((l) => l.trim());
        let next = null;
        for (let j = 0; j < lines.length; j++) {
          if (lines[j].startsWith('#EXT-X-STREAM-INF') && lines[j + 1] && !lines[j + 1].startsWith('#')) {
            next = lines[j + 1];
            break;
          }
        }
        if (!next) return fail('Не найдена дорожка в master-плейлисте');
        target = new URL(next, target).href;
        continue;
      }
      const mapMatch = text.match(/#EXT-X-MAP:URI="([^"]+)"/);
      if (mapMatch) initUri = new URL(mapMatch[1], target).href;
      for (const line of text.split('\n')) {
        const t = line.trim();
        if (t && !t.startsWith('#')) segs.push(new URL(t, target).href);
      }
      break;
    }
    if (!segs.length) return fail('В плейлисте нет сегментов');

    const extMatch = segs[0].split('?')[0].match(/\.([a-z0-9]+)$/i);
    const ext = extMatch ? extMatch[1].toLowerCase() : 'ts';
    const outName =
      'hls-' +
      new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19) +
      '.' +
      (ext === 'm4s' || ext === 'mp4' ? 'mp4' : 'ts');

    const chunks = [];
    if (initUri) {
      const r = await fetch(initUri);
      if (!r.ok) return fail('Init-сегмент: HTTP ' + r.status);
      chunks.push(new Uint8Array(await r.arrayBuffer()));
    }
    setProgress(0, segs.length);
    let done = 0;
    for (const seg of segs) {
      const r = await fetch(seg);
      if (!r.ok) return fail('Сегмент ' + (done + 1) + '/' + segs.length + ': HTTP ' + r.status);
      chunks.push(new Uint8Array(await r.arrayBuffer()));
      done++;
      setProgress(done, segs.length);
    }

    const blobUrl = URL.createObjectURL(new Blob(chunks));
    chrome.downloads.download({ url: blobUrl, filename: outName, saveAs: true }, () => {
      const err = chrome.runtime.lastError;
      if (err) chrome.storage.session.set({ hlsError: err.message }).catch(() => {});
      setTimeout(() => URL.revokeObjectURL(blobUrl), 120000);
    });
    hlsBusy = false;
    setProgress(null);
  } catch (e) {
    fail(e.message || String(e));
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'GET_SNIFFED') {
    ensureSniffLoaded().then(async () => {
      const m = sniffed.get(msg.tabId) || new Map();
      const now = Date.now();
      const list = [...m.values()].filter((e) => now - e.ts <= ENTRY_TTL).sort((a, b) => b.ts - a.ts);
      const data = await chrome.storage.session.get(['hlsProgress', 'hlsError']);
      sendResponse({ list, hlsProgress: data.hlsProgress || null, hlsError: data.hlsError || null, hlsBusy });
    });
    return true;
  }

  if (msg.type === 'DL_MEDIA') {
    chrome.downloads.download({ url: msg.url, filename: msg.filename || undefined, saveAs: true }, () => {
      const err = chrome.runtime.lastError;
      sendResponse({ ok: !err, error: err ? err.message : null });
    });
    return true;
  }

  if (msg.type === 'DL_HLS') {
    if (hlsBusy) {
      sendResponse({ ok: false, error: 'Склейка HLS уже идёт' });
      return;
    }
    chrome.storage.session.set({ hlsError: null }).catch(() => {});
    downloadHls(msg.url);
    sendResponse({ ok: true });
    return;
  }
});
