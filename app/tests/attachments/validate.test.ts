// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import { join } from 'node:path';
import { validateAttachment } from '../../src/main/attachments/validate';
import { MAX_ATTACHMENT_BYTES, MAX_NAME_CHARS } from '../../src/main/attachments/limits';
import { sampleDocx, samplePptx, sampleXlsx, makeZip } from '../knowledge/fixtures';
import {
  cleanupTemps,
  makeBmp,
  makeGif,
  makeJpeg,
  makePng,
  makeTemp,
  makeWebpVp8,
  makeWebpVp8l,
  makeWebpVp8x,
  writeTemp,
} from './helpers';

afterEach(cleanupTemps);

const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

async function expectCode(promise: ReturnType<typeof validateAttachment>, code: string): Promise<void> {
  const result = await promise;
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.code).toBe(code);
}

describe('validateAttachment — accepted files', () => {
  it.each([
    ['notes.txt', 'hello 世界\nsecond line\n'],
    ['readme.md', '# 标题\n\n内容'],
    ['data.json', '{"a":1,"b":[true,null]}'],
    ['sample.ts', 'export const x: number = 1;\n'],
    ['table.csv', 'a,b\n1,2\n'],
    ['BOM.txt', '\uFEFFwith bom'],
  ])('accepts plain text %s as kind text', async (name, body) => {
    const dir = await makeTemp();
    const file = await writeTemp(dir, name, body);
    const result = await validateAttachment(file);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const bytes = Buffer.from(body, 'utf8');
    expect(result.data).toEqual({
      name,
      ext: name.split('.').pop(),
      size: bytes.length,
      kind: 'text',
      sha256: sha256(bytes),
    });
  });

  it.each([
    ['report.docx', sampleDocx],
    ['sheet.xlsx', sampleXlsx],
    ['deck.pptx', samplePptx],
  ])('accepts office %s as kind office', async (name, build) => {
    const dir = await makeTemp();
    const bytes = build();
    const file = await writeTemp(dir, name, bytes);
    const result = await validateAttachment(file);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toMatchObject({ name, kind: 'office', size: bytes.length, sha256: sha256(bytes) });
    expect(result.data.ext).toBe(name.split('.').pop());
  });

  it.each([
    ['pic.png', makePng(800, 600), 'png'],
    ['pic.jpg', makeJpeg(640, 480), 'jpg'],
    ['pic.jpeg', makeJpeg(640, 480), 'jpeg'],
    ['pic.gif', makeGif(320, 240), 'gif'],
    ['pic87.gif', makeGif(320, 240, '87a'), 'gif'],
    ['pic.webp', makeWebpVp8x(300, 200), 'webp'],
    ['pic.webp', makeWebpVp8l(300, 200), 'webp'],
    ['pic.webp', makeWebpVp8(300, 200), 'webp'],
    ['pic.bmp', makeBmp(100, 50), 'bmp'],
  ])('accepts image %s as kind image', async (name, bytes, ext) => {
    const dir = await makeTemp();
    const file = await writeTemp(dir, name, bytes);
    const result = await validateAttachment(file);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toMatchObject({ name, ext, kind: 'image', size: bytes.length, sha256: sha256(bytes) });
  });

  it('accepts an upper-case extension and reports the lower-case one', async () => {
    const dir = await makeTemp();
    const file = await writeTemp(dir, 'Photo.PNG', makePng(10, 10));
    const result = await validateAttachment(file);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.data).toMatchObject({ name: 'Photo.PNG', ext: 'png', kind: 'image' });
  });

  it('keeps Chinese file names intact', async () => {
    const dir = await makeTemp();
    const bytes = sampleDocx();
    const file = await writeTemp(dir, '季度 报告（终稿）.docx', bytes);
    const result = await validateAttachment(file);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.name).toBe('季度 报告（终稿）.docx');
    expect(result.data.ext).toBe('docx');
    expect(result.data.kind).toBe('office');
    expect(result.data.size).toBe(bytes.length);
    expect(result.data.sha256).toBe(sha256(bytes));
  });

  it('computes the sha256 of the raw file bytes', async () => {
    const dir = await makeTemp();
    const file = await writeTemp(dir, 'a.txt', 'abc');
    const result = await validateAttachment(file);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.sha256).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    }
  });

  it('accepts a name of exactly 200 characters but rejects 201', async () => {
    const dir = await makeTemp();
    const okName = `${'a'.repeat(MAX_NAME_CHARS - 4)}.txt`; // 196 + 4 = 200
    expect([...okName].length).toBe(200);
    const okFile = await writeTemp(dir, okName, 'hi');
    const okResult = await validateAttachment(okFile);
    expect(okResult.ok).toBe(true);

    const longName = `${'a'.repeat(MAX_NAME_CHARS - 3)}.txt`; // 197 + 4 = 201
    expect([...longName].length).toBe(201);
    const longFile = await writeTemp(dir, longName, 'hi');
    await expectCode(validateAttachment(longFile), 'NAME_TOO_LONG');
  });
});

