const $ = (id) => document.getElementById(id);
let state = { recording: false, waiting: false, segments: 0, duration: 0, sampleRate: 48000, error: null };

function fmtTime(sec) {
  sec = Math.floor(sec);
  const h = String(Math.floor(sec / 3600)).padStart(2, '0');
  const m = String(Math.floor((sec % 3600) / 60)).padStart(2, '0');
  const s = String(sec % 60).padStart(2, '0');
  return `${h}:${m}:${s}`;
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

async function refresh() {
  try {
    const res = await chrome.runtime.sendMessage({ type: 'GET_STATE' });
    if (res) state = res;
  } catch (e) {}
  render();
}

restoreSettings();
refresh();
setInterval(refresh, 500);
