import fs from "node:fs/promises";
import zlib from "node:zlib";

export interface ZipEntry {
  name: string;
  method: number;
  compressed: number;
  size: number;
  offset: number;
}
interface Source {
  size: number;
  read(position: number, length: number): Promise<Buffer>;
  close(): Promise<void>;
}

/**
 * Reads jars, aars and zips without unpacking them: only the central directory, then the entries
 * asked for. Zip64 archives are supported.
 */
export class Zip {
  private constructor(
    private source: Source,
    readonly entries: Map<string, ZipEntry>,
  ) {}
  static async open(file: string) {
    const handle = await fs.open(file, "r");
    try {
      const { size } = await handle.stat();
      const source: Source = {
        size,
        read: async (position, length) => {
          const b = Buffer.alloc(length);
          const { bytesRead } = await handle.read(b, 0, length, position);
          return b.subarray(0, bytesRead);
        },
        close: () => handle.close(),
      };
      return new Zip(source, await readDirectory(source));
    } catch (e) {
      await handle.close();
      throw e;
    }
  }
  static async fromBuffer(buffer: Buffer) {
    const source: Source = {
      size: buffer.length,
      read: async (p, l) => buffer.subarray(p, p + l),
      close: async () => {},
    };
    return new Zip(source, await readDirectory(source));
  }
  async read(name: string) {
    const e = this.entries.get(name);
    if (!e) throw new Error(`${name} is not in the archive`);
    const header = await this.source.read(e.offset, 30);
    if (header.readUInt32LE(0) !== 0x04034b50) throw new Error("Corrupt archive");
    const start = e.offset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
    const data = await this.source.read(start, e.compressed);
    if (e.method === 0) return data;
    if (e.method === 8) return zlib.inflateRawSync(data);
    throw new Error(`Unsupported compression ${e.method}`);
  }
  async text(name: string) {
    return (await this.read(name)).toString("utf8");
  }
  close() {
    return this.source.close();
  }
}

async function readDirectory(source: Source) {
  const tailSize = Math.min(source.size, 65557);
  const tail = await source.read(source.size - tailSize, tailSize);
  let end = -1;
  for (let i = tail.length - 22; i >= 0; i--)
    if (tail.readUInt32LE(i) === 0x06054b50) {
      end = i;
      break;
    }
  if (end < 0) throw new Error("Not a zip archive");
  let count = tail.readUInt16LE(end + 10);
  let size = tail.readUInt32LE(end + 12);
  let offset = tail.readUInt32LE(end + 16);
  if (offset === 0xffffffff || size === 0xffffffff || count === 0xffff) {
    const locator = end - 20;
    if (locator >= 0 && tail.readUInt32LE(locator) === 0x07064b50) {
      const record = await source.read(Number(tail.readBigUInt64LE(locator + 8)), 56);
      count = Number(record.readBigUInt64LE(32));
      size = Number(record.readBigUInt64LE(40));
      offset = Number(record.readBigUInt64LE(48));
    }
  }
  const dir = await source.read(offset, size);
  const entries = new Map<string, ZipEntry>();
  let p = 0;
  for (let n = 0; n < count && p + 46 <= dir.length; n++) {
    if (dir.readUInt32LE(p) !== 0x02014b50) break;
    const nameLength = dir.readUInt16LE(p + 28);
    const extraLength = dir.readUInt16LE(p + 30);
    const commentLength = dir.readUInt16LE(p + 32);
    const entry: ZipEntry = {
      name: dir.toString("utf8", p + 46, p + 46 + nameLength),
      method: dir.readUInt16LE(p + 10),
      compressed: dir.readUInt32LE(p + 20),
      size: dir.readUInt32LE(p + 24),
      offset: dir.readUInt32LE(p + 42),
    };
    // Zip64 sizes and offsets live in the extra field.
    let x = p + 46 + nameLength;
    const xEnd = x + extraLength;
    while (x + 4 <= xEnd) {
      const id = dir.readUInt16LE(x),
        len = dir.readUInt16LE(x + 2);
      if (id === 0x0001) {
        let q = x + 4;
        if (entry.size === 0xffffffff) (entry.size = Number(dir.readBigUInt64LE(q))), (q += 8);
        if (entry.compressed === 0xffffffff) (entry.compressed = Number(dir.readBigUInt64LE(q))), (q += 8);
        if (entry.offset === 0xffffffff) entry.offset = Number(dir.readBigUInt64LE(q));
      }
      x += 4 + len;
    }
    if (!entry.name.endsWith("/")) entries.set(entry.name, entry);
    p = xEnd + commentLength;
  }
  return entries;
}
