'use strict';

const zlib = require('node:zlib');

/**
 * Read the entries of a .zip archive held in memory. Supports the "stored" and
 * "deflate" methods, which covers archives made by the Moderne CLI and by macOS / Windows.
 * Returns [{ name, data: Buffer }]. Throws on anything it can't read.
 */
function readZip(buf, { maxEntryBytes = 512 * 1024 * 1024 } = {}) {
  // Find the End Of Central Directory record (it's in the last 64 KB + 22 bytes).
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Not a zip file');

  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const entries = [];

  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('Corrupt zip central directory');
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith('/')) continue;
    if (size > maxEntryBytes) throw new Error(`Zip entry too large: ${name}`);

    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(start, start + compSize);

    let data;
    if (method === 0) data = raw;
    else if (method === 8) data = zlib.inflateRawSync(raw, { maxOutputLength: maxEntryBytes });
    else throw new Error(`Unsupported zip compression method ${method}`);
    entries.push({ name, data });
  }
  return entries;
}

module.exports = { readZip };
