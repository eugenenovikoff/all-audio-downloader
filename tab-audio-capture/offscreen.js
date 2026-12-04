let audioCtx = null;
let workletReady = false;
let current = null;
let segments = [];
let totalFrames = 0;
let lastError = null;

function sendState() {
  const duration = segments.reduce((s, seg) => s + seg.frames / seg.sampleRate, 0);
  const sampleRate = segments.length ? segments[0].sampleRate : audioCtx ? audioCtx.sampleRate : 48000;
  chrome.runtime
    .sendMessage({
      target: 'background',
      type: 'STATE_UPDATE',
      recording: !!current,
      waiting: !!(current && current.waiting),
      segments: segments.length,
      duration,
      sampleRate,
      error: lastError
    })
    .catch(() => {});
  lastError = null;
}

let dbPromise = null;
function db() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open('tabAudioRecorder', 1);
      req.onupgradeneeded = () => {
        req.result.createObjectStore('chunks', { keyPath: 'key' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

async function putChunk(key, left, right) {
  const d = await db();
  await new Promise((resolve, reject) => {
    const tx = d.transaction('chunks', 'readwrite');
    tx.objectStore('chunks').put({ key, left, right });
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
}

async function getChunks(segmentId) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const tx = d.transaction('chunks', 'readonly');
    const range = IDBKeyRange.bound(`${segmentId}:0000000000`, `${segmentId}:\uffff`);
    const req = tx.objectStore('chunks').openCursor(range);
    const out = [];
    req.onsuccess = () => {
      const cursor = req.result;
      if (cursor) {
        out.push(cursor.value);
        cursor.continue();
      } else {
        resolve(out);
      }
    };
    req.onerror = () => reject(req.error);
  });
}

async function clearChunks() {
  const d = await db();
  await new Promise((resolve, reject) => {
    const tx = d.transaction('chunks', 'readwrite');
    tx.objectStore('chunks').clear();
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
}

async function start(streamId, format, gate) {
  if (current) throw new Error('Запись уже идёт — нажмите «Стоп», чтобы завершить текущий отрезок.');

  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      mandatory: {
        chromeMediaSource: 'tab',
        chromeMediaSourceId: streamId
      }
    },
    video: false
  });

  if (!audioCtx || audioCtx.state === 'closed') {
    audioCtx = new AudioContext({ latencyHint: 'playback' });
    workletReady = false;
  }
  if (audioCtx.state === 'suspended') await audioCtx.resume();
  if (!workletReady) {
    await audioCtx.audioWorklet.addModule(chrome.runtime.getURL('recorder-worklet.js'));
    workletReady = true;
  }

  const segmentId = segments.length;
  const node = new AudioWorkletNode(audioCtx, 'capture-processor', {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [2],
    processorOptions: { format, gate: !!gate }
  });
  node.port.onmessage = (e) => {
    if (e.data && e.data.type === 'GATE') {
      const seg = segments[segmentId];
      if (seg) seg.waiting = false;
      if (current && current.segmentId === segmentId) current.waiting = false;
      sendState();
    } else {
      onChunk(segmentId, e.data);
    }
  };

  const source = audioCtx.createMediaStreamSource(stream);
  source.connect(node);
  node.connect(audioCtx.destination);

  segments.push({ id: segmentId, sampleRate: audioCtx.sampleRate, frames: 0, format, waiting: !!gate });
  current = { stream, source, node, segmentId, waiting: !!gate };

  stream.getAudioTracks()[0].addEventListener('ended', () => {
    if (current && current.stream === stream) stopSegment();
  });

  sendState();
}

async function onChunk(segmentId, data) {
  const seg = segments[segmentId];
  if (!seg) return;
  seg.frames += data.frames;
  totalFrames += data.frames;
  if (seg.frames > 0) seg.waiting = false;
  try {
    await putChunk(`${segmentId}:${String(data.index).padStart(10, '0')}`, data.left, data.right);
  } catch (err) {
    lastError = 'Ошибка записи в хранилище: ' + err.message;
  }
  sendState();
}

function stopSegment() {
  if (!current) return;
  const { stream, source, node, segmentId } = current;
  try {
    node.port.postMessage({ type: 'FLUSH' });
  } catch (e) {}
  current = null;
  setTimeout(() => {
    try {
      source.disconnect();
      node.disconnect();
    } catch (e) {}
    stream.getTracks().forEach((t) => t.stop());
    const last = segments[segments.length - 1];
    if (last && last.id === segmentId && last.frames === 0) segments.pop();
    sendState();
  }, 300);
  sendState();
}

async function reset() {
  if (current) {
    const { stream, source, node } = current;
    current = null;
    try {
      source.disconnect();
      node.disconnect();
    } catch (e) {}
    stream.getTracks().forEach((t) => t.stop());
  }
  segments = [];
  totalFrames = 0;
  await clearChunks();
  sendState();
}

function toF32(buffer, format) {
  if (format === 'f32') return new Float32Array(buffer);
  const i16 = new Int16Array(buffer);
  const out = new Float32Array(i16.length);
  for (let i = 0; i < i16.length; i++) out[i] = i16[i] / 0x8000;
  return out;
}

function concatF32(chunks) {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Float32Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

async function resample(left, right, from, to) {
  const frames = Math.max(1, Math.round((left.length * to) / from));
  const ctx = new OfflineAudioContext(2, frames, to);
  const buf = ctx.createBuffer(2, left.length, from);
  buf.copyToChannel(left, 0);
  buf.copyToChannel(right, 1);
  const src = ctx.createBufferSource();
  src.buffer = buf;
  src.connect(ctx.destination);
  src.start();
  const rendered = await ctx.startRendering();
  return {
    left: rendered.getChannelData(0).slice(),
    right: rendered.getChannelData(1).slice()
  };
}

function encodeWav(parts, sampleRate, format) {
  const channels = 2;
  const bytesPerSample = format === 'f32' ? 4 : 2;
  const totalFramesOut = parts.reduce((s, p) => s + p.left.length, 0);
  const dataLen = totalFramesOut * channels * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataLen);
  const view = new DataView(buffer);

  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataLen, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, format === 'f32' ? 3 : 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * bytesPerSample, true);
  view.setUint16(32, channels * bytesPerSample, true);
  view.setUint16(34, bytesPerSample * 8, true);
  writeStr(36, 'data');
  view.setUint32(40, dataLen, true);

  let offset = 44;
  for (const p of parts) {
    const n = p.left.length;
    if (format === 'f32') {
      for (let i = 0; i < n; i++) {
        view.setFloat32(offset, p.left[i], true);
        view.setFloat32(offset + 4, p.right[i], true);
        offset += 8;
      }
    } else {
      for (let i = 0; i < n; i++) {
        let l = p.left[i];
        let r = p.right[i];
        l = l > 1 ? 1 : l < -1 ? -1 : l;
        r = r > 1 ? 1 : r < -1 ? -1 : r;
        view.setInt16(offset, l < 0 ? l * 0x8000 : l * 0x7fff, true);
        view.setInt16(offset + 2, r < 0 ? r * 0x8000 : r * 0x7fff, true);
        offset += 4;
      }
    }
  }
  return buffer;
}

