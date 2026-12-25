// SPDX-License-Identifier: GPL-3.0-only

const enc = new TextEncoder();
const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n;
});

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const b of bytes) crc = CRC_TABLE[(crc ^ b) & 0xff] ^ (crc >>> 8);
  return ~crc >>> 0;
}

/** Little-endian fields given as [size in bytes, value]. */
function record(fields) {
  const view = new DataView(new ArrayBuffer(fields.reduce((sum, [size]) => sum + size, 0)));
  let at = 0;
  for (const [size, value] of fields) {
    if (size === 4) view.setUint32(at, value, true);
    else view.setUint16(at, value, true);
    at += size;
  }
  return new Uint8Array(view.buffer);
}

/** Packs [{ name, text }] uncompressed into one ZIP archive. */
export function zipFiles(files, date = new Date()) {
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
  const day = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  const body = [];
  const directory = [];
  let offset = 0;
  for (const file of files) {
    const name = enc.encode(file.name);
    const data = enc.encode(file.text);
    // Shared by both headers: version 2.0, UTF-8 names, stored, no extra field.
    const common = [
      [2, 20], [2, 0x0800], [2, 0], [2, time], [2, day],
      [4, crc32(data)], [4, data.length], [4, data.length], [2, name.length], [2, 0],
    ];
    const local = record([[4, 0x04034b50], ...common]);
    // Made on Unix with mode 0644: Info-ZIP garbles UTF-8 names in archives marked as made on DOS.
    directory.push(record([
      [4, 0x02014b50], [2, 0x0314], ...common, [2, 0], [2, 0], [2, 0], [4, 0o100644 * 0x10000], [4, offset],
    ]), name);
    body.push(local, name, data);
    offset += local.length + name.length + data.length;
  }
  const size = directory.reduce((sum, part) => sum + part.length, 0);
  const end = record([
    [4, 0x06054b50], [2, 0], [2, 0], [2, files.length], [2, files.length], [4, size], [4, offset], [2, 0],
  ]);
  const zip = new Uint8Array(offset + size + end.length);
  let at = 0;
  for (const part of [...body, ...directory, end]) {
    zip.set(part, at);
    at += part.length;
  }
  return zip;
}
