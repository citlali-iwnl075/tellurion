import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DOCX_TEXT,
  RICH_DOCX_TEXT,
  makeDocx,
  makePptx,
  makeRichDocx,
  makeXlsx,
  makeZip,
  sampleDocx,
  samplePptx,
  sampleXlsx,
} from './fixtures';
import {
  OFFICE_MAX_BYTES,
  OFFICE_MAX_TEXT_BYTES,
  OFFICE_NOTES_MARKER,
  OFFICE_PARTIAL_MARKER,
  extractOffice,
  type OfficeWorkerHandle,
} from '../../src/main/knowledge/office';
import { OfficeExtractError, PdfExtractError, extract, supported } from '../../src/main/knowledge/extract';
import { createKnowledgeIndex } from '../../src/main/knowledge/index';
import zhCN from '../../src/renderer/src/i18n/locales/zh-CN';
import zhTW from '../../src/renderer/src/i18n/locales/zh-TW';
import en from '../../src/renderer/src/i18n/locales/en';
import ja from '../../src/renderer/src/i18n/locales/ja';

const temps: string[] = [];

async function makeTemp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'tellurion-office-'));
  temps.push(dir);
  return dir;
}

async function writeTemp(dir: string, name: string, data: Buffer | string): Promise<string> {
  const file = join(dir, name);
  await writeFile(file, data);
  return file;
}

afterEach(async () => {
  for (const dir of temps.splice(0)) await rm(dir, { recursive: true, force: true });
});

function fakeWorker() {
  const posted: Array<{ message: unknown; transfer?: readonly ArrayBuffer[] }> = [];
  const messageListeners: Array<(message: unknown) => void> = [];
  const errorListeners: Array<(error: Error) => void> = [];
  const exitListeners: Array<(code: number) => void> = [];
  const state = { terminated: 0 };
  const handle: OfficeWorkerHandle = {
    postMessage(message, transfer) {
      posted.push({ message, transfer });
    },
    onMessage(listener) {
      messageListeners.push(listener);
    },
    onError(listener) {
      errorListeners.push(listener);
    },
    onExit(listener) {
      exitListeners.push(listener);
    },
    terminate() {
      state.terminated += 1;
      return Promise.resolve(0);
    },
  };
  return {
    handle,
    posted,
    state,
    message(value: unknown) {
      for (const listener of [...messageListeners]) listener(value);
    },
    error(value: Error) {
      for (const listener of [...errorListeners]) listener(value);
    },
    exit(code: number) {
      for (const listener of [...exitListeners]) listener(code);
    },
  };
}

