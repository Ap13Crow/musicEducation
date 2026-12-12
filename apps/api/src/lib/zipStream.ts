import { crc32 } from 'node:zlib';
import type { Readable, Writable } from 'node:stream';

// A minimal streaming ZIP writer for the ZIP download of an order's
// recordings (no new dependency). Files are stored, not compressed - audio
// does not compress - and streamed one after the other with a data
// descriptor, so nothing is held in memory. ZIP64 records are always
// written: one order's masters can exceed 4 GB.

export type ZipEntry = { name: string; open: () => Promise<Readable>; modified?: Date };

const FLAGS = 0x0008 | 0x0800; // data descriptor follows | UTF-8 names
const VERSION = 45; // ZIP64
const MAX32 = 0xffffffff;

function dosDateTime(date: Date): { time: number; date: number } {
  const year = Math.max(1980, date.getFullYear());
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

function u64(value: number): Buffer {
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64LE(BigInt(value));
  return buffer;
}

// Safe names inside the archive: no absolute paths, no "..", no control
// characters.
export function zipSafeName(name: string): string {
  return name
    .replace(/[\u0000-\u001f\u007f\\:*?"<>|]/g, '_')
    .split('/')
    .map((part) => part.trim().replace(/^\.+$/, '_'))
    .filter(Boolean)
    .join('/')
    .slice(0, 240) || 'file';
}

async function write(out: Writable, chunk: Buffer): Promise<void> {
  if (!out.write(chunk)) await new Promise<void>((resolve, reject) => {
    const done = () => { out.off('error', fail); resolve(); };
    const fail = (error: Error) => { out.off('drain', done); reject(error); };
    out.once('drain', done);
    out.once('error', fail);
  });
}

export async function writeZip(out: Writable, entries: ZipEntry[]): Promise<{ files: number; bytes: number }> {
  let offset = 0;
  const central: Buffer[] = [];
  const used = new Set<string>();
  const emit = async (chunk: Buffer) => {
    await write(out, chunk);
    offset += chunk.length;
  };

  for (const entry of entries) {
    let name = zipSafeName(entry.name);
    for (let n = 2; used.has(name); n++) name = zipSafeName(entry.name.replace(/(\.[^./]+)?$/, ` (${n})$1`));
    used.add(name);
    const nameBytes = Buffer.from(name, 'utf8');
    const stamp = dosDateTime(entry.modified ?? new Date());
    const headerOffset = offset;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(VERSION, 4);
    local.writeUInt16LE(FLAGS, 6);
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt16LE(stamp.time, 10);
    local.writeUInt16LE(stamp.date, 12);
    local.writeUInt32LE(0, 14); // crc in the descriptor
    local.writeUInt32LE(MAX32, 18);
    local.writeUInt32LE(MAX32, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(20, 28);
    const localExtra = Buffer.concat([Buffer.from([0x01, 0x00, 0x10, 0x00]), u64(0), u64(0)]);
    await emit(Buffer.concat([local, nameBytes, localExtra]));

    let crc = 0;
    let size = 0;
    const source = await entry.open();
    for await (const chunk of source) {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      crc = crc32(data, crc);
      size += data.length;
      await emit(data);
    }

    const descriptor = Buffer.alloc(24);
    descriptor.writeUInt32LE(0x08074b50, 0);
    descriptor.writeUInt32LE(crc >>> 0, 4);
    descriptor.writeBigUInt64LE(BigInt(size), 8);
    descriptor.writeBigUInt64LE(BigInt(size), 16);
    await emit(descriptor);

    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(VERSION, 4);
    header.writeUInt16LE(VERSION, 6);
    header.writeUInt16LE(FLAGS, 8);
    header.writeUInt16LE(0, 10);
    header.writeUInt16LE(stamp.time, 12);
    header.writeUInt16LE(stamp.date, 14);
    header.writeUInt32LE(crc >>> 0, 16);
    header.writeUInt32LE(MAX32, 20);
    header.writeUInt32LE(MAX32, 24);
    header.writeUInt16LE(nameBytes.length, 28);
    header.writeUInt16LE(28, 30);
    header.writeUInt16LE(0, 32); // comment
    header.writeUInt16LE(0, 34); // disk
    header.writeUInt16LE(0, 36); // internal attributes
    header.writeUInt32LE(0, 38); // external attributes
    header.writeUInt32LE(MAX32, 42);
    const extra = Buffer.concat([Buffer.from([0x01, 0x00, 0x18, 0x00]), u64(size), u64(size), u64(headerOffset)]);
    central.push(Buffer.concat([header, nameBytes, extra]));
  }

  const centralOffset = offset;
  for (const header of central) await emit(header);
  const centralSize = offset - centralOffset;
  const zip64End = offset;

  const record = Buffer.alloc(56);
  record.writeUInt32LE(0x06064b50, 0);
  record.writeBigUInt64LE(44n, 4);
  record.writeUInt16LE(VERSION, 12);
  record.writeUInt16LE(VERSION, 14);
  record.writeUInt32LE(0, 16);
  record.writeUInt32LE(0, 20);
  record.writeBigUInt64LE(BigInt(central.length), 24);
  record.writeBigUInt64LE(BigInt(central.length), 32);
  record.writeBigUInt64LE(BigInt(centralSize), 40);
  record.writeBigUInt64LE(BigInt(centralOffset), 48);

  const locator = Buffer.alloc(20);
  locator.writeUInt32LE(0x07064b50, 0);
  locator.writeUInt32LE(0, 4);
  locator.writeBigUInt64LE(BigInt(zip64End), 8);
  locator.writeUInt32LE(1, 16);

  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(Math.min(central.length, 0xffff), 8);
  end.writeUInt16LE(Math.min(central.length, 0xffff), 10);
  end.writeUInt32LE(Math.min(centralSize, MAX32), 12);
  end.writeUInt32LE(MAX32, 16);
  end.writeUInt16LE(0, 20);
  await emit(Buffer.concat([record, locator, end]));
  return { files: central.length, bytes: offset };
}
