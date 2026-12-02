class CaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.format = (options.processorOptions && options.processorOptions.format) || 's16';
    this.index = 0;
    this.pendingL = [];
    this.pendingR = [];
    this.pendingFrames = 0;
    this.chunkFrames = sampleRate;
    this.port.onmessage = (e) => {
      if (e.data && e.data.type === 'FLUSH') this.flush(true);
    };
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const out = outputs[0];
    if (!input || input.length === 0) return true;

    const inL = input[0];
    const inR = input.length > 1 ? input[1] : inL;
    if (!inL) return true;

    const outL = out[0];
    const outR = out.length > 1 ? out[1] : null;
    outL.set(inL);
    if (outR) outR.set(inR);

    this.pendingL.push(new Float32Array(inL));
    this.pendingR.push(new Float32Array(inR));
    this.pendingFrames += inL.length;

    if (this.pendingFrames >= this.chunkFrames) this.flush(false);
    return true;
  }

  flush(final) {
    if (this.pendingFrames === 0) return;
    const L = concatF32(this.pendingL);
    const R = concatF32(this.pendingR);
    this.pendingL = [];
    this.pendingR = [];
    this.pendingFrames = 0;

    let lbuf;
    let rbuf;
    if (this.format === 's16') {
      lbuf = f32ToI16(L).buffer;
      rbuf = f32ToI16(R).buffer;
    } else {
      lbuf = L.buffer;
      rbuf = R.buffer;
    }
    this.port.postMessage(
      { index: this.index++, frames: L.length, left: lbuf, right: rbuf, final: !!final },
      [lbuf, rbuf]
    );
  }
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

function f32ToI16(f32) {
  const out = new Int16Array(f32.length);
  for (let i = 0; i < f32.length; i++) {
    const s = f32[i] > 1 ? 1 : f32[i] < -1 ? -1 : f32[i];
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}

registerProcessor('capture-processor', CaptureProcessor);
