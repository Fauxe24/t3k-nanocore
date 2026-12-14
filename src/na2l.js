// .nam (JSON) -> NanoCore 1.2 NA2L binary encoder & validator.
//
// NanoCore 1.2 NA2L format (7,516 bytes total, little-endian):
//   0..3   : ASCII "NA2L"
//   4..5   : uint16 = 1 (format version)
//   6..7   : uint16 = 32 (header size)
//   8..11  : uint32 = 48000 (sample rate)
//   12..15 : uint32 = 1871 (float32 weight count)
//   16..19 : uint32 = 7484 (payload bytes = 1871 * 4)
//   20..23 : uint32 = CRC32 of the 7,484-byte weight payload
//   24..27 : uint32 = 1
//   28..31 : uint32 = 0
//   32..7515: 1,871 finite IEEE-754 float32 weights in A2-Lite order

import { crc32 } from './crc32.js';

export const NA2L_HEADER_SIZE = 32;
export const NA2L_WEIGHT_COUNT = 1871;
export const NA2L_PAYLOAD_SIZE = NA2L_WEIGHT_COUNT * 4; // 7484
export const NA2L_TOTAL_SIZE = NA2L_HEADER_SIZE + NA2L_PAYLOAD_SIZE; // 7516
export const NA2L_SAMPLE_RATE = 48000;

const EXPECTED_DILATIONS = [
  1, 3, 7, 17, 41, 101, 239,
  1, 3, 7, 17, 41, 101, 239,
  1, 13,
  1, 3, 7, 17, 41, 101, 239,
];

/**
 * Resolve a SlimmableContainer .nam JSON to its A2-Lite submodel (slimFactor = 0.0).
 * Mirrors tone-3000/t3k-diy-pedal resolveSlimmableContainer().
 */
export function resolveSlimmableContainer(model, slimFactor = 0.0) {
  const submodels = model?.config?.submodels;
  if (!Array.isArray(submodels) || submodels.length === 0) {
    throw new Error("SlimmableContainer: 'submodels' must be a non-empty array");
  }
  let activeIndex = submodels.length - 1;
  for (let i = 0; i < submodels.length; i++) {
    if (slimFactor < submodels[i].max_value) {
      activeIndex = i;
      break;
    }
  }
  const selected = { ...submodels[activeIndex].model };
  for (const key of ['version', 'sample_rate']) {
    if (model[key] !== undefined && selected[key] === undefined) {
      selected[key] = model[key];
    }
  }
  selected.metadata = model.metadata !== undefined ? model.metadata : {};
  return selected;
}

/**
 * Recursively collect weights from a NAM model (matching nam-binary-loader).
 */
function collectWeights(model, out = []) {
  if (Array.isArray(model.weights)) {
    for (let i = 0; i < model.weights.length; i++) {
      out.push(model.weights[i]);
    }
  }
  if (model.config?.condition_dsp) {
    collectWeights(model.config.condition_dsp, out);
  }
  return out;
}

/**
 * Validate that a resolved NAM model matches the A2-Lite WaveNet architecture
 * required by NanoCore 1.2, and encode it to a 7,516-byte NA2L Uint8Array.
 *
 * @param {object} namJson Parsed .nam JSON object
 * @returns {{ bytes: Uint8Array, crc: number, sampleRate: number, weightCount: number, metadata: object }}
 */