describe('office extraction — formats', () => {
  it('DOCX: keeps document order for headings, paragraphs and tables', async () => {
    const result = await extractOffice(makeRichDocx(), 'docx');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.kind).toBe('docx');
    expect(result.partial).toBe(false);
    expect(result.sections).toEqual([{ locator: { line: 1 }, text: RICH_DOCX_TEXT }]);
  });

  it('DOCX: plain paragraphs still produce the same text and locator', async () => {
    const result = await extractOffice(sampleDocx(), '.DOCX');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.sections).toEqual([{ locator: { line: 1 }, text: DOCX_TEXT }]);
  });

  it('XLSX: sheets in workbook order with shared strings, inline strings, booleans and cached formula results', async () => {
    const sheet1 = {
      name: '预算表',
      xml:
        '<?xml version="1.0"?><worksheet><sheetData>' +
        '<row r="1">' +
        '<c r="A1" t="s"><v>0</v></c>' +
        '<c r="B1" t="s"><v>1</v></c>' +
        '<c r="C1"><f>SUM(D1:D2)</f><v>128</v></c>' +
        '</row>' +
        '<row r="2">' +
        '<c r="A2" t="inlineStr"><is><t>行内 &lt;字&gt;</t></is></c>' +
        '<c r="B2" t="b"><v>1</v></c>' +
        '<c r="C2" t="b"><v>0</v></c>' +
        '</row>' +
        '</sheetData></worksheet>',
    };
    const sheet2 = {
      name: 'Summary',
      xml:
        '<?xml version="1.0"?><worksheet><sheetData>' +
        '<row r="1"><c r="A1"><v>7</v></c><c r="B1"/></row>' +
        '</sheetData></worksheet>',
    };
    const result = await extractOffice(
      makeXlsx([sheet1, sheet2], {
        sharedStrings:
          '<?xml version="1.0"?><sst>' +
          '<si><t>预算</t></si>' +
          '<si><r><t>共享</t></r><r><t>字串</t></r></si>' +
          '<si><t>多余</t></si>' +
          '</sst>',
      }),
      'xlsx'
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.sections).toEqual([
      { locator: { sheet: '预算表' }, text: '预算,共享字串,128\n行内 <字>,TRUE,FALSE' },
      { locator: { sheet: 'Summary' }, text: '7' },
    ]);
  });

  it('XLSX: sample fixture keeps both sheets and their locators', async () => {
    const result = await extractOffice(sampleXlsx(), 'xlsx');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.sections).toHaveLength(2);
    expect(result.sections[0].locator).toEqual({ sheet: '预算表' });
    expect(result.sections[0].text).toContain('预算');
    expect(result.sections[1].locator).toEqual({ sheet: 'Summary' });
  });

  it('reads files that bind the Office namespaces to other prefixes, including strict ones', async () => {
    const xlsx = await extractOffice(makeXlsx([{ name: '预算表', xml:
      '<?xml version="1.0"?><x:worksheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><x:sheetData>' +
      '<x:row r="1"><x:c r="A1" t="str"><x:v>青石</x:v></x:c><x:c r="B1"><x:f>6*2</x:f><x:v>12</x:v></x:c></x:row>' +
      '</x:sheetData></x:worksheet>' }]), 'xlsx');
    expect(xlsx).toMatchObject({ ok: true, sections: [{ locator: { sheet: '预算表' }, text: '青石,12' }] });
    // Strict files: another URI, here as the default namespace; text that looks like a tag prefix stays put.
    const docx = await extractOffice(makeZip([
      { name: '[Content_Types].xml', data: '<Types/>' },
      { name: 'word/document.xml', data: '<document xmlns="http://purl.oclc.org/ooxml/wordprocessingml/main"><body><p><r><t>海蓝 x:val="1"</t></r></p></body></document>' },
    ]), 'docx');
    expect(docx).toMatchObject({ ok: true, sections: [{ text: '海蓝 x:val="1"' }] });
  });

  const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';

  it('follows namespace declarations below the root and leaves other namespaces alone', async () => {
    const result = await extractOffice(makeXlsx([{ name: '表', xml:
      `<q:worksheet xmlns:q="${MAIN}"><q:sheetData><y:row xmlns:y="${MAIN}" r="1"><y:c r="A1" t="str" note="a>b"><y:v><![CDATA[青<石]]></y:v></y:c>` +
      `<z:c xmlns:z="urn:other" r="B1" t="str"><z:v>别人的</z:v></z:c></y:row><!-- <q:row> --></q:sheetData></q:worksheet>` }]), 'xlsx');
    expect(result).toMatchObject({ ok: true, sections: [{ text: '青<石' }] });
    const docx = await extractOffice(makeZip([
      { name: '[Content_Types].xml', data: '<Types/>' },
      { name: 'word/document.xml', data: '<d:document xmlns:d="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><d:body><d:p><w:t xmlns:w="urn:other">别人的</w:t><d:r><d:t>海蓝</d:t></d:r></d:p></d:body></d:document>' },
    ]), 'docx');
    expect(docx).toMatchObject({ ok: true, sections: [{ text: '海蓝' }] });
  });

  it('XLSX: keeps gaps and out-of-order cells, and refuses columns Excel cannot have', async () => {
    const sheet = (rows: string) => makeXlsx([{ name: 'S', xml: `<worksheet xmlns="${MAIN}"><sheetData>${rows}</sheetData></worksheet>` }]);
    const cell = (ref: string, v: string) => `<c r="${ref}" t="str"><v>${v}</v></c>`;
    const ok = await extractOffice(sheet(`<row r="1">${cell('D1', 'd')}${cell('B1', 'b')}</row><row r="2"/><row r="3">${cell('A3', 'x,y')}${cell('C3', '')}</row>`), 'xlsx');
    expect(ok).toMatchObject({ ok: true, partial: false, sections: [{ text: ',b,,d\n"x,y"' }] });
    expect(await extractOffice(sheet(`<row r="1">${cell('XFD1', 'end')}</row>`), 'xlsx')).toMatchObject({ ok: true });
    expect(await extractOffice(sheet(`<row r="1">${cell('XFE1', 'no')}</row>`), 'xlsx')).toMatchObject({ ok: false, code: 'OFFICE_CORRUPT' });
    expect(await extractOffice(sheet(`<row r="1">${cell('ZZZZZZZ1', 'no')}</row>`), 'xlsx')).toMatchObject({ ok: false, code: 'OFFICE_CORRUPT' });
  });

  it('handles comments, CDATA and quoted ">" with the usual prefixes too, and an emptied duplicate cell', async () => {
    const result = await extractOffice(makeXlsx([{ name: '表', xml:
      `<worksheet xmlns="${MAIN}"><sheetData><!-- <row r="9"><c r="A9" t="str"><v>注释</v></c></row> -->` +
      `<row r="1"><c r="A1" t="str" note="a>b"><v><![CDATA[青<石&]]></v></c><c r="B1" t="str"><v>旧</v></c><c r="B1"/></row></sheetData></worksheet>` }]), 'xlsx');
    expect(result).toMatchObject({ ok: true, sections: [{ text: '青<石&' }] });
  });

  it('XLSX: many rows holding only a styled blank far right stay fast', async () => {
    const rows = Array.from({ length: 100_000 }, (_, i) => `<row r="${i + 1}"><c r="XFD${i + 1}" s="1"/></row>`).join('');
    const started = Date.now();
    expect(await extractOffice(makeXlsx([{ name: 'S', xml: `<worksheet xmlns="${MAIN}"><sheetData>${rows}</sheetData></worksheet>` }]), 'xlsx', { maxRatio: 100_000 }))
      .toMatchObject({ ok: true, partial: false, sections: [{ text: '' }] });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('XLSX: a sparse sheet and a long repeated text stop at the limit instead of filling memory', async () => {
    const sparse = Array.from({ length: 20_000 }, (_, i) => `<row r="${i + 1}"><c r="XFD${i + 1}" t="str"><v>x</v></c></row>`).join('');
    const long = '字'.repeat(200_000);
    const repeated = Array.from({ length: 5_000 }, (_, i) => `<row r="${i + 1}"><c r="A${i + 1}" t="s"><v>0</v></c><c r="B${i + 1}" t="s"><v>0</v></c></row>`).join('');
    const wrap = (rows: string) => `<worksheet xmlns="${MAIN}"><sheetData>${rows}</sheetData></worksheet>`;
    for (const file of [makeXlsx([{ name: 'S', xml: wrap(sparse) }]), makeXlsx([{ name: 'S', xml: wrap(repeated) }], { sharedStrings: `<sst xmlns="${MAIN}"><si><t>${long}</t></si></sst>` })]) {
      const result = await extractOffice(file, 'xlsx', { maxTextBytes: 100_000, maxRatio: 100_000 });
      expect(result).toMatchObject({ ok: true, partial: true, partialReason: 'text' });
      if (result.ok) expect(Buffer.byteLength(result.sections[0]!.text, 'utf8')).toBeLessThan(100_100);
    }
  });

  it('long documents without tables and long inner blanks stay fast', async () => {
    const body = Array.from({ length: 30_000 }, (_, i) => `<w:p><w:r><w:t>第${i}段</w:t></w:r></w:p>`).join('');
    const blanks = `<w:p><w:r><w:t>甲${' '.repeat(400_000)}乙</w:t></w:r></w:p>`;
    const started = Date.now();
    expect(await extractOffice(makeDocxXml(body), 'docx', { maxRatio: 100_000 })).toMatchObject({ ok: true, partial: false });
    expect(await extractOffice(makeDocxXml(blanks), 'docx', { maxTextBytes: 400_002, maxRatio: 100_000 })).toMatchObject({ ok: true, partial: true });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('PPTX: slides follow presentation order and include speaker notes after the notes marker', async () => {
    const pptx = makePptx(
      [
        { paragraphs: ['第一张', ['开场', '词']], notes: ['讲师备注 机密', '第二行备注'] },
        { paragraphs: ['第二张'] },
        { paragraphs: ['第三张'], notes: ['最后一页备注'] },
      ],
      [2, 1, 3]
    );
    const result = await extractOffice(pptx, 'pptx');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.sections).toEqual([
      { locator: { slide: 1 }, text: '第二张' },
      {
        locator: { slide: 2 },
        text: `第一张\n开场词\n${OFFICE_NOTES_MARKER}\n讲师备注 机密\n第二行备注`,
      },
      {
        locator: { slide: 3 },
        text: `第三张\n${OFFICE_NOTES_MARKER}\n最后一页备注`,
      },
    ]);
  });

  it('PPTX: sample fixture without notes keeps slide locators', async () => {
    const result = await extractOffice(samplePptx(), 'pptx');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.sections.map((section) => section.locator)).toEqual([{ slide: 1 }, { slide: 2 }]);
    expect(result.sections[0].text).toContain('第一张');
  });

  it('legacy .doc / .xls / .ppt are not accepted and each locale explains why', async () => {
    expect(supported('old.doc')).toBe(false);
    expect(supported('old.xls')).toBe(false);
    expect(supported('old.ppt')).toBe(false);
    expect(supported('new.docx')).toBe(true);
    expect(supported('new.xlsx')).toBe(true);
    expect(supported('new.pptx')).toBe(true);
    for (const locale of [zhCN, zhTW, en, ja] as Array<Record<string, string>>) {
      const hint = locale['knowledge.legacyHint'];
      expect(typeof hint).toBe('string');
      expect(hint).toContain('.doc');
      expect(hint).toContain('.xls');
      expect(hint).toContain('.ppt');
      expect(hint).toContain('.docx');
    }
    await expect(extractOffice(makeDocx(['x']), 'doc')).resolves.toEqual({ ok: false, code: 'OFFICE_UNSUPPORTED' });
  });
});

