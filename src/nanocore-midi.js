// Livtra NanoCore WebMIDI SysEx (NC70 / NC71) protocol client.
//
// Protocol verified from re-nanocore firmware disassembly:
//   Request : F0 7D 4E 43 70 PACK7(inner) F7
//     inner = [0x02, seq_lo, seq_hi, op_lo, op_hi, len_lo, len_hi, ...payload]
//   Response: F0 7D 4E 43 71 PACK7(inner) F7
//     inner = [0x02, seq_lo, seq_hi, op_lo, op_hi, status_u8, len_lo, len_hi, ...payload]
//
// Streaming Upload Opcodes (base = 0x30 for AMP, 0x50 for IR):
//   base+1 (0x31/0x51) BEGIN : LE32((slot << 24) | (size & 0xFFFFFF))
//   base+2 (0x32/0x52) DATA  : LE32((slot << 24) | (offset & 0xFFFFFF)) + chunk bytes
//   base+3 (0x33/0x53) COMMIT: LE32((slot << 24) | (size & 0xFFFFFF)) + LE32(crc32)
//   base+4 (0x34/0x54) ABORT : empty
//   0x35 / 0x55 RENAME       : [slot_u8, ...utf8_name (up to 15 bytes)]
//   0x36 / 0x56 SLOT_INFO    : [slot_u8] -> 30-byte record

import { crc32 } from './crc32.js';

export const AMP_SLOT_COUNT = 30;
export const IR_SLOT_COUNT = 30;
const CHUNK_SIZE = 200; // Safe inside 768-byte SysEx inner buffer
const DEFAULT_TIMEOUT_MS = 4000;

/**
 * 7-bit SysEx PACK matching NanoCore FUN_ram_40013aa2.
 * Groups of up to 7 bytes -> [msbBitmap, b0&0x7f, b1&0x7f, ...].
 * Bit j of msbBitmap is the MSB (bit 7) of byte j in the group.
 */
export function pack7(src) {
  const out = [];
  for (let i = 0; i < src.length; i += 7) {
    let bitmap = 0;
    const end = Math.min(i + 7, src.length);
    const groupStart = out.length;
    out.push(0); // placeholder for bitmap
    for (let j = 0; i + j < end; j++) {
      const b = src[i + j];
      if (b & 0x80) bitmap |= (1 << j);
      out.push(b & 0x7f);
    }
    out[groupStart] = bitmap;
  }
  return new Uint8Array(out);
}

/**
 * 7-bit SysEx UNPACK matching NanoCore FUN_ram_40013b0e.
 */
export function unpack7(src) {
  const out = [];
  let i = 0;
  while (i < src.length) {
    const bitmap = src[i++];
    for (let j = 0; j < 7 && i < src.length; j++) {
      const hi = ((bitmap >> j) & 1) << 7;
      out.push(hi | (src[i++] & 0x7f));
    }
  }
  return new Uint8Array(out);
}

function u32le(val) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, val >>> 0, true);
  return b;
}

function slotSizeWord(slot, sizeOrOffset) {
  return (((slot & 0xff) << 24) | (sizeOrOffset & 0x00ffffff)) >>> 0;
}

function sanitizeSlotName(name) {
  const clean = (name || '')
    .replace(/[^\x20-\x7e]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 15);
  return clean || 'Custom';
}

function parseSlotInfo(payload) {
  if (!payload || payload.length < 30) {
    throw new Error(`Unexpected slot info length: ${payload?.length ?? 0}`);
  }
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const slot = payload[0];
  const valid = payload[1] !== 0;
  const active = payload[2] !== 0;
  const size = view.getUint32(3, true);
  const checksum = view.getUint32(7, true);
  // Bytes 14..29 are 16-byte null-padded name
  let nameEnd = 14;
  while (nameEnd < 30 && payload[nameEnd] !== 0) nameEnd++;
  const name = new TextDecoder().decode(payload.subarray(14, nameEnd)).trim();
  return {
    slot,
    valid,
    active,
    size,
    crc32: checksum,
    name: name || (valid ? `Slot ${String(slot + 1).padStart(2, '0')}` : 'Empty'),
  };
}

const STATUS_NAMES = {
  0: 'OK',
  1: 'Invalid parameter / length',
  2: 'Invalid state / no active transfer',
  3: 'Out of range / invalid slot',
  4: 'Flash or storage I/O error',
  5: 'Validation or CRC mismatch',
};

export class NanoCoreMidi {
  constructor(onLog = () => {}) {
    this.midiAccess = null;
    this.input = null;
    this.output = null;
    this.seq = 1;
    this.pending = new Map(); // seq -> { resolve, reject, timer, opcode }
    this.onLog = onLog;
    this.onDisconnect = () => {};
    this._boundOnMessage = (e) => this._handleMidiMessage(e);
  }

  get isConnected() {
    return Boolean(this.input && this.output && this.output.state === 'connected');
  }

  get deviceName() {
    return this.output?.name || this.input?.name || '';
  }