async function save() {
  if (!segments.length) throw new Error('Нет записанных данных.');

  const targetRate = segments[0].sampleRate;
  const parts = [];
  for (const seg of segments) {
    const chunks = (await getChunks(seg.id)).sort((a, b) => (a.key < b.key ? -1 : 1));
    const left = concatF32(chunks.map((c) => toF32(c.left, seg.format)));
    const right = concatF32(chunks.map((c) => toF32(c.right, seg.format)));
    if (left.length !== right.length) {
      const n = Math.min(left.length, right.length);
      parts.push({ left: left.subarray(0, n), right: right.subarray(0, n) });
    } else if (seg.sampleRate !== targetRate) {
      parts.push(await resample(left, right, seg.sampleRate, targetRate));
    } else {
      parts.push({ left, right });
    }
  }

  const format = segments.some((s) => s.format === 'f32') ? 'f32' : 's16';
  const wav = encodeWav(parts, targetRate, format);

  const blob = new Blob([wav], { type: 'audio/wav' });
  const url = URL.createObjectURL(blob);
  const filename = `tab-audio-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.wav`;

  const savedViaApi = await new Promise((resolve) => {
    let settled = false;
    const timeout = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(false);
      }
    }, 20000);
    chrome.runtime.sendMessage({ target: 'background', type: 'SAVE_AS', url, filename }, (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve(!!(res && res.ok));
    });
  });

  if (!savedViaApi) {
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }
  setTimeout(() => URL.revokeObjectURL(url), 60000);

  segments = [];
  totalFrames = 0;
  await clearChunks();
  sendState();
}

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || msg.target !== 'offscreen') return;
  (async () => {
    try {
      if (msg.type === 'START') await start(msg.streamId, msg.format === 'f32' ? 'f32' : 's16', !!msg.gate);
      else if (msg.type === 'STOP_SEGMENT') stopSegment();
      else if (msg.type === 'SAVE') await save();
      else if (msg.type === 'RESET') await reset();
      else if (msg.type === 'GET_STATE') sendState();
    } catch (err) {
      lastError = err.message || String(err);
      sendState();
    }
  })();
});

sendState();
