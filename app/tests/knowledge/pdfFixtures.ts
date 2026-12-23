import { createHash } from 'node:crypto';

/**
 * Test-only helpers that build tiny PDF files in memory (no private documents,
 * no extra packages). Supports plain Latin text pages, Chinese text through the
 * predefined `UniGB-UCS2-H` CMap, blank/image-free pages and RC4-40 (R2)
 * standard-handler encryption.
 */

export interface PdfPageInput {
  /** Latin text lines drawn with Helvetica. */
  lines?: string[];
  /** Chinese text lines drawn with a Type0 font using the predefined UniGB-UCS2-H CMap. */
  chinese?: string[];
}

export interface PdfEncryptInput {
  user: string;
  owner: string;
  permissions?: number;
}

export interface BuildPdfOptions {
  encrypt?: PdfEncryptInput;
}

const PAD = Buffer.from('28BF4E5E4E758A4164004E56FFFA01082E2E00B6D0683E802F0CA9FE6453697A', 'hex');

function md5(...parts: Buffer[]): Buffer {
  const hash = createHash('md5');
  for (const part of parts) hash.update(part);
  return hash.digest();
}

function rc4(key: Buffer, data: Buffer): Buffer {
  const s = new Uint8Array(256);
  for (let i = 0; i < 256; i++) s[i] = i;
  let j = 0;
  for (let i = 0; i < 256; i++) {
    j = (j + s[i] + key[i % key.length]) & 255;
    const t = s[i];
    s[i] = s[j];
    s[j] = t;
  }
  const out = Buffer.alloc(data.length);
  let a = 0;
  let b = 0;
  for (let k = 0; k < data.length; k++) {
    a = (a + 1) & 255;
    b = (b + s[a]) & 255;
    const t = s[a];
    s[a] = s[b];
    s[b] = t;
    out[k] = data[k] ^ s[(s[a] + s[b]) & 255];
  }
  return out;
}

function padPassword(password: string): Buffer {
  const raw = Buffer.from(password, 'latin1').subarray(0, 32);
  const out = Buffer.alloc(32);
  raw.copy(out);
  PAD.copy(out, raw.length, 0, 32 - raw.length);
  return out;
}

function leInt32(value: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeInt32LE(value, 0);
  return b;
}

function leInt24(value: number): Buffer {
  return Buffer.from([value & 255, (value >> 8) & 255, (value >> 16) & 255]);
}