describe('validateAttachment — content does not match the extension', () => {
  it('rejects a .png that is actually text', async () => {
    const dir = await makeTemp();
    const file = await writeTemp(dir, 'fake.png', 'just some words');
    await expectCode(validateAttachment(file), 'CONTENT_MISMATCH');
  });

  it('rejects a .jpg holding png bytes and a .gif / .webp / .bmp with a wrong header', async () => {
    const dir = await makeTemp();
    await expectCode(validateAttachment(await writeTemp(dir, 'a.jpg', makePng(4, 4))), 'CONTENT_MISMATCH');
    await expectCode(validateAttachment(await writeTemp(dir, 'b.gif', 'NOTGIF')), 'CONTENT_MISMATCH');
    const riff = Buffer.alloc(12);
    riff.write('RIFF', 0, 'latin1');
    riff.write('WAVE', 8, 'latin1');
    await expectCode(validateAttachment(await writeTemp(dir, 'c.webp', riff)), 'CONTENT_MISMATCH');
    await expectCode(validateAttachment(await writeTemp(dir, 'd.bmp', 'XX not a bitmap')), 'CONTENT_MISMATCH');
  });

  it('rejects a text file that contains a NUL byte or is not valid UTF-8', async () => {
    const dir = await makeTemp();
    await expectCode(validateAttachment(await writeTemp(dir, 'nul.txt', Buffer.from('abc\0def', 'latin1'))), 'CONTENT_MISMATCH');
    await expectCode(validateAttachment(await writeTemp(dir, 'bad.txt', Buffer.from([0x61, 0xff, 0xfe, 0x62]))), 'CONTENT_MISMATCH');
    await expectCode(validateAttachment(await writeTemp(dir, 'utf16.txt', Buffer.from('\uFEFFhello', 'utf16le'))), 'CONTENT_MISMATCH');
  });

  it('rejects executables, PDFs and zips renamed to .txt', async () => {
    const dir = await makeTemp();
    const mz = Buffer.concat([Buffer.from('MZ', 'latin1'), Buffer.alloc(30)]);
    await expectCode(validateAttachment(await writeTemp(dir, 'pe.txt', mz)), 'CONTENT_MISMATCH');
    const elf = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.from('rest of elf')]);
    await expectCode(validateAttachment(await writeTemp(dir, 'elf.txt', elf)), 'CONTENT_MISMATCH');
    await expectCode(validateAttachment(await writeTemp(dir, 'pdf.txt', '%PDF-1.4\n1 0 obj\n')), 'CONTENT_MISMATCH');
    await expectCode(validateAttachment(await writeTemp(dir, 'zip.txt', makeZip([{ name: 'a', data: 'x' }]))), 'CONTENT_MISMATCH');
  });

  it('rejects a .docx / .xlsx / .pptx that is not a zip', async () => {
    const dir = await makeTemp();
    await expectCode(validateAttachment(await writeTemp(dir, 'a.docx', 'not a zip at all')), 'CONTENT_MISMATCH');
    await expectCode(validateAttachment(await writeTemp(dir, 'b.xlsx', 'plain,text\n')), 'CONTENT_MISMATCH');
    await expectCode(validateAttachment(await writeTemp(dir, 'c.pptx', makePng(4, 4))), 'CONTENT_MISMATCH');
  });
});