describe('office extraction — untrusted files', () => {
  it('refuses encrypted entries with a fixed code and skip reason', async () => {
    const encrypted = makeZip([{ name: 'word/document.xml', data: '<w:document/>', encrypted: true }]);
    const result = await extractOffice(encrypted, 'docx');
    expect(result).toEqual({ ok: false, code: 'OFFICE_ENCRYPTED', message: 'Encrypted Office document' });

    const dir = await makeTemp();
    const file = await writeTemp(dir, 'locked.docx', encrypted);
    const error = await extract(file).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OfficeExtractError);
    expect(error).not.toBeInstanceOf(PdfExtractError);
    expect((error as OfficeExtractError).code).toBe('OFFICE_ENCRYPTED');
    expect((error as OfficeExtractError).skipReason).toBe('office-encrypted');
    expect((error as OfficeExtractError).message).toBe('Encrypted Office document');
  });

  it('rejects zero-byte files and empty archives', async () => {
    expect(await extractOffice(new Uint8Array(0), 'docx')).toEqual({ ok: false, code: 'OFFICE_CORRUPT' });
    const emptyZip = makeZip([]);
    const empty = await extractOffice(emptyZip, 'docx');
    expect(empty.ok).toBe(false);
    if (empty.ok) return;
    expect(empty.code).toBe('OFFICE_CORRUPT');
    expect(empty.message).toBe('Missing Office part');
  });

  it('rejects garbage, truncated archives and missing parts as OFFICE_CORRUPT', async () => {
    const garbage = await extractOffice(Buffer.from('not a zip at all'), 'xlsx');
    expect(garbage).toEqual({ ok: false, code: 'OFFICE_CORRUPT', message: 'Invalid Office zip' });

    const whole = sampleDocx();
    const truncated = await extractOffice(whole.subarray(0, whole.length - 12), 'docx');
    expect(truncated.ok).toBe(false);
    if (truncated.ok) return;
    expect(truncated.code).toBe('OFFICE_CORRUPT');

    const missing = await extractOffice(makeZip([{ name: 'a.txt', data: 'hi' }]), 'docx');
    expect(missing).toEqual({ ok: false, code: 'OFFICE_CORRUPT', message: 'Missing Office part' });

    const missingSheet = await extractOffice(
      makeXlsx([{ name: 'S', xml: '<worksheet><sheetData/></worksheet>' }], {
        relTargets: { '1': '../outside.xml' },
      }),
      'xlsx'
    );
    expect(missingSheet.ok).toBe(false);
    if (missingSheet.ok) return;
    expect(missingSheet.code).toBe('OFFICE_CORRUPT');
  });

  it('rejects abnormal entry names and duplicate names', async () => {
    for (const name of ['../evil.xml', '/abs.xml', 'word\\document.xml', 'C:word/document.xml', 'word/./x.xml', 'word//x.xml']) {
      const zip = makeZip([{ name, data: '<w:document/>' }]);
      const result = await extractOffice(zip, 'docx');
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.code).toBe('OFFICE_CORRUPT');
      expect(result.message).toBe('Invalid Office zip');
    }
    const duplicate = makeZip([
      { name: 'word/document.xml', data: '<w:document/>' },
      { name: 'word/document.xml', data: '<w:document/>' },
    ]);
    const result = await extractOffice(duplicate, 'docx');
    expect(result).toEqual({ ok: false, code: 'OFFICE_CORRUPT', message: 'Invalid Office zip' });
  });

  it('refuses relationship targets that escape the package folder', async () => {
    const escape = makeXlsx([{ name: 'S', xml: '<worksheet><sheetData/></worksheet>' }], {
      relTargets: { '1': '/xl/../../etc/passwd' },
    });
    const result = await extractOffice(escape, 'xlsx');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('OFFICE_CORRUPT');
  });

  it('never parses DOCTYPE / ENTITY and reports Invalid Office XML', async () => {
    const withDoctype = makeDocxXml(
      '<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///c:/windows/win.ini">]><w:document><w:body><w:p><w:r><w:t>&xxe;</w:t></w:r></w:p></w:body></w:document>'
    );
    const result = await extractOffice(withDoctype, 'docx');
    expect(result).toEqual({ ok: false, code: 'OFFICE_CORRUPT', message: 'Invalid Office XML' });

    const entityOnly = makeDocxXml('<w:document><!ENTITY xxe "boom"><w:body/></w:document>');
    const second = await extractOffice(entityOnly, 'docx');
    expect(second).toEqual({ ok: false, code: 'OFFICE_CORRUPT', message: 'Invalid Office XML' });

    // A DOCTYPE hidden inside sharedStrings is refused the same way.
    const shared = await extractOffice(
      makeXlsx([{ name: 'S', xml: '<worksheet><sheetData/></worksheet>' }], {
        sharedStrings: '<?xml version="1.0"?><!DOCTYPE sst><sst><si><t>x</t></si></sst>',
      }),
      'xlsx'
    );
    expect(shared).toEqual({ ok: false, code: 'OFFICE_CORRUPT', message: 'Invalid Office XML' });

    // Regular entities are still decoded (we never expand external ones).
    const escaped = await extractOffice(
      makeDocxXml('<w:document><w:body><w:p><w:r><w:t>A &amp; B &lt;C&gt; &#x4E2D;</w:t></w:r></w:p></w:body></w:document>'),
      'docx'
    );
    expect(escaped.ok).toBe(true);
    if (escaped.ok) expect(escaped.sections[0].text).toBe('A & B <C> 中');
  });

  it('rejects zip bombs: honest ratio, lying sizes and too many entries', async () => {
    // Honest header, 4 MiB of zeros -> tiny compressed size (ratio ~1000).
    const big = 'A'.repeat(4 * 1024 * 1024);
    const ratioBomb = makeZip([{ name: 'word/document.xml', data: big }]);
    const ratio = await extractOffice(ratioBomb, 'docx');
    expect(ratio).toEqual({ ok: false, code: 'OFFICE_TOO_LARGE', message: 'Document too large' });

    // Header lies about the size and inflate runs past the declared length.
    const liar = makeZip([{ name: 'word/document.xml', data: 'A'.repeat(200 * 1024), declaredSize: 100 }]);
    const lying = await extractOffice(liar, 'docx');
    expect(lying).toEqual({ ok: false, code: 'OFFICE_TOO_LARGE', message: 'Document too large' });

    // Declared total size over the archive budget.
    const declared = makeZip([
      { name: 'word/document.xml', data: '<w:document/>', declaredSize: 128 * 1024 * 1024 + 1 },
    ]);
    const tooBig = await extractOffice(declared, 'docx');
    expect(tooBig).toEqual({ ok: false, code: 'OFFICE_TOO_LARGE', message: 'Document too large' });

    // Too many entries (limit lowered through options, still capped by the default).
    const many = makeZip([
      { name: 'word/document.xml', data: '<w:document><w:body/></w:document>' },
      { name: 'word/a.xml', data: '<a/>' },
      { name: 'word/b.xml', data: '<b/>' },
      { name: 'word/c.xml', data: '<c/>' },
    ]);
    const entries = await extractOffice(many, 'docx', { maxEntries: 3 });
    expect(entries).toEqual({ ok: false, code: 'OFFICE_TOO_LARGE', message: 'Document too large' });

    // Rejects files bigger than maxBytes before spawning anything.
    const small = await extractOffice(sampleDocx(), 'docx', { maxBytes: 10 });
    expect(small).toEqual({ ok: false, code: 'OFFICE_TOO_LARGE' });
    expect(OFFICE_MAX_BYTES).toBe(50 * 1024 * 1024);
  });

  it('extract() maps a zip bomb to RangeError and a damaged Office file to OfficeExtractError', async () => {
    const dir = await makeTemp();
    const bomb = await writeTemp(
      dir,
      'bomb.docx',
      makeZip([{ name: 'word/document.xml', data: 'A'.repeat(4 * 1024 * 1024) }])
    );
    await expect(extract(bomb)).rejects.toThrow(RangeError);
    const broken = await writeTemp(dir, 'broken.xlsx', 'plain text named xlsx');
    const caught = await extract(broken).catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(OfficeExtractError);
    expect((caught as OfficeExtractError).skipReason).toBe('office-corrupt');
  });

  it('empty but valid Office files return one empty section (no throw)', async () => {
    const dir = await makeTemp();
    const file = await writeTemp(dir, 'empty.docx', makeDocx([]));
    expect(await extract(file)).toEqual([{ locator: { line: 1 }, text: '' }]);
    const result = await extractOffice(makeDocx([]), 'docx');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.sections).toEqual([{ locator: { line: 1 }, text: '' }]);
    expect(result.partial).toBe(false);
  });
});