function escapeLiteral(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

/** UTF-16BE hex string (2 bytes per code unit) for `<...> Tj`. */
function utf16beHex(text: string): string {
  const le = Buffer.from(text, 'utf16le');
  const be = Buffer.alloc(le.length);
  for (let i = 0; i + 1 < le.length; i += 2) {
    be[i] = le[i + 1];
    be[i + 1] = le[i];
  }
  return be.toString('hex').toUpperCase();
}

function toUnicodeCMap(hexCodes: string[]): string {
  const entries = hexCodes.map((h) => `<${h}> <${h}>`).join('\n');
  return [
    '/CIDInit /ProcSet findresource begin',
    '12 dict begin',
    'begincmap',
    '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def',
    '/CMapName /Test-UTF16 def',
    '/CMapType 2 def',
    '1 begincodespacerange',
    '<0000> <FFFF>',
    'endcodespacerange',
    `${hexCodes.length} beginbfchar`,
    entries,
    'endbfchar',
    'endcmap',
    'CMapName currentdict /CMap defineresource pop',
    'end',
    'end',
  ].join('\n');
}

function contentStream(page: PdfPageInput): string {
  const ops: string[] = [];
  let y = 760;
  for (const line of page.lines ?? []) {
    ops.push(`BT /F1 12 Tf 30 ${y} Td (${escapeLiteral(line)}) Tj ET`);
    y -= 18;
  }
  for (const line of page.chinese ?? []) {
    ops.push(`BT /F2 12 Tf 30 ${y} Td <${utf16beHex(line)}> Tj ET`);
    y -= 18;
  }
  return ops.length ? ops.join('\n') : '';
}

function buildBytes(objects: Array<string | Buffer>): Buffer {
  const chunks: Buffer[] = [];
  let offset = 0;
  const push = (data: Buffer | string): void => {
    const buf = typeof data === 'string' ? Buffer.from(data, 'latin1') : data;
    chunks.push(buf);
    offset += buf.length;
  };
  // Header with the conventional binary comment line.
  push(Buffer.concat([Buffer.from('%PDF-1.7\n', 'latin1'), Buffer.from([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a])]));
  const offsets: number[] = [];
  objects.forEach((body, index) => {
    offsets.push(offset);
    push(`${index + 1} 0 obj\n`);
    push(body);
    push('\nendobj\n');
  });
  const count = objects.length + 1;
  let xref = `xref\n0 ${count}\n0000000000 65535 f \n`;
  for (const at of offsets) xref += `${String(at).padStart(10, '0')} 00000 n \n`;
  push(xref);
  return Buffer.concat(chunks);
}

/**
 * Builds a PDF from page specs. Multi-page, Chinese text (`UniGB-UCS2-H` CMap,
 * so pdf.js has to load a bundled .bcmap), and encryption are supported.
 */
export function buildPdf(pages: PdfPageInput[], options: BuildPdfOptions = {}): Buffer {
  if (!pages.length) throw new Error('buildPdf needs at least one page');
  const objects: Array<string | Buffer> = [];
  const reserve = (): number => {
    objects.push('');
    return objects.length;
  };
  const set = (n: number, body: string | Buffer): void => {
    objects[n - 1] = body;
  };

  const codes = new Set<string>();
  for (const page of pages) {
    for (const line of page.chinese ?? []) {
      const hex = utf16beHex(line);
      for (let i = 0; i < hex.length; i += 4) codes.add(hex.slice(i, i + 4));
    }
  }
  const hasChinese = codes.size > 0;

  const catalog = reserve();
  const pagesObj = reserve();
  const helvetica = reserve();
  const type0 = reserve();
  const cidFont = reserve();
  const descriptor = reserve();
  const toUnicode = hasChinese ? reserve() : 0;
  const contentIds: number[] = [];
  const pageIds: number[] = [];
  for (let i = 0; i < pages.length; i++) {
    const pageId = reserve();
    const contentId = reserve();
    pageIds.push(pageId);
    contentIds.push(contentId);
    set(
      pageId,
      `<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${helvetica} 0 R /F2 ${type0} 0 R >> >> /Contents ${contentId} 0 R >>`
    );
  }

  set(catalog, `<< /Type /Catalog /Pages ${pagesObj} 0 R >>`);
  set(pagesObj, `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`);
  set(helvetica, `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>`);
  set(
    type0,
    `<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H /DescendantFonts [${cidFont} 0 R]${
      hasChinese ? ` /ToUnicode ${toUnicode} 0 R` : ''
    } >>`
  );
  set(
    cidFont,
    `<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 4 >> /FontDescriptor ${descriptor} 0 R /DW 1000 >>`
  );
  set(
    descriptor,
    `<< /Type /FontDescriptor /FontName /STSong-Light /Flags 6 /FontBBox [-25 -254 1000 880] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 880 /StemV 93 >>`
  );

  if (hasChinese) {
    const cmap = toUnicodeCMap([...codes]);
    set(toUnicode, `<< /Length ${cmap.length} >>\nstream\n${cmap}\nendstream`);
  }

  let encrypt: PdfEncryptInput | null = null;
  let encryptId = 0;
  let idHex = '';
  let fileKey: Buffer | null = null;
  if (options.encrypt) {
    encrypt = options.encrypt;
    encryptId = reserve();
    const permissions = encrypt.permissions ?? -4;
    idHex = md5(Buffer.from(JSON.stringify(pages), 'utf8'), Buffer.from(encrypt.user, 'latin1')).toString('hex');
    const id0 = Buffer.from(idHex, 'hex');
    const ownerKey = md5(padPassword(encrypt.owner)).subarray(0, 5);
    const o = rc4(ownerKey, padPassword(encrypt.user));
    const u = rc4(md5(padPassword(encrypt.user)), PAD);
    fileKey = md5(padPassword(encrypt.user), o, leInt32(permissions), id0).subarray(0, 5);
    set(
      encryptId,
      `<< /Filter /Standard /V 1 /R 2 /O <${o.toString('hex')}> /U <${u.toString('hex')}> /P ${permissions} >>`
    );
  }

  pages.forEach((page, index) => {
    let data: Buffer = Buffer.from(contentStream(page), 'latin1');
    const contentId = contentIds[index];
    if (fileKey && encrypt) {
      const objectKey = md5(fileKey, leInt24(contentId), Buffer.from([0, 0])).subarray(0, 10);
      data = rc4(objectKey, data);
    }
    set(
      contentId,
      Buffer.concat([
        Buffer.from(`<< /Length ${data.length} >>\nstream\n`, 'latin1'),
        data,
        Buffer.from('\nendstream', 'latin1'),
      ])
    );
  });

  const trailer = encrypt
    ? `<< /Size ${objects.length + 1} /Root ${catalog} 0 R /Encrypt ${encryptId} 0 R /ID [<${idHex}> <${idHex}>] >>`
    : `<< /Size ${objects.length + 1} /Root ${catalog} 0 R >>`;

  // Rebuild with the proper trailer (buildBytes only writes the body).
  const body = buildBytes(objects);
  const trailerBuf = Buffer.from(`trailer\n${trailer}\nstartxref\n${findStartXref(body)}\n%%EOF\n`, 'latin1');
  return Buffer.concat([body, trailerBuf]);
}

function findStartXref(body: Buffer): number {
  const text = body.toString('latin1');
  const at = text.lastIndexOf('xref\n');
  return at;
}

/** A valid PDF whose only page has no text operators at all (scanned-like). */
export function blankTextPdf(): Buffer {
  return buildPdf([{ lines: [] }]);
}

/** Random bytes that are not a PDF at all. */
export function garbage(): Buffer {
  return Buffer.from([0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99]);
}

/** A truncated PDF with a valid-looking header. */
export function truncatedPdf(): Buffer {
  return Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\n', 'latin1');
}
