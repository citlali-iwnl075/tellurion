import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Test-only helpers for the attachment modules (offline, real temp files). */

const created: string[] = [];

export async function makeTemp(): Promise<string> {
  const dir = await fsp.mkdtemp(join(tmpdir(), 'tellurion-att-'));
  created.push(dir);
  return dir;
}

export async function cleanupTemps(): Promise<void> {
  await Promise.all(created.splice(0).map((dir) => fsp.rm(dir, { recursive: true, force: true })));
}

/** Write `data` as `name` inside `dir` and return the absolute path. */
export async function writeTemp(dir: string, name: string, data: string | Buffer): Promise<string> {
  const file = join(dir, name);
  await fsp.writeFile(file, typeof data === 'string' ? Buffer.from(data, 'utf8') : data);
  return file;
}

/* ------------------------------- images ---------------------------------- */

/** Minimal PNG header + IHDR chunk (only what the parser reads). */
export function makePng(width: number, height: number): Buffer {
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'latin1');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8; // bit depth
  buf[25] = 6; // color type
  return buf;
}

/** SOI + APP0 (JFIF-ish, 14 payload bytes) + SOF0 + EOI. */
export function makeJpeg(width: number, height: number): Buffer {
  const app0 = Buffer.alloc(2 + 2 + 14);
  app0[0] = 0xff;
  app0[1] = 0xe0;
  app0.writeUInt16BE(16, 2);
  Buffer.from('JFIF\0', 'latin1').copy(app0, 4);

  const sof0 = Buffer.alloc(2 + 2 + 15);
  sof0[0] = 0xff;
  sof0[1] = 0xc0;
  sof0.writeUInt16BE(17, 2);
  sof0[4] = 8; // precision
  sof0.writeUInt16BE(height, 5);
  sof0.writeUInt16BE(width, 7);
  sof0[9] = 3; // components

  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    app0,
    sof0,
    Buffer.from([0xff, 0xd9]),
  ]);
}

export function makeGif(width: number, height: number, version: '87a' | '89a' = '89a'): Buffer {
  const buf = Buffer.alloc(13);
  buf.write(`GIF${version}`, 0, 'latin1');
  buf.writeUInt16LE(width, 6);
  buf.writeUInt16LE(height, 8);
  return buf;
}

export function makeWebpVp8x(width: number, height: number): Buffer {
  const buf = Buffer.alloc(30);
  buf.write('RIFF', 0, 'latin1');
  buf.writeUInt32LE(22, 4);
  buf.write('WEBP', 8, 'latin1');
  buf.write('VP8X', 12, 'latin1');
  buf.writeUInt32LE(10, 16);
  writeUInt24LE(buf, width - 1, 24);
  writeUInt24LE(buf, height - 1, 27);
  return buf;
}

export function makeWebpVp8l(width: number, height: number): Buffer {
  const buf = Buffer.alloc(25);
  buf.write('RIFF', 0, 'latin1');
  buf.writeUInt32LE(17, 4);
  buf.write('WEBP', 8, 'latin1');
  buf.write('VP8L', 12, 'latin1');
  buf.writeUInt32LE(5, 16);
  buf[20] = 0x2f;
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  buf.writeUInt32LE(bits >>> 0, 21);
  return buf;
}

export function makeWebpVp8(width: number, height: number): Buffer {
  const buf = Buffer.alloc(30);
  buf.write('RIFF', 0, 'latin1');
  buf.writeUInt32LE(22, 4);
  buf.write('WEBP', 8, 'latin1');
  buf.write('VP8 ', 12, 'latin1');
  buf.writeUInt32LE(10, 16);
  buf[23] = 0x9d;
  buf[24] = 0x01;
  buf[25] = 0x2a;
  buf.writeUInt16LE(width, 26);
  buf.writeUInt16LE(height, 28);
  return buf;
}

export function makeBmp(width: number, height: number, topDown = false): Buffer {
  const buf = Buffer.alloc(54);
  buf.write('BM', 0, 'latin1');
  buf.writeUInt32LE(54, 2);
  buf.writeUInt32LE(54, 10);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(width, 18);
  buf.writeInt32LE(topDown ? -height : height, 22);
  return buf;
}

function writeUInt24LE(buf: Buffer, value: number, offset: number): void {
  buf[offset] = value & 0xff;
  buf[offset + 1] = (value >> 8) & 0xff;
  buf[offset + 2] = (value >> 16) & 0xff;
}

/* ------------------------------- videos ---------------------------------- */

/** Minimal ISO BMFF `ftyp` box: size(4) + 'ftyp' + major brand + minor version + compatible brands. */
export function makeIsoBmff(major: string, compatible: string[] = []): Buffer {
  const brands = compatible.length > 0 ? compatible : [major];
  const size = 16 + brands.length * 4;
  const buf = Buffer.alloc(size);
  buf.writeUInt32BE(size, 0);
  buf.write('ftyp', 4, 'latin1');
  buf.write(major.slice(0, 4).padEnd(4, ' '), 8, 'latin1');
  buf.writeUInt32BE(0, 12);
  brands.forEach((b, i) => buf.write(b.slice(0, 4).padEnd(4, ' '), 16 + i * 4, 'latin1'));
  return buf;
}

export const makeMp4 = (): Buffer => makeIsoBmff('isom', ['isom', 'mp41']);
export const makeM4v = (): Buffer => makeIsoBmff('M4V ', ['isom', 'mp42']);
export const makeMov = (): Buffer => makeIsoBmff('qt  ', ['qt  ']);
/** Older QuickTime: no ftyp box, starts with a top-level `moov` atom. */
export const makeMovOld = (): Buffer =>
  Buffer.concat([Buffer.from([0, 0, 0, 8]), Buffer.from('moov', 'latin1'), Buffer.alloc(8)]);

/** EBML header + DocType `webm`. */
export const makeWebm = (): Buffer =>
  Buffer.concat([
    Buffer.from([
      0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0xf7, 0x81, 0x01, 0x42, 0xf2, 0x81,
      0x04, 0x42, 0xf3, 0x81, 0x08, 0x42, 0x82, 0x84,
    ]),
    Buffer.from('webm', 'latin1'),
  ]);
