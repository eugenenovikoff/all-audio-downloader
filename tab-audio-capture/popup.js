const $ = (id) => document.getElementById(id);
let state = { recording: false, waiting: false, segments: 0, duration: 0, sampleRate: 48000, error: null };
let mediaList = [];
let activeTabId = null;

function fmtTime(sec) {
  sec = Math.floor(sec);
  const h = String(Math.floor(sec / 3600)).padStart(2, '0');
  const m = String(Math.floor((sec % 3600) / 60)).padStart(2, '0');
  const s = String(sec % 60).padStart(2, '0');
  return `${h}:${m}:${s}`;
}

function esc(s) {
  return String(s).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
  );
}

function fmtSize(n) {
  if (!n) return '';
  const units = ['Б', 'КБ', 'МБ', 'ГБ'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return ` · ${v.toFixed(v < 10 && i > 0 ? 1 : 0)} ${units[i]}`;
}

function render() {
  const rec = state.recording;
  $('status').textContent = rec
    ? state.waiting
      ? '● Запись активна — жду звук…'
      : '● Идёт запись'
    : state.segments
      ? '⏸ Пауза — отрезки будут склеены'
      : 'Готово';
  $('status').classList.toggle('on', !!rec);
  $('timer').textContent = fmtTime(state.duration || 0);
  const parts = [];
  if (state.segments) parts.push(`отрезков: ${state.segments}`);
  if (state.sampleRate) parts.push(`${(state.sampleRate / 1000).toFixed(1)} кГц`);
  $('info').textContent = parts.join(' · ');
  $('start').textContent = rec ? '● Идёт запись…' : state.segments ? '▶ Продолжить запись' : '● Начать запись';
  $('start').disabled = !!rec;
  $('stop').disabled = !rec;
  $('save').disabled = !state.segments;
  $('reset').disabled = !state.segments;
  $('format').disabled = !!rec;
  $('error').textContent = state.error || '';
}

function renderMedia(progress, hlsError) {
  const listEl = $('mediaList');
  $('mediaEmpty').style.display = mediaList.length ? 'none' : 'block';

  let html = '';
  for (let i = 0; i < mediaList.length; i++) {
    const e = mediaList[i];
    const meta = e.kind === 'hls' ? 'HLS-плейлист' : esc(e.contentType || 'аудио');
    html += `
      <div class="media-item">
        <div class="media-text">
          <div class="media-name" title="${esc(e.url)}">${esc(e.name)}</div>
          <div class="media-meta">${meta}${fmtSize(e.size)}</div>
        </div>
        <button class="media-dl" data-i="${i}">${e.kind === 'hls' ? '⬇ склеить' : '⬇ оригинал'}</button>
      </div>`;
  }
  listEl.innerHTML = html;

  if (progress) {
    $('mediaError').textContent = `Склейка HLS: скачано ${progress.done} из ${progress.total} сегментов…`;
  } else if (hlsError) {
    $('mediaError').textContent = hlsError;
  } else {
    $('mediaError').textContent = '';
  }
}

async function refreshMedia() {
  try {
    if (activeTabId == null) {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      activeTabId = tab ? tab.id : null;
    }
    if (activeTabId == null) return;
    const res = await chrome.runtime.sendMessage({ type: 'GET_SNIFFED', tabId: activeTabId });
    if (!res) return;
    mediaList = res.list || [];
    renderMedia(res.hlsProgress, res.hlsError);
  } catch (e) {}
}

async function refresh() {
  try {
    const res = await chrome.runtime.sendMessage({ type: 'GET_STATE' });
    if (res) state = res;
  } catch (e) {}
  render();
}

async function restoreSettings() {
  try {
    const saved = await chrome.storage.local.get(['format', 'gate']);
    if (saved.format === 'f32' || saved.format === 's16') $('format').value = saved.format;
    if (typeof saved.gate === 'boolean') $('gate').checked = saved.gate;
  } catch (e) {}
}

$('format').addEventListener('change', () => {
  chrome.storage.local.set({ format: $('format').value }).catch(() => {});
});

$('gate').addEventListener('change', () => {
  chrome.storage.local.set({ gate: $('gate').checked }).catch(() => {});
});

$('start').addEventListener('click', async () => {
  $('error').textContent = '';
  try {
    const streamId = await chrome.tabCapture.getMediaStreamId();
    await chrome.runtime.sendMessage({
      target: 'offscreen',
      type: 'START',
      streamId,
      format: $('format').value,
      gate: $('gate').checked
    });
  } catch (e) {
    $('error').textContent =
      'Не удалось начать: ' + (e.message || e) + '. Откройте обычную вкладку (не chrome://) и попробуйте снова.';
  }
  setTimeout(refresh, 300);
});

$('stop').addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ target: 'offscreen', type: 'STOP_SEGMENT' });
  setTimeout(refresh, 300);
});

$('save').addEventListener('click', async () => {
  $('error').textContent = '';
  await chrome.runtime.sendMessage({ target: 'offscreen', type: 'SAVE' });
  setTimeout(refresh, 800);
});

$('reset').addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ target: 'offscreen', type: 'RESET' });
  setTimeout(refresh, 300);
});

$('mediaList').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-i]');
  if (!btn) return;
  const entry = mediaList[+btn.dataset.i];
  if (!entry) return;
  if (entry.kind === 'hls') chrome.runtime.sendMessage({ type: 'DL_HLS', url: entry.url });
  else chrome.runtime.sendMessage({ type: 'DL_MEDIA', url: entry.url, filename: entry.name });
});

restoreSettings();
refresh();
refreshMedia();
setInterval(refresh, 500);
setInterval(refreshMedia, 1000);