export function encodeNamToNa2l(namJson) {
  if (!namJson || typeof namJson !== 'object') {
    throw new Error('Invalid .nam file: expected a JSON object.');
  }

  let model = namJson;
  if (model.architecture === 'SlimmableContainer') {
    model = resolveSlimmableContainer(model, 0.0);
  }

  if (model.architecture !== 'WaveNet') {
    throw new Error(
      `Unsupported NAM architecture "${model.architecture ?? 'unknown'}". NanoCore 1.2 only supports A2-Lite (WaveNet, 3 channels, 23 layers).`
    );
  }

  const sampleRate = Math.round(model.sample_rate ?? 48000);
  if (sampleRate !== NA2L_SAMPLE_RATE) {
    throw new Error(
      `Unsupported sample rate ${sampleRate} Hz. NanoCore 1.2 requires 48000 Hz A2-Lite models.`
    );
  }

  const layers = model.config?.layers;
  if (Array.isArray(layers) && layers.length === 1) {
    const l0 = layers[0];
    if (l0.channels !== undefined && l0.channels !== 3) {
      throw new Error(
        `Model has ${l0.channels} channels (A2-Full or custom). NanoCore 1.2 requires A2-Lite (3 channels).`
      );
    }
    if (Array.isArray(l0.dilations)) {
      if (
        l0.dilations.length !== EXPECTED_DILATIONS.length ||
        l0.dilations.some((d, i) => d !== EXPECTED_DILATIONS[i])
      ) {
        throw new Error(
          `Model dilation sequence does not match A2-Lite (expected 23 A2-Lite layers).`
        );
      }
    }
  }

  const weights = collectWeights(model);
  if (weights.length !== NA2L_WEIGHT_COUNT) {
    throw new Error(
      `Expected ${NA2L_WEIGHT_COUNT} float32 weights for A2-Lite, but got ${weights.length}.`
    );
  }

  const out = new Uint8Array(NA2L_TOTAL_SIZE);
  const view = new DataView(out.buffer);

  // Write float32 weights at offset 32..7515 and verify every weight is finite
  for (let i = 0; i < NA2L_WEIGHT_COUNT; i++) {
    const w = Number(weights[i]);
    if (!Number.isFinite(w)) {
      throw new Error(`Weight at index ${i} is non-finite (NaN or Infinity).`);
    }
    view.setFloat32(NA2L_HEADER_SIZE + i * 4, w, true);
  }

  // CRC32 over the 7,484-byte weight payload
  const payloadSlice = out.subarray(NA2L_HEADER_SIZE, NA2L_TOTAL_SIZE);
  const payloadCrc = crc32(payloadSlice);

  // Header (32 bytes, little-endian)
  out[0] = 0x4e; // 'N'
  out[1] = 0x41; // 'A'
  out[2] = 0x32; // '2'
  out[3] = 0x4c; // 'L'
  view.setUint16(4, 1, true);                 // format version = 1
  view.setUint16(6, NA2L_HEADER_SIZE, true);  // header size = 32
  view.setUint32(8, NA2L_SAMPLE_RATE, true);  // sample rate = 48000
  view.setUint32(12, NA2L_WEIGHT_COUNT, true);// weight count = 1871
  view.setUint32(16, NA2L_PAYLOAD_SIZE, true);// payload bytes = 7484
  view.setUint32(20, payloadCrc, true);       // payload CRC32
  view.setUint32(24, 1, true);                // checked field = 1
  view.setUint32(28, 0, true);                // reserved = 0

  return {
    bytes: out,
    crc: payloadCrc,
    sampleRate,
    weightCount: NA2L_WEIGHT_COUNT,
    metadata: model.metadata ?? {},
  };
}

/**
 * Validate an existing raw NA2L binary file.
 * @param {Uint8Array} bytes
 */
export function validateNa2lBytes(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length !== NA2L_TOTAL_SIZE) {
    throw new Error(`Invalid NA2L size: expected ${NA2L_TOTAL_SIZE} bytes, got ${bytes?.length ?? 0}.`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes[0] !== 0x4e || bytes[1] !== 0x41 || bytes[2] !== 0x32 || bytes[3] !== 0x4c) {
    throw new Error('Invalid NA2L magic (expected "NA2L").');
  }
  const version = view.getUint16(4, true);
  const hdrSize = view.getUint16(6, true);
  const sampleRate = view.getUint32(8, true);
  const weightCount = view.getUint32(12, true);
  const payloadBytes = view.getUint32(16, true);
  const storedCrc = view.getUint32(20, true);
  if (version !== 1 || hdrSize !== 32 || sampleRate !== 48000 || weightCount !== 1871 || payloadBytes !== 7484) {
    throw new Error('NA2L header fields do not match NanoCore 1.2 requirements.');
  }
  const computedCrc = crc32(bytes.subarray(32, NA2L_TOTAL_SIZE));
  if (computedCrc !== storedCrc) {
    throw new Error(`NA2L CRC mismatch (stored 0x${storedCrc.toString(16)}, computed 0x${computedCrc.toString(16)}).`);
  }
  for (let i = 0; i < NA2L_WEIGHT_COUNT; i++) {
    const f = view.getFloat32(32 + i * 4, true);
    if (!Number.isFinite(f)) {
      throw new Error(`NA2L contains non-finite float at index ${i}.`);
    }
  }
  return { bytes, crc: storedCrc, sampleRate, weightCount };
}
