// A small reader for ZIP files (enough for .docx): stored and deflated entries, no ZIP64,
// no encryption. Sizes are limited so a small crafted file cannot expand into gigabytes.

import { inflateRawSync } from "node:zlib";

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

export class ZipError extends Error {
  constructor(message) {
    super(message);
    this.name = "ZipError";
  }
}

/** List the entries of a ZIP file held in a Buffer. */
export function listEntries(buf) {
  const min = Math.max(0, buf.length - 65_557);
  let eocd = -1;
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new ZipError("not a ZIP file");
  const count = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || offset === 0xffffffff) throw new ZipError("ZIP64 files are not supported");
  const entries = [];
  for (let n = 0; n < count; n++) {
    if (offset + 46 > buf.length || buf.readUInt32LE(offset) !== CENTRAL) throw new ZipError("damaged ZIP directory");
    const flags = buf.readUInt16LE(offset + 8);
    const method = buf.readUInt16LE(offset + 10);
    const compressedSize = buf.readUInt32LE(offset + 20);
    const size = buf.readUInt32LE(offset + 24);
    const nameLength = buf.readUInt16LE(offset + 28);
    const extraLength = buf.readUInt16LE(offset + 30);
    const commentLength = buf.readUInt16LE(offset + 32);
    const localOffset = buf.readUInt32LE(offset + 42);
    const name = buf.toString("utf8", offset + 46, offset + 46 + nameLength);
    entries.push({ name, flags, method, compressedSize, size, localOffset });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

/** Read one entry as a Buffer. Refuses encrypted entries and anything larger than maxBytes. */
export function readEntry(buf, entry, maxBytes) {
  if (entry.flags & 1) throw new ZipError("the file is encrypted (password protected)");
  if (entry.size > maxBytes) throw new ZipError(`${entry.name} is larger than ${maxBytes} bytes when unpacked`);
  const at = entry.localOffset;
  if (at + 30 > buf.length || buf.readUInt32LE(at) !== LOCAL) throw new ZipError("damaged ZIP entry");
  const start = at + 30 + buf.readUInt16LE(at + 26) + buf.readUInt16LE(at + 28);
  const end = start + entry.compressedSize;
  if (end > buf.length) throw new ZipError("damaged ZIP entry");
  const data = buf.subarray(start, end);
  if (entry.method === 0) return Buffer.from(data);
  if (entry.method === 8) {
    try {
      return inflateRawSync(data, { maxOutputLength: maxBytes });
    } catch (e) {
      if (e.code === "ERR_BUFFER_TOO_LARGE" || /maxOutputLength|Cannot create a Buffer larger/.test(e.message)) {
        throw new ZipError(`${entry.name} is larger than ${maxBytes} bytes when unpacked`);
      }
      throw new ZipError(`cannot unpack ${entry.name}`);
    }
  }
  throw new ZipError(`unsupported ZIP compression method ${entry.method}`);
}