describe('validateAttachment — rejected types and paths', () => {
  it.each(['setup.exe', 'run.bat', 'bundle.zip', 'archive.rar', 'archive.7z', 'logo.svg', 'README', 'noext.', 'song.mp3'])(
    'rejects %s as UNSUPPORTED_TYPE',
    async (name) => {
      const dir = await makeTemp();
      const file = await writeTemp(dir, name, 'whatever bytes');
      await expectCode(validateAttachment(file), 'UNSUPPORTED_TYPE');
    }
  );

  it('rejects a real executable / zip by extension before sniffing content', async () => {
    const dir = await makeTemp();
    await expectCode(validateAttachment(await writeTemp(dir, 'tool.exe', Buffer.from('MZ fake', 'latin1'))), 'UNSUPPORTED_TYPE');
    await expectCode(validateAttachment(await writeTemp(dir, 'pack.zip', makeZip([{ name: 'a', data: 'x' }]))), 'UNSUPPORTED_TYPE');
  });

  it('accepts a pdf only when it starts with %PDF- (S426)', async () => {
    const dir = await makeTemp();
    const ok = await validateAttachment(await writeTemp(dir, 'doc.pdf', '%PDF-1.7\n%%EOF\n'));
    expect(ok).toMatchObject({ ok: true, data: { kind: 'pdf', ext: 'pdf', name: 'doc.pdf' } });
    await expectCode(validateAttachment(await writeTemp(dir, 'renamed.pdf', 'plain text, not a pdf')), 'CONTENT_MISMATCH');
    await expectCode(
      validateAttachment(await writeTemp(dir, 'disguised.pdf', Buffer.from('MZ fake exe', 'latin1'))),
      'CONTENT_MISMATCH'
    );
  });

  it('reports missing files, directories and bad paths without leaking the path', async () => {
    const dir = await makeTemp();
    const missing = await validateAttachment(join(dir, 'nope.txt'));
    expect(missing).toEqual({ ok: false, code: 'NOT_FOUND' });

    const notFile = await validateAttachment(dir);
    expect(notFile).toEqual({ ok: false, code: 'NOT_FILE' });

    await expectCode(validateAttachment('relative.txt'), 'INVALID_PATH');
    await expectCode(validateAttachment(''), 'INVALID_PATH');
    await expectCode(validateAttachment(`${join(dir, 'a.txt')}\0.png`), 'INVALID_PATH');

    // None of the failure results may mention the temp directory or a file name.
    for (const result of [missing, notFile]) {
      expect(JSON.stringify(result)).not.toContain(dir);
      expect(JSON.stringify(result)).not.toContain('nope.txt');
    }
    const mismatch = await validateAttachment(await writeTemp(dir, 'fake.png', 'text'));
    expect(JSON.stringify(mismatch)).not.toContain('fake.png');
    expect(JSON.stringify(mismatch)).not.toContain(dir);
  });

  it('rejects a symbolic link to a valid file (skipped when Windows cannot create one)', async (context) => {
    const dir = await makeTemp();
    const target = await writeTemp(dir, 'real.txt', 'hello');
    const link = join(dir, 'link.txt');
    try {
      await fsp.symlink(target, link, 'file');
    } catch (error) {
      // Windows without Developer Mode / admin rights answers EPERM or
      // EACCES (or UNKNOWN on some older builds) for file symlinks.
      const code = (error as { code?: string }).code ?? '';
      if (code === 'EPERM' || code === 'EACCES' || code === 'UNKNOWN' || code === 'ENOTSUP') {
        context.skip(`cannot create a file symlink here (${code || 'no code'})`);
        return;
      }
      throw error;
    }
    await expectCode(validateAttachment(link), 'SYMLINK');
    // The real file behind the link is still fine on its own.
    const targetResult = await validateAttachment(target);
    expect(targetResult.ok).toBe(true);
  });
});

describe('validateAttachment — size limit (20 MiB)', () => {
  it('accepts a file of exactly 20 MiB', async () => {
    const dir = await makeTemp();
    const bytes = Buffer.alloc(MAX_ATTACHMENT_BYTES, 0x61); // 'a'
    const file = await writeTemp(dir, 'big.txt', bytes);
    const result = await validateAttachment(file);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.size).toBe(MAX_ATTACHMENT_BYTES);
    expect(result.data.sha256).toBe(sha256(bytes));
  });

  it('rejects 20 MiB + 1 byte', async () => {
    const dir = await makeTemp();
    const file = await writeTemp(dir, 'big.txt', Buffer.alloc(MAX_ATTACHMENT_BYTES + 1, 0x61));
    await expectCode(validateAttachment(file), 'TOO_LARGE');
  });

  it('rejects a binary image of 20 MiB + 1 byte before content sniffing', async () => {
    const dir = await makeTemp();
    const png = Buffer.alloc(MAX_ATTACHMENT_BYTES + 1);
    makePng(1, 1).copy(png, 0);
    const file = await writeTemp(dir, 'big.png', png);
    await expectCode(validateAttachment(file), 'TOO_LARGE');
  });
});
