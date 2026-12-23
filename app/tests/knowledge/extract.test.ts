// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_FILE_BYTES, MAX_OFFICE_BYTES, extract, supported } from '../../src/main/knowledge/extract';
import {
  DOCX_TEXT,
  XLSX_SHEET1_TEXT,
  XLSX_SHEET2_TEXT,
  makeZip,
  sampleDocx,
  samplePptx,
  sampleXlsx,
} from './fixtures';

const created: string[] = [];

async function makeTemp(): Promise<string> {
  const dir = await fsp.mkdtemp(join(tmpdir(), 'tellurion-kx-'));
  created.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(created.splice(0).map((dir) => fsp.rm(dir, { recursive: true, force: true })));
});

describe('knowledge extract', () => {
  it('supports text/code formats, the three OOXML formats and pdf', () => {
    for (const name of ['a.txt', 'a.md', 'a.csv', 'a.json', 'a.ts', 'a.YAML', 'a.docx', 'a.xlsx', 'a.pptx', 'a.pdf', 'a.PDF']) {
      expect(supported(name)).toBe(true);
    }
    expect(supported('photo.png')).toBe(false);
    expect(supported('noext')).toBe(false);
  });

  it.each(['txt', 'md', 'csv', 'json', 'ts'])('reads plain %s as one line-1 section', async (extension) => {
    const dir = await makeTemp();
    const file = join(dir, `note.${extension}`);
    await fsp.writeFile(file, '第一行 hello\n第二行 world', 'utf8');
    expect(await extract(file)).toEqual([{ locator: { line: 1 }, text: '第一行 hello\n第二行 world' }]);
  });

  it('rejects binary files containing NUL bytes', async () => {
    const dir = await makeTemp();
    const file = join(dir, 'bin.txt');
    await fsp.writeFile(file, Buffer.from([0x61, 0x00, 0x62]));
    await expect(extract(file)).rejects.toThrow('Binary file');
  });

  it('reports a broken pdf as corrupt instead of unsupported', async () => {
    const dir = await makeTemp();
    const file = join(dir, 'doc.pdf');
    await fsp.writeFile(file, '%PDF-1.4');
    await expect(extract(file)).rejects.toThrow('Invalid PDF');
  });

  it('rejects files over the per-file limit (default and injected)', async () => {
    const dir = await makeTemp();
    const sparse = join(dir, 'huge.txt');
    await fsp.writeFile(sparse, '');
    await fsp.truncate(sparse, MAX_FILE_BYTES + 1);
    await expect(extract(sparse)).rejects.toThrow(RangeError);
    await expect(extract(sparse)).rejects.toThrow('Document too large');

    const small = join(dir, 'small.txt');
    await fsp.writeFile(small, '123456', 'utf8');
    await expect(extract(small, { maxBytes: 5 })).rejects.toThrow('Document too large');
    expect(await extract(small, { maxBytes: 6 })).toHaveLength(1);
  });

  it('extracts docx paragraphs, joining runs and decoding entities', async () => {
    const dir = await makeTemp();
    const file = join(dir, 'doc.docx');
    await fsp.writeFile(file, sampleDocx());
    expect(await extract(file)).toEqual([{ locator: { line: 1 }, text: DOCX_TEXT }]);
  });

  it('extracts xlsx sheets as CSV with sheet locators', async () => {
    const dir = await makeTemp();
    const file = join(dir, 'book.xlsx');
    await fsp.writeFile(file, sampleXlsx());
    expect(await extract(file)).toEqual([
      { locator: { sheet: '预算表' }, text: XLSX_SHEET1_TEXT },
      { locator: { sheet: 'Summary' }, text: XLSX_SHEET2_TEXT },
    ]);
  });

  it('extracts pptx slides in presentation order with slide locators', async () => {
    const dir = await makeTemp();
    const normal = join(dir, 'normal.pptx');
    await fsp.writeFile(normal, samplePptx());
    expect(await extract(normal)).toEqual([
      { locator: { slide: 1 }, text: '第一张 开场' },
      { locator: { slide: 2 }, text: '第二张 议程\n第二段 合并 run' },
    ]);

    const reversed = join(dir, 'reversed.pptx');
    await fsp.writeFile(reversed, samplePptx([2, 1]));
    expect(await extract(reversed)).toEqual([
      { locator: { slide: 1 }, text: '第二张 议程\n第二段 合并 run' },
      { locator: { slide: 2 }, text: '第一张 开场' },
    ]);
  });

  it('rejects malformed Office files: missing part, DOCTYPE, non-zip', async () => {
    const dir = await makeTemp();
    const missing = join(dir, 'missing.docx');
    await fsp.writeFile(missing, makeZip([{ name: 'word/other.xml', data: '<w:document/>' }]));
    await expect(extract(missing)).rejects.toThrow('Missing Office part');

    const doctype = join(dir, 'doctype.docx');
    await fsp.writeFile(
      doctype,
      makeZip([
        {
          name: 'word/document.xml',
          data: '<!DOCTYPE x [<!ENTITY a "b">]><w:document><w:body><w:p><w:r><w:t>x</w:t></w:r></w:p></w:body></w:document>',
        },
      ])
    );
    await expect(extract(doctype)).rejects.toThrow('Invalid Office XML');

    const notZip = join(dir, 'notzip.docx');
    await fsp.writeFile(notZip, 'plain text pretending to be docx');
    await expect(extract(notZip)).rejects.toThrow('Invalid Office zip');
  });

  it('blocks zip bombs: oversized declared size and lying uncompressed size', async () => {
    const dir = await makeTemp();
    const declared = join(dir, 'declared-bomb.docx');
    await fsp.writeFile(
      declared,
      makeZip([{ name: 'word/document.xml', data: '<w:document/>', declaredSize: MAX_OFFICE_BYTES + 1 }])
    );
    await expect(extract(declared)).rejects.toThrow(RangeError);
    await expect(extract(declared)).rejects.toThrow('Document too large');

    const lying = join(dir, 'lying-bomb.docx');
    const inflated = Buffer.alloc(200_000, 0x41);
    await fsp.writeFile(lying, makeZip([{ name: 'word/document.xml', data: inflated, declaredSize: 10 }]));
    await expect(extract(lying)).rejects.toThrow(RangeError);
    await expect(extract(lying)).rejects.toThrow('Document too large');
  });

  it('reads stored (uncompressed) zip entries as well', async () => {
    const dir = await makeTemp();
    const file = join(dir, 'stored.docx');
    await fsp.writeFile(
      file,
      makeZip([
        {
          name: 'word/document.xml',
          store: true,
          data: '<w:document><w:body><w:p><w:r><w:t>存储的段落</w:t></w:r></w:p></w:body></w:document>',
        },
      ])
    );
    expect(await extract(file)).toEqual([{ locator: { line: 1 }, text: '存储的段落' }]);
  });
});