  async connect() {
    if (!navigator.requestMIDIAccess) {
      throw new Error('WebMIDI is not supported in this browser. Please use desktop Chrome or Edge.');
    }
    this.midiAccess = await navigator.requestMIDIAccess({ sysex: true });
    this.midiAccess.onstatechange = () => {
      if (this.output && this.output.state !== 'connected') {
        this.onLog('NanoCore disconnected.');
        this.disconnect();
        this.onDisconnect();
      }
    };

    const inputs = [...this.midiAccess.inputs.values()];
    const outputs = [...this.midiAccess.outputs.values()];

    const matchPort = (p) => /nanocore|livtra/i.test(p.name || '');
    const inp = inputs.find(matchPort);
    const out = outputs.find(matchPort);

    if (!inp || !out) {
      const seen = outputs.map((p) => p.name).join(', ') || 'none';
      throw new Error(
        `NanoCore MIDI port not found (detected outputs: ${seen}). Connect via USB-C and close ToneCommand.`
      );
    }

    this.disconnect();
    this.input = inp;
    this.output = out;
    await this.input.open();
    await this.output.open();
    this.input.addEventListener('midimessage', this._boundOnMessage);
    this.onLog(`Connected to ${this.output.name}`);
    return this.output.name;
  }

  disconnect() {
    if (this.input) {
      this.input.removeEventListener('midimessage', this._boundOnMessage);
    }
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error('Disconnected'));
    }
    this.pending.clear();
    this.input = null;
    this.output = null;
  }

  _handleMidiMessage(event) {
    const data = event.data;
    if (!data || data.length < 7) return;
    // Expect F0 7D 4E 43 71 ... F7
    if (
      data[0] !== 0xf0 ||
      data[1] !== 0x7d ||
      data[2] !== 0x4e ||
      data[3] !== 0x43 ||
      data[4] !== 0x71 ||
      data[data.length - 1] !== 0xf7
    ) {
      return;
    }

    const packed = data.subarray(5, data.length - 1);
    const inner = unpack7(packed);
    if (inner.length < 8) return;

    const view = new DataView(inner.buffer, inner.byteOffset, inner.byteLength);
    const version = inner[0];
    if (version !== 2) return;

    const seq = view.getUint16(1, true);
    const opcode = view.getUint16(3, true);
    const status = inner[5];
    const len = view.getUint16(6, true);
    const payload = inner.subarray(8, Math.min(8 + len, inner.length));

    const req = this.pending.get(seq);
    if (req) {
      clearTimeout(req.timer);
      this.pending.delete(seq);
      req.resolve({ seq, opcode, status, payload });
    }
  }

  /**
   * Send an NC70 request and await its matching NC71 response.
   */
  sendCommand(opcode, payload = new Uint8Array(0), timeoutMs = DEFAULT_TIMEOUT_MS) {
    if (!this.isConnected) {
      return Promise.reject(new Error('NanoCore is not connected.'));
    }
    const seq = this.seq;
    this.seq = (this.seq + 1) & 0xffff;
    if (this.seq === 0) this.seq = 1;

    const inner = new Uint8Array(7 + payload.length);
    const view = new DataView(inner.buffer);
    inner[0] = 2; // protocol version 2
    view.setUint16(1, seq, true);
    view.setUint16(3, opcode, true);
    view.setUint16(5, payload.length, true);
    inner.set(payload, 7);

    const packed = pack7(inner);
    const frame = new Uint8Array(6 + packed.length);
    frame[0] = 0xf0;
    frame[1] = 0x7d;
    frame[2] = 0x4e; // 'N'
    frame[3] = 0x43; // 'C'
    frame[4] = 0x70; // request discriminator
    frame.set(packed, 5);
    frame[frame.length - 1] = 0xf7;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(seq);
        reject(new Error(`Timeout waiting for reply to opcode 0x${opcode.toString(16)}`));
      }, timeoutMs);
      this.pending.set(seq, { resolve, reject, timer, opcode });
      this.output.send(frame);
    });
  }

  async checkReady() {
    const res = await this.sendCommand(0x46, new Uint8Array([0xff]));
    // Status 3 = ready, status 6 = busy/not ready
    return res.status === 3 || res.status === 0;
  }

  async getAmpSlotInfo(slot) {
    const res = await this.sendCommand(0x36, new Uint8Array([slot & 0xff]));
    if (res.status !== 0) {
      throw new Error(`AMP slot ${slot + 1} query failed (status ${res.status})`);
    }
    return parseSlotInfo(res.payload);
  }

  async getIrSlotInfo(slot) {
    const res = await this.sendCommand(0x56, new Uint8Array([slot & 0xff]));
    if (res.status !== 0) {
      throw new Error(`IR slot ${slot + 1} query failed (status ${res.status})`);
    }
    return parseSlotInfo(res.payload);
  }

  async listAllAmpSlots(onProgress) {
    const slots = [];
    for (let i = 0; i < AMP_SLOT_COUNT; i++) {
      slots.push(await this.getAmpSlotInfo(i));
      if (onProgress) onProgress(i + 1, AMP_SLOT_COUNT);
    }
    return slots;
  }

  async listAllIrSlots(onProgress) {
    const slots = [];
    for (let i = 0; i < IR_SLOT_COUNT; i++) {
      slots.push(await this.getIrSlotInfo(i));
      if (onProgress) onProgress(i + 1, IR_SLOT_COUNT);
    }
    return slots;
  }

  async renameAmpSlot(slot, name) {
    const clean = sanitizeSlotName(name);
    const nameBytes = new TextEncoder().encode(clean);
    const payload = new Uint8Array(1 + nameBytes.length);
    payload[0] = slot & 0xff;
    payload.set(nameBytes, 1);
    const res = await this.sendCommand(0x35, payload);
    if (res.status !== 0) {
      throw new Error(`Rename AMP slot ${slot + 1} failed: ${STATUS_NAMES[res.status] || `status ${res.status}`}`);
    }
    this.onLog(`Renamed AMP ${slot + 1} -> "${clean}"`);
    return clean;
  }

  async renameIrSlot(slot, name) {
    const clean = sanitizeSlotName(name);
    const nameBytes = new TextEncoder().encode(clean);
    const payload = new Uint8Array(1 + nameBytes.length);
    payload[0] = slot & 0xff;
    payload.set(nameBytes, 1);
    const res = await this.sendCommand(0x55, payload);
    if (res.status !== 0) {
      throw new Error(`Rename IR slot ${slot + 1} failed: ${STATUS_NAMES[res.status] || `status ${res.status}`}`);
    }
    this.onLog(`Renamed IR ${slot + 1} -> "${clean}"`);
    return clean;
  }

  /**
   * Internal streaming upload used for both AMP (base 0x30) and IR (base 0x50).
   */
  async _uploadStream(baseOp, slot, bytes, name, label, onProgress) {
    const totalSize = bytes.length;
    const totalCrc = crc32(bytes);
    const opBegin = baseOp + 1;
    const opData = baseOp + 2;
    const opCommit = baseOp + 3;
    const opAbort = baseOp + 4;

    this.onLog(
      `Uploading ${label} to slot ${slot + 1} (${totalSize} B, CRC 0x${totalCrc.toString(16).padStart(8, '0')})...`
    );

    // 1. BEGIN
    const beginRes = await this.sendCommand(opBegin, u32le(slotSizeWord(slot, totalSize)), 6000);
    if (beginRes.status !== 0) {
      throw new Error(
        `${label} upload BEGIN failed: ${STATUS_NAMES[beginRes.status] || `status ${beginRes.status}`}`
      );
    }

    try {
      // 2. DATA chunks
      let offset = 0;
      while (offset < totalSize) {
        const len = Math.min(CHUNK_SIZE, totalSize - offset);
        const packet = new Uint8Array(4 + len);
        new DataView(packet.buffer).setUint32(0, slotSizeWord(slot, offset), true);
        packet.set(bytes.subarray(offset, offset + len), 4);

        const dataRes = await this.sendCommand(opData, packet, 6000);
        if (dataRes.status !== 0) {
          throw new Error(
            `${label} chunk at offset ${offset} failed: ${STATUS_NAMES[dataRes.status] || `status ${dataRes.status}`}`
          );
        }
        offset += len;
        if (onProgress) onProgress(offset, totalSize);
      }

      // 3. COMMIT (flash erase + write + verify can take a moment)
      const commitPayload = new Uint8Array(8);
      const cv = new DataView(commitPayload.buffer);
      cv.setUint32(0, slotSizeWord(slot, totalSize), true);
      cv.setUint32(4, totalCrc, true);

      const commitRes = await this.sendCommand(opCommit, commitPayload, 12000);
      if (commitRes.status !== 0) {
        throw new Error(
          `${label} COMMIT failed: ${STATUS_NAMES[commitRes.status] || `status ${commitRes.status}`}`
        );
      }
    } catch (err) {
      // Best-effort ABORT so the pedal leaves upload state cleanly
      try {
        await this.sendCommand(opAbort, new Uint8Array(0), 2000);
      } catch {
        // ignore abort error
      }
      throw err;
    }

    // 4. RENAME slot
    if (name) {
      if (baseOp === 0x30) {
        await this.renameAmpSlot(slot, name);
      } else {
        await this.renameIrSlot(slot, name);
      }
    }

    this.onLog(`Upload complete: ${label} slot ${slot + 1} ("${sanitizeSlotName(name)}")`);
  }

  uploadAmp(slot, na2lBytes, name, onProgress) {
    if (slot < 0 || slot >= AMP_SLOT_COUNT) {
      return Promise.reject(new Error(`AMP slot must be 1..${AMP_SLOT_COUNT}`));
    }
    return this._uploadStream(0x30, slot, na2lBytes, name, 'AMP', onProgress);
  }

  uploadIr(slot, irBytes, name, onProgress) {
    if (slot < 0 || slot >= IR_SLOT_COUNT) {
      return Promise.reject(new Error(`IR slot must be 1..${IR_SLOT_COUNT}`));
    }
    return this._uploadStream(0x50, slot, irBytes, name, 'IR', onProgress);
  }
}
