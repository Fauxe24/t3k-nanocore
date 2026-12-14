// Standard IEEE 802.3 reflected CRC-32 (polynomial 0xEDB88320).
// Matches NanoCore firmware CRC helper 0x4007761c / 0x40007450.

const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC32_TABLE[i] = c >>> 0;
}

/**
 * Compute IEEE 802.3 CRC-32 over a Uint8Array.
 * @param {Uint8Array} bytes
 * @param {number} [initial=0]
 * @returns {number} unsigned 32-bit CRC
 */
export function crc32(bytes, initial = 0) {
  let crc = (initial ^ 0xffffffff) >>> 0;
  for (let i = 0; i < bytes.length; i++) {
    crc = (CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
