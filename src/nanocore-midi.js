// Livtra NanoCore WebMIDI & Web Bluetooth (BLE-MIDI) SysEx (NC70 / NC71) client.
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

const CHUNK_SIZE_USB = 200;
const CHUNK_SIZE_BLE = 96;
const DEFAULT_TIMEOUT_USB_MS = 4000;
const DEFAULT_TIMEOUT_BLE_MS = 8000;

// Standard BLE-MIDI 1.0 GATT UUIDs
const BLE_MIDI_SERVICE = '03b80e5a-ede8-4b33-a751-6ce34ec4c700';
const BLE_MIDI_CHAR = '7772e5db-3868-4112-a1a9-f2669d106bf3';
const BLE_PACKET_MAX = 20; // Safe universal ATT payload size

/**
 * 7-bit SysEx PACK matching NanoCore FUN_ram_40013aa2.
 */
export function pack7(src) {
  const out = [];
  for (let i = 0; i < src.length; i += 7) {
    let bitmap = 0;
    const end = Math.min(i + 7, src.length);
    const groupStart = out.length;
    out.push(0);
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

/**
 * Split a complete SysEx frame [0xF0, ..., 0xF7] into BLE-MIDI 1.0 packets.
 */
function encodeBleMidiSysexPackets(frame) {
  const ts = Math.floor(performance.now()) & 0x1fff;
  const hdr = 0x80 | ((ts >> 7) & 0x3f);
  const tlo = 0x80 | (ts & 0x7f);

  // Body bytes between F0 and F7
  const body = frame.subarray(1, frame.length - 1);
  const packets = [];

  // Single-packet fast path: [hdr, tlo, 0xF0, ...body, tlo, 0xF7]
  if (body.length + 5 <= BLE_PACKET_MAX) {
    const pkt = new Uint8Array(body.length + 5);
    pkt[0] = hdr;
    pkt[1] = tlo;
    pkt[2] = 0xf0;
    pkt.set(body, 3);
    pkt[3 + body.length] = tlo;
    pkt[4 + body.length] = 0xf7;
    packets.push(pkt);
    return packets;
  }

  // First packet: [hdr, tlo, 0xF0, ...up to 17 body bytes]
  let pos = 0;
  const firstLen = Math.min(body.length, BLE_PACKET_MAX - 3);
  const first = new Uint8Array(3 + firstLen);
  first[0] = hdr;
  first[1] = tlo;
  first[2] = 0xf0;
  first.set(body.subarray(0, firstLen), 3);
  packets.push(first);
  pos += firstLen;

  // Middle & final packets
  while (pos < body.length) {
    const remaining = body.length - pos;
    // Final packet needs room for [hdr, ...remaining, tlo, 0xF7] -> remaining + 3 <= BLE_PACKET_MAX
    if (remaining + 3 <= BLE_PACKET_MAX) {
      const last = new Uint8Array(remaining + 3);
      last[0] = hdr;
      last.set(body.subarray(pos), 1);
      last[1 + remaining] = tlo;
      last[2 + remaining] = 0xf7;
      packets.push(last);
      pos = body.length;
    } else {
      const chunkLen = Math.min(remaining, BLE_PACKET_MAX - 1);
      const mid = new Uint8Array(1 + chunkLen);
      mid[0] = hdr;
      mid.set(body.subarray(pos, pos + chunkLen), 1);
      packets.push(mid);
      pos += chunkLen;
    }
  }

  // Edge case: body finished cleanly on a packet boundary, still need [hdr, tlo, 0xF7]
  const lastPkt = packets[packets.length - 1];
  if (lastPkt[lastPkt.length - 1] !== 0xf7) {
    packets.push(new Uint8Array([hdr, tlo, 0xf7]));
  }

  return packets;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
    this.transport = null; // 'usb' | 'ble' | null

    // WebMIDI state
    this.midiAccess = null;
    this.input = null;
    this.output = null;

    // Web Bluetooth (BLE-MIDI) state
    this.bleDevice = null;
    this.bleServer = null;
    this.bleChar = null;
    this.bleSysexBuf = [];
    this.bleInSysex = false;
    this.bleWriteQueue = Promise.resolve();

    this.seq = 1;
    this.pending = new Map(); // seq -> { resolve, reject, timer, opcode }
    this.onLog = onLog;
    this.onDisconnect = () => {};

    this._boundOnUsbMessage = (e) => this._handleSysexFrame(e.data);
    this._boundOnBleNotify = (e) => this._handleBleNotification(e.target.value);
    this._boundOnBleDisconnect = () => {
      this.onLog('NanoCore Bluetooth disconnected.');
      this.disconnect();
      this.onDisconnect();
    };
  }

  get isConnected() {
    if (this.transport === 'usb') {
      return Boolean(this.input && this.output && this.output.state === 'connected');
    }
    if (this.transport === 'ble') {
      return Boolean(this.bleDevice?.gatt?.connected && this.bleChar);
    }
    return false;
  }

  get transportLabel() {
    return this.transport === 'ble' ? 'BLE' : (this.transport === 'usb' ? 'USB' : '');
  }

  get deviceName() {
    if (this.transport === 'ble') return this.bleDevice?.name || 'NanoCore BLE';
    return this.output?.name || this.input?.name || '';
  }

  // ─── Connect over USB (WebMIDI) ───────────────────────────────────────────

  async connectUsb() {
    if (!navigator.requestMIDIAccess) {
      throw new Error('WebMIDI is not supported in this browser. Use desktop Chrome/Edge or Android Chrome.');
    }
    this.midiAccess = await navigator.requestMIDIAccess({ sysex: true });
    this.midiAccess.onstatechange = () => {
      if (this.transport === 'usb' && this.output && this.output.state !== 'connected') {
        this.onLog('NanoCore USB disconnected.');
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
        `NanoCore USB MIDI not found (detected: ${seen}). Plug in USB-C and close ToneCommand.`
      );
    }

    this.disconnect();
    this.input = inp;
    this.output = out;
    this.transport = 'usb';
    await this.input.open();
    await this.output.open();
    this.input.addEventListener('midimessage', this._boundOnUsbMessage);
    this.onLog(`Connected via USB MIDI: ${this.output.name}`);
    return this.output.name;
  }

  // Backwards-compatible alias
  connect() {
    return this.connectUsb();
  }

  // ─── Connect over Bluetooth (Web Bluetooth BLE-MIDI) ──────────────────────

  async connectBle() {
    if (!navigator.bluetooth) {
      const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent);
      throw new Error(
        isIOS
          ? 'iOS Safari does not support Web Bluetooth. Open this page in the free "Bluefy" browser app from the App Store to connect via Bluetooth.'
          : 'Web Bluetooth is not supported in this browser. Use Chrome or Edge on desktop or Android.'
      );
    }

    this.onLog('Scanning for NanoCore over Bluetooth (BLE-MIDI)...');
    const device = await navigator.bluetooth.requestDevice({
      filters: [
        { services: [BLE_MIDI_SERVICE] },
        { namePrefix: 'NanoCore' },
        { namePrefix: 'Nanocore' },
        { namePrefix: 'NANOCORE' },
        { namePrefix: 'Livtra' },
      ],
      optionalServices: [BLE_MIDI_SERVICE],
    });

    this.disconnect();
    this.bleDevice = device;
    device.addEventListener('gattserverdisconnected', this._boundOnBleDisconnect);

    this.onLog(`Connecting GATT to ${device.name || 'device'}...`);
    const server = await device.gatt.connect();
    this.bleServer = server;

    let service;
    try {
      service = await server.getPrimaryService(BLE_MIDI_SERVICE);
    } catch {
      const services = await server.getPrimaryServices().catch(() => []);
      const uuids = services.map((s) => s.uuid).join(', ') || 'none exposed';
      this.disconnect();
      throw new Error(
        `Standard BLE-MIDI service not found on ${device.name || 'device'} (services: ${uuids}). Make sure Bluetooth is enabled in NanoCore Settings.`
      );
    }

    const characteristic = await service.getCharacteristic(BLE_MIDI_CHAR);
    this.bleChar = characteristic;
    this.bleSysexBuf = [];
    this.bleInSysex = false;
    this.transport = 'ble';

    characteristic.addEventListener('characteristicvaluechanged', this._boundOnBleNotify);
    await characteristic.startNotifications();
    this.onLog(`Connected via Bluetooth BLE-MIDI: ${device.name || 'NanoCore'}`);
    return device.name || 'NanoCore BLE';
  }

  /**
   * Attempt silent Bluetooth reconnect to a previously granted NanoCore device
   * (supported in Chrome when getDevices() is available). Returns device name or null.
   */
  async tryAutoReconnectBle() {
    if (!navigator.bluetooth || typeof navigator.bluetooth.getDevices !== 'function') {
      return null;
    }
    try {
      const devices = await navigator.bluetooth.getDevices();
      const target = devices.find((d) => /nanocore|livtra/i.test(d.name || '')) || devices[0];
      if (!target) return null;

      this.disconnect();
      this.bleDevice = target;
      target.addEventListener('gattserverdisconnected', this._boundOnBleDisconnect);

      const server = await target.gatt.connect();
      this.bleServer = server;
      const service = await server.getPrimaryService(BLE_MIDI_SERVICE);
      const characteristic = await service.getCharacteristic(BLE_MIDI_CHAR);
      this.bleChar = characteristic;
      this.bleSysexBuf = [];
      this.bleInSysex = false;
      this.transport = 'ble';

      characteristic.addEventListener('characteristicvaluechanged', this._boundOnBleNotify);
      await characteristic.startNotifications();
      this.onLog(`Auto-reconnected via Bluetooth BLE-MIDI: ${target.name || 'NanoCore'}`);
      return target.name || 'NanoCore BLE';
    } catch {
      this.disconnect();
      return null;
    }
  }

  disconnect() {
    if (this.input) {
      this.input.removeEventListener('midimessage', this._boundOnUsbMessage);
    }
    if (this.bleChar) {
      try {
        this.bleChar.removeEventListener('characteristicvaluechanged', this._boundOnBleNotify);
        this.bleChar.stopNotifications().catch(() => {});
      } catch {
        // ignore
      }
    }
    if (this.bleDevice) {
      this.bleDevice.removeEventListener('gattserverdisconnected', this._boundOnBleDisconnect);
      if (this.bleDevice.gatt?.connected) {
        try { this.bleDevice.gatt.disconnect(); } catch { /* ignore */ }
      }
    }
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error('Disconnected'));
    }
    this.pending.clear();
    this.input = null;
    this.output = null;
    this.bleDevice = null;
    this.bleServer = null;
    this.bleChar = null;
    this.bleSysexBuf = [];
    this.bleInSysex = false;
    this.transport = null;
  }

  // ─── Incoming Frame Handling ──────────────────────────────────────────────

  _handleBleNotification(dataView) {
    if (!dataView || dataView.byteLength < 2) return;
    // Byte 0 is always BLE-MIDI header byte; parse from byte 1 onward
    for (let i = 1; i < dataView.byteLength; i++) {
      const b = dataView.getUint8(i);
      if (b === 0xf0) {
        this.bleSysexBuf = [0xf0];
        this.bleInSysex = true;
      } else if (this.bleInSysex) {
        if (b === 0xf7) {
          this.bleSysexBuf.push(0xf7);
          const frame = new Uint8Array(this.bleSysexBuf);
          this.bleSysexBuf = [];
          this.bleInSysex = false;
          this._handleSysexFrame(frame);
        } else if (b < 0x80) {
          this.bleSysexBuf.push(b);
          if (this.bleSysexBuf.length > 4096) {
            this.bleSysexBuf = [];
            this.bleInSysex = false;
          }
        }
        // Bytes >= 0x80 inside SysEx (timestamps before F7 or realtime) are skipped
      }
    }
  }

  _handleSysexFrame(data) {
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
    if (inner[0] !== 2) return;

    const seq = view.getUint16(1, true);
    const opcode = view.getUint16(3, true);
    const status = inner[5];
    const len = view.getUint16(6, true);
    const payload = inner.subarray(8, Math.min(8 + len, inner.length));

    const req = this.pending.get(seq);
    if (!req) return;

    // Over Bluetooth, NanoCore wraps successful (status=0) replies in 64-byte
    // fragments using status 0x10 (more chunks) and 0x11 (final chunk), each
    // prefixed with [uint16_le totalLen, uint16_le offset, ...chunkData].
    if (status === 0x10 || status === 0x11) {
      if (payload.length < 4) {
        clearTimeout(req.timer);
        this.pending.delete(seq);
        req.resolve({ seq, opcode, status: 0, payload: new Uint8Array(0) });
        return;
      }
      const pv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
      const totalLen = pv.getUint16(0, true);
      const offset = pv.getUint16(2, true);
      const chunk = payload.subarray(4);

      if (!req.fragBuf || req.fragBuf.length !== totalLen) {
        req.fragBuf = new Uint8Array(totalLen);
      }
      if (chunk.length > 0 && offset < totalLen) {
        const copyLen = Math.min(chunk.length, totalLen - offset);
        req.fragBuf.set(chunk.subarray(0, copyLen), offset);
      }

      if (status === 0x10) {
        // More fragments coming for this same seq — extend timeout and wait
        clearTimeout(req.timer);
        req.timer = setTimeout(() => {
          this.pending.delete(seq);
          req.reject(new Error(`Timeout waiting for BLE reply fragment (opcode 0x${opcode.toString(16)})`));
        }, req.timeoutMs);
        return;
      }

      // status === 0x11: final fragment -> deliver as normal status 0 reply
      clearTimeout(req.timer);
      this.pending.delete(seq);
      req.resolve({ seq, opcode, status: 0, payload: req.fragBuf });
      return;
    }

    clearTimeout(req.timer);
    this.pending.delete(seq);
    req.resolve({ seq, opcode, status, payload });
  }

  // ─── Outgoing Transport Write ─────────────────────────────────────────────

  async _sendRawSysex(frame) {
    if (this.transport === 'usb') {
      this.output.send(frame);
      return;
    }
    if (this.transport === 'ble') {
      const packets = encodeBleMidiSysexPackets(frame);
      const char = this.bleChar;
      const useWithoutResponse = Boolean(char.properties?.writeWithoutResponse && char.writeValueWithoutResponse);
      // Serialize BLE GATT writes so packets never interleave
      this.bleWriteQueue = this.bleWriteQueue.then(async () => {
        for (const pkt of packets) {
          if (!this.isConnected) throw new Error('Bluetooth disconnected');
          if (useWithoutResponse) {
            await char.writeValueWithoutResponse(pkt);
            await sleep(10); // Gentle pacing for NanoCore UART5 bridge
          } else {
            await char.writeValue(pkt);
          }
        }
      });
      await this.bleWriteQueue;
      return;
    }
    throw new Error('NanoCore is not connected.');
  }

  /**
   * Send an NC70 request and await its matching NC71 response.
   */
  sendCommand(opcode, payload = new Uint8Array(0), timeoutMs) {
    if (!this.isConnected) {
      return Promise.reject(new Error('NanoCore is not connected.'));
    }
    const effectiveTimeout = timeoutMs ?? (this.transport === 'ble' ? DEFAULT_TIMEOUT_BLE_MS : DEFAULT_TIMEOUT_USB_MS);

    const seq = this.seq;
    this.seq = (this.seq + 1) & 0xffff;
    if (this.seq === 0) this.seq = 1;

    const inner = new Uint8Array(7 + payload.length);
    const view = new DataView(inner.buffer);
    inner[0] = 2;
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
      }, effectiveTimeout);
      this.pending.set(seq, { resolve, reject, timer, opcode, timeoutMs: effectiveTimeout, fragBuf: null });
      this._sendRawSysex(frame).catch((err) => {
        clearTimeout(timer);
        this.pending.delete(seq);
        reject(err);
      });
    });
  }

  async checkReady() {
    const res = await this.sendCommand(0x46, new Uint8Array([0xff]));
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

  async _uploadStream(baseOp, slot, bytes, name, label, onProgress) {
    const totalSize = bytes.length;
    const totalCrc = crc32(bytes);
    const chunkSize = this.transport === 'ble' ? CHUNK_SIZE_BLE : CHUNK_SIZE_USB;
    const opBegin = baseOp + 1;
    const opData = baseOp + 2;
    const opCommit = baseOp + 3;
    const opAbort = baseOp + 4;

    this.onLog(
      `Uploading ${label} via ${this.transportLabel} to slot ${slot + 1} (${totalSize} B, CRC 0x${totalCrc.toString(16).padStart(8, '0')})...`
    );

    const beginRes = await this.sendCommand(opBegin, u32le(slotSizeWord(slot, totalSize)), 8000);
    if (beginRes.status !== 0) {
      throw new Error(
        `${label} upload BEGIN failed: ${STATUS_NAMES[beginRes.status] || `status ${beginRes.status}`}`
      );
    }

    try {
      let offset = 0;
      while (offset < totalSize) {
        const len = Math.min(chunkSize, totalSize - offset);
        const packet = new Uint8Array(4 + len);
        new DataView(packet.buffer).setUint32(0, slotSizeWord(slot, offset), true);
        packet.set(bytes.subarray(offset, offset + len), 4);

        let dataRes;
        try {
          dataRes = await this.sendCommand(opData, packet, 8000);
        } catch (err) {
          // Over BLE, if a single packet dropped before the NanoCore saw F7,
          // the device's receive offset did not advance, so 1 retry is safe.
          if (this.transport === 'ble' && /Timeout/i.test(err.message)) {
            this.onLog(`BLE chunk timeout at offset ${offset}, retrying once...`);
            dataRes = await this.sendCommand(opData, packet, 8000);
          } else {
            throw err;
          }
        }
        if (dataRes.status !== 0) {
          throw new Error(
            `${label} chunk at offset ${offset} failed: ${STATUS_NAMES[dataRes.status] || `status ${dataRes.status}`}`
          );
        }
        offset += len;
        if (onProgress) onProgress(offset, totalSize);
      }

      const commitPayload = new Uint8Array(8);
      const cv = new DataView(commitPayload.buffer);
      cv.setUint32(0, slotSizeWord(slot, totalSize), true);
      cv.setUint32(4, totalCrc, true);

      const commitRes = await this.sendCommand(opCommit, commitPayload, 15000);
      if (commitRes.status !== 0) {
        throw new Error(
          `${label} COMMIT failed: ${STATUS_NAMES[commitRes.status] || `status ${commitRes.status}`}`
        );
      }
    } catch (err) {
      try {
        await this.sendCommand(opAbort, new Uint8Array(0), 2500);
      } catch {
        // ignore abort error
      }
      throw err;
    }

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
