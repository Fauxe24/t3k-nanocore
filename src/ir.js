// Cabinet IR (.wav) -> NanoCore raw float32[<=1024] converter.
//
// NanoCore 1.2 Cabinet/IR engine (0x40076694):
//   - Raw little-endian IEEE-754 float32 samples, NO header
//   - Maximum 1,024 taps (4,096 bytes = 0x1000) at 48,000 Hz
//   - 128-tap direct FIR head + up to seven 128-tap FFT partitions
//
// Processing pipeline adapted from tone-3000/t3k-diy-pedal (bank.ts):
//   1. Browser OfflineAudioContext decodes & resamples channel 0 to 48 kHz
//   2. Optional minimum-phase conversion via real cepstrum
//   3. Truncate to 1,024 taps with 128-sample Hann tail taper
//   4. Peak normalize to unity (or optional in-band normalization)

export const NANOCORE_IR_SAMPLE_RATE = 48000;
export const NANOCORE_MAX_IR_TAPS = 1024;
export const NANOCORE_MAX_IR_BYTES = NANOCORE_MAX_IR_TAPS * 4; // 4096

// In-place radix-2 complex FFT
function fft(re, im, invert) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i]; re[i] = re[j]; re[j] = tr;
      const ti = im[i]; im[i] = im[j]; im[j] = ti;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = ((2 * Math.PI) / len) * (invert ? 1 : -1);
    const wRe = Math.cos(ang);
    const wIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let curRe = 1;
      let curIm = 0;
      const half = len >> 1;
      for (let j = 0; j < half; j++) {
        const uRe = re[i + j];
        const uIm = im[i + j];
        const vRe = re[i + j + half] * curRe - im[i + j + half] * curIm;
        const vIm = re[i + j + half] * curIm + im[i + j + half] * curRe;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + half] = uRe - vRe;
        im[i + j + half] = uIm - vIm;
        const nextRe = curRe * wRe - curIm * wIm;
        curIm = curRe * wIm + curIm * wRe;
        curRe = nextRe;
      }
    }
  }
  if (invert) {
    for (let i = 0; i < n; i++) {
      re[i] /= n;
      im[i] /= n;
    }
  }
}

// Minimum-phase conversion via real cepstrum (removes leading silence/delay,
// maximizing spectral energy inside the 1,024-tap / 21.3 ms NanoCore window).
function minimumPhase(samples, eps = 1e-8) {
  const n = Math.min(samples.length, 8192);
  if (n < 4) return samples;
  let fftSize = 1;
  while (fftSize < n) fftSize <<= 1;
  fftSize <<= 2;

  const re = new Float64Array(fftSize);
  const im = new Float64Array(fftSize);
  for (let i = 0; i < n; i++) re[i] = samples[i];
  fft(re, im, false);

  let peak = 0;
  const mag = new Float64Array(fftSize);
  for (let i = 0; i < fftSize; i++) {
    mag[i] = Math.hypot(re[i], im[i]);
    if (mag[i] > peak) peak = mag[i];
  }
  if (peak < 1e-30) return samples;

  const cRe = new Float64Array(fftSize);
  const cIm = new Float64Array(fftSize);
  for (let i = 0; i < fftSize; i++) {
    cRe[i] = Math.log(Math.max(mag[i], eps * peak));
  }
  fft(cRe, cIm, true);

  const fRe = new Float64Array(fftSize);
  const fIm = new Float64Array(fftSize);
  fRe[0] = cRe[0];
  for (let i = 1; i < fftSize / 2; i++) fRe[i] = 2 * cRe[i];
  fRe[fftSize / 2] = cRe[fftSize / 2];

  fft(fRe, fIm, false);
  for (let i = 0; i < fftSize; i++) {
    const eRe = Math.exp(fRe[i]);
    fRe[i] = eRe * Math.cos(fIm[i]);
    fIm[i] = eRe * Math.sin(fIm[i]);
  }
  fft(fRe, fIm, true);

  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = fRe[i];
  return out;
}

function trimAndTaper(samples, maxTaps = NANOCORE_MAX_IR_TAPS, fadeLen = 128) {
  if (samples.length <= maxTaps) return samples.slice();
  const out = samples.slice(0, maxTaps);
  const fade = Math.min(fadeLen, maxTaps);
  const start = maxTaps - fade;
  for (let i = 0; i < fade; i++) {
    const t = i / Math.max(fade - 1, 1);
    out[start + i] *= 0.5 * (1.0 + Math.cos(Math.PI * t));
  }
  return out;
}

/**
 * Decode a WAV ArrayBuffer at 48 kHz and convert to NanoCore raw float32 bytes.
 *
 * @param {ArrayBuffer} wavBuffer
 * @param {{ minimumPhase?: boolean }} [options]
 * @returns {Promise<{ samples: Float32Array, bytes: Uint8Array, taps: number }>}
 */
export async function convertWavToNanoCoreIr(wavBuffer, options = {}) {
  const useMinPhase = options.minimumPhase !== false;
  const ctx = new OfflineAudioContext(1, 1, NANOCORE_IR_SAMPLE_RATE);
  const decoded = await ctx.decodeAudioData(wavBuffer.slice(0));
  let s = decoded.getChannelData(0);

  if (!s || s.length === 0) {
    throw new Error('Decoded WAV file contains zero audio samples.');
  }

  if (useMinPhase) {
    s = minimumPhase(s);
  }
  s = trimAndTaper(s, NANOCORE_MAX_IR_TAPS, 128);

  // Peak normalize so output level is consistent across third-party IRs
  let peak = 0;
  for (let i = 0; i < s.length; i++) {
    const a = Math.abs(s[i]);
    if (a > peak) peak = a;
  }
  if (peak > 1e-30) {
    for (let i = 0; i < s.length; i++) {
      s[i] /= peak;
    }
  }

  // Explicit little-endian float32 encoding
  const bytes = new Uint8Array(s.length * 4);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < s.length; i++) {
    const v = Number.isFinite(s[i]) ? s[i] : 0;
    view.setFloat32(i * 4, v, true);
  }

  return { samples: s, bytes, taps: s.length };
}