describe('office extraction — limits, partial results and worker failures', () => {
  it('stops at maxSlides and marks the result partial', async () => {
    const pptx = makePptx([
      { paragraphs: ['一'] },
      { paragraphs: ['二'] },
      { paragraphs: ['三'] },
    ]);
    const result = await extractOffice(pptx, 'pptx', { maxSlides: 2 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.partial).toBe(true);
    expect(result.partialReason).toBe('slides');
    expect(result.sections.map((section) => section.locator)).toEqual([{ slide: 1 }, { slide: 2 }]);
    expect(result.sections[1].text).toBe(`二\n${OFFICE_PARTIAL_MARKER}`);
  });

  it('stops at maxSheets and marks the result partial', async () => {
    const rows = '<worksheet><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData></worksheet>';
    const xlsx = makeXlsx([
      { name: 'S1', xml: rows },
      { name: 'S2', xml: rows },
      { name: 'S3', xml: rows },
    ]);
    const result = await extractOffice(xlsx, 'xlsx', { maxSheets: 2 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.partial).toBe(true);
    expect(result.partialReason).toBe('sheets');
    expect(result.sections.map((section) => section.locator)).toEqual([{ sheet: 'S1' }, { sheet: 'S2' }]);
    expect(result.sections[1].text.endsWith(OFFICE_PARTIAL_MARKER)).toBe(true);
  });

  it('stops at maxTextBytes on a UTF-8 boundary and marks the result partial', async () => {
    const docx = makeDocx(['字'.repeat(500)]);
    const result = await extractOffice(docx, 'docx', { maxTextBytes: 150 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.partial).toBe(true);
    expect(result.partialReason).toBe('text');
    const text = result.sections.map((section) => section.text).join('');
    expect(text).toContain(OFFICE_PARTIAL_MARKER);
    expect(text).not.toContain('\uFFFD');
    expect(OFFICE_MAX_TEXT_BYTES).toBe(2 * 1024 * 1024);
  });

  it('times out on a silent worker and terminates it', async () => {
    const fake = fakeWorker();
    const result = await extractOffice(makeDocx(['hello']), 'docx', {
      timeoutMs: 60,
      spawn: () => fake.handle,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.partial).toBe(true);
    expect(result.partialReason).toBe('timeout');
    expect(result.sections).toEqual([{ locator: { line: 1 }, text: OFFICE_PARTIAL_MARKER }]);
    expect(fake.state.terminated).toBe(1);
    expect(fake.posted).toHaveLength(1);
    const posted = fake.posted[0].message as { type: string; data: Uint8Array };
    expect(posted.type).toBe('run');
    expect(posted.data.byteLength).toBeGreaterThan(0);
    expect(fake.posted[0].transfer).toHaveLength(1);
  });

  it('keeps finished sections when the worker dies, and reports OFFICE_CORRUPT when it dies empty', async () => {
    const partialFake = fakeWorker();
    const pending = extractOffice(makeDocx(['hello']), 'docx', {
      timeoutMs: 5000,
      spawn: () => partialFake.handle,
    });
    await Promise.resolve();
    partialFake.message({ type: 'section', locator: { slide: 4 }, text: '第四张' });
    partialFake.error(new Error('boom'));
    const partial = await pending;
    expect(partial.ok).toBe(true);
    if (!partial.ok) return;
    expect(partial.partial).toBe(true);
    expect(partial.partialReason).toBe('worker');
    expect(partial.sections).toEqual([{ locator: { slide: 4 }, text: `第四张\n${OFFICE_PARTIAL_MARKER}` }]);

    const emptyFake = fakeWorker();
    const emptyPending = extractOffice(makeDocx(['hello']), 'docx', {
      timeoutMs: 5000,
      spawn: () => emptyFake.handle,
    });
    await Promise.resolve();
    emptyFake.exit(1);
    expect(await emptyPending).toEqual({ ok: false, code: 'OFFICE_CORRUPT' });
  });

  it('sanitizes unknown error codes and messages from the worker', async () => {
    const fake = fakeWorker();
    const pending = extractOffice(makeDocx(['hello']), 'docx', {
      timeoutMs: 5000,
      spawn: () => fake.handle,
    });
    await Promise.resolve();
    fake.message({ type: 'error', code: 'WHATEVER', message: 'C:\\Users\\secret\\file.docx' });
    expect(await pending).toEqual({ ok: false, code: 'OFFICE_CORRUPT' });
  });

  it('passes whitelisted worker messages through and ignores junk messages', async () => {
    const fake = fakeWorker();
    const pending = extractOffice(makeDocx(['hello']), 'docx', {
      timeoutMs: 5000,
      spawn: () => fake.handle,
    });
    await Promise.resolve();
    fake.message(null);
    fake.message('junk');
    fake.message({ type: 'unknown' });
    fake.message({ type: 'error', code: 'OFFICE_ENCRYPTED', message: 'Encrypted Office document' });
    expect(await pending).toEqual({
      ok: false,
      code: 'OFFICE_ENCRYPTED',
      message: 'Encrypted Office document',
    });
  });

  it('returns OFFICE_CORRUPT when the worker cannot be spawned', async () => {
    const result = await extractOffice(makeDocx(['hello']), 'docx', {
      spawn: () => {
        throw new Error('spawn failed');
      },
    });
    expect(result).toEqual({ ok: false, code: 'OFFICE_CORRUPT' });
  });
});

describe('office extraction — knowledge index integration', () => {
  it('search hits point at the worksheet name and the slide number', async () => {
    const root = await makeTemp();
    const userData = await makeTemp();
    await writeFile(join(root, '报表.xlsx'), sampleXlsx());
    await writeFile(
      join(root, '讲稿.pptx'),
      makePptx([
        { paragraphs: ['季度报告'], notes: ['讲师备注 机密'] },
        { paragraphs: ['第二页 预算'] },
      ])
    );
    const index = createKnowledgeIndex({ userDataPath: userData });
    const sheetHits = await index.search([{ pe_id: 'p1', dir: root }], '预算', 10);
    const xlsxHit = sheetHits.hits.find((hit) => hit.relative_path === '报表.xlsx');
    expect(xlsxHit).toBeDefined();
    expect(xlsxHit?.locator).toEqual({ sheet: '预算表' });

    const notesHits = await index.search([{ pe_id: 'p1', dir: root }], '讲师备注', 10);
    const slideNoteHit = notesHits.hits.find((hit) => hit.relative_path === '讲稿.pptx');
    expect(slideNoteHit).toBeDefined();
    expect(slideNoteHit?.locator).toEqual({ slide: 1 });

    const slideHits = await index.search([{ pe_id: 'p1', dir: root }], '第二页', 10);
    expect(slideHits.hits[0]).toMatchObject({ relative_path: '讲稿.pptx', locator: { slide: 2 } });
  });

  it('index reports office-encrypted, office-corrupt and no-text reasons and skips legacy files', async () => {
    const root = await makeTemp();
    const userData = await makeTemp();
    await writeFile(join(root, 'locked.docx'), makeZip([{ name: 'word/document.xml', data: '<w:document/>', encrypted: true }]));
    await writeFile(join(root, 'broken.xlsx'), 'garbage');
    await writeFile(join(root, 'blank.docx'), makeDocx([]));
    await writeFile(join(root, 'legacy.doc'), Buffer.from([0xd0, 0xcf, 0x11, 0xe0]));
    const index = createKnowledgeIndex({ userDataPath: userData });
    const result = await index.search([{ pe_id: 'p1', dir: root }], 'anything', 10);
    expect(result.hits).toEqual([]);
    expect(
      (result.skipped ?? [])
        .map((skip) => [skip.relative_path, skip.reason])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0])))
    ).toEqual([
      ['blank.docx', 'no-text'],
      ['broken.xlsx', 'office-corrupt'],
      ['locked.docx', 'office-encrypted'],
    ]);
  });

  it('extract() routes Office files through the same extraction', async () => {
    const dir = await makeTemp();
    const docx = await writeTemp(dir, 'rich.docx', makeRichDocx());
    expect(await extract(docx)).toEqual([{ locator: { line: 1 }, text: RICH_DOCX_TEXT }]);
  });
});

function makeDocxXml(xml: string): Buffer {
  return makeZip([{ name: 'word/document.xml', data: xml }]);
}
