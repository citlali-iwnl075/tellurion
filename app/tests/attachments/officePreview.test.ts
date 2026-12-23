import { describe, expect, it } from 'vitest';
import {
  MAX_OFFICE_BYTES,
  MAX_ZIP_ENTRIES,
  extractOfficeBuffer,
  extractOfficeStructured,
} from '../../src/main/knowledge/extract';
import {
  checkOfficePreview,
  normalizeOfficeExt,
} from '../../src/main/attachments/officePreview';
import { MAX_ATTACHMENT_BYTES } from '../../src/main/attachments/limits';
import { MAX_PREVIEW_BYTES } from '../../src/main/attachments/preview';
import { OFFICE_PREVIEW_MAX_ROWS } from '../../src/shared/attachments/officePreview';
import {
  DOCX_TEXT,
  XLSX_SHEET1_TEXT,
  XLSX_SHEET2_TEXT,
  makeZip,
  sampleDocx,
  samplePptx,
  sampleXlsx,
} from '../knowledge/fixtures';

describe('officePreview.ts — Office preview check (S155 / S155b)', () => {
  it('extracts docx text with the document locator', () => {
    expect(checkOfficePreview('docx', sampleDocx())).toEqual({
      ok: true,
      data: { ext: 'docx', sections: [{ locator: { line: 1 }, text: DOCX_TEXT }] },
    });
  });

  it('extracts xlsx sheets as structured rows with sheet locators (first row = header)', () => {
    expect(checkOfficePreview('xlsx', sampleXlsx())).toEqual({
      ok: true,
      data: {
        ext: 'xlsx',
        sections: [
          {
            locator: { sheet: '预算表' },
            rows: [
              ['预算', '128', '备注'],
              [' Hello World', '', 'TRUE', 'a,b'],
              ['', '3.5', '', 'A & B <1>'],
            ],
            truncated: false,
          },
          { locator: { sheet: 'Summary' }, rows: [['42']], truncated: false },
        ],
      },
    });
  });

  it('caps xlsx rows at OFFICE_PREVIEW_MAX_ROWS (header row included) and marks truncated', () => {
    const build = (sheetRows: number) =>
      makeZip([
        {
          name: 'xl/workbook.xml',
          data: '<?xml version="1.0"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="长表" sheetId="1" r:id="rId1"/></sheets></workbook>',
        },
        {
          name: 'xl/_rels/workbook.xml.rels',
          data: '<?xml version="1.0"?><Relationships><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
        },
        {
          name: 'xl/worksheets/sheet1.xml',
          data:
            '<?xml version="1.0"?><worksheet><sheetData>' +
            '<row r="1"><c r="A1" t="inlineStr"><is><t>序号</t></is></c><c r="B1" t="inlineStr"><is><t>备注</t></is></c></row>' +
            Array.from(
              { length: sheetRows - 1 },
              (_, i) =>
                `<row r="${i + 2}"><c r="A${i + 2}"><v>${i + 1}</v></c><c r="B${i + 2}" t="inlineStr"><is><t>含,逗号</t></is></c></row>`,
            ).join('') +
            '</sheetData></worksheet>',
        },
      ]);
    const sectionOf = (sheetRows: number) => {
      const res = checkOfficePreview('xlsx', build(sheetRows));
      expect(res.ok).toBe(true);
      if (!res.ok) throw new Error('expected ok');
      const section = res.data.sections[0];
      if (!('rows' in section)) throw new Error('expected structured sheet rows');
      return section;
    };

    const exact = sectionOf(OFFICE_PREVIEW_MAX_ROWS);
    expect(exact.rows).toHaveLength(OFFICE_PREVIEW_MAX_ROWS);
    expect(exact.truncated).toBe(false);

    const over = sectionOf(OFFICE_PREVIEW_MAX_ROWS + 25);
    expect(over.rows).toHaveLength(OFFICE_PREVIEW_MAX_ROWS);
    expect(over.truncated).toBe(true);
    expect(over.rows[0]).toEqual(['序号', '备注']);
    expect(over.rows[1]).toEqual(['1', '含,逗号']);
    expect(over.rows[OFFICE_PREVIEW_MAX_ROWS - 1]).toEqual([String(OFFICE_PREVIEW_MAX_ROWS - 1), '含,逗号']);
  });

  it('returns an empty row list for an xlsx sheet without cells', () => {
    const buffer = makeZip([
      {
        name: 'xl/workbook.xml',
        data: '<?xml version="1.0"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="空表" sheetId="1" r:id="rId1"/></sheets></workbook>',
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        data: '<?xml version="1.0"?><Relationships><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
      },
      {
        name: 'xl/worksheets/sheet1.xml',
        data: '<?xml version="1.0"?><worksheet><sheetData></sheetData></worksheet>',
      },
    ]);
    expect(checkOfficePreview('xlsx', buffer)).toEqual({
      ok: true,
      data: { ext: 'xlsx', sections: [{ locator: { sheet: '空表' }, rows: [], truncated: false }] },
    });
  });

  it('extracts pptx slides in presentation order with 1-based slide locators', () => {
    expect(checkOfficePreview('pptx', samplePptx())).toEqual({
      ok: true,
      data: {
        ext: 'pptx',
        sections: [
          { locator: { slide: 1 }, text: '第一张 开场' },
          { locator: { slide: 2 }, text: '第二张 议程\n第二段 合并 run' },
        ],
      },
    });
    expect(checkOfficePreview('pptx', samplePptx([2, 1]))).toEqual({
      ok: true,
      data: {
        ext: 'pptx',
        sections: [
          { locator: { slide: 1 }, text: '第二张 议程\n第二段 合并 run' },
          { locator: { slide: 2 }, text: '第一张 开场' },
        ],
      },
    });
  });

  it('accepts an upper-case or dotted extension, and Buffer or a Uint8Array view with an offset', () => {
    expect(normalizeOfficeExt('.DOCX')).toBe('docx');
    expect(normalizeOfficeExt('XLSX')).toBe('xlsx');
    expect(normalizeOfficeExt('pptx')).toBe('pptx');
    for (const bad of ['html', 'pdf', 'doc', 'txt', '', '   ', '.', null, 1, undefined]) {
      expect(normalizeOfficeExt(bad)).toBeNull();
    }

    const docx = sampleDocx();
    const padded = Buffer.concat([Buffer.from([1, 2, 3, 4]), docx, Buffer.from([9])]);
    const view = new Uint8Array(padded.buffer, padded.byteOffset + 4, docx.length);
    expect(checkOfficePreview('DOCX', view)).toEqual({
      ok: true,
      data: { ext: 'docx', sections: [{ locator: { line: 1 }, text: DOCX_TEXT }] },
    });
  });

  it('rejects non-office extensions and non-bytes / empty / oversized input', () => {
    const docx = sampleDocx();
    for (const ext of ['html', 'htm', 'pdf', 'doc', 'txt', '', null, undefined, 7]) {
      expect(checkOfficePreview(ext, docx)).toEqual({ ok: false, code: 'NOT_PREVIEW' });
    }
    for (const raw of ['text', 12, null, undefined, {}, [1, 2, 3], new Uint8Array(0)]) {
      expect(checkOfficePreview('docx', raw)).toEqual({ ok: false, code: 'NOT_PREVIEW' });
    }
    expect(MAX_PREVIEW_BYTES).toBe(MAX_ATTACHMENT_BYTES);
    const tooBig = new Uint8Array(MAX_PREVIEW_BYTES + 1);
    expect(checkOfficePreview('docx', tooBig)).toEqual({ ok: false, code: 'NOT_PREVIEW' });
  });

  it('collapses corrupt containers, missing parts, non-OOXML xml and zip bombs to NOT_PREVIEW', () => {
    expect(checkOfficePreview('docx', Buffer.from('plain text pretending to be docx'))).toEqual({
      ok: false,
      code: 'NOT_PREVIEW',
    });
    // zip without the part docx needs
    expect(
      checkOfficePreview('docx', makeZip([{ name: 'word/other.xml', data: '<w:document/>' }])),
    ).toEqual({ ok: false, code: 'NOT_PREVIEW' });
    // DOCTYPE is refused by the linear XML scanner
    expect(
      checkOfficePreview(
        'docx',
        makeZip([
          {
            name: 'word/document.xml',
            data: '<!DOCTYPE x [<!ENTITY a "b">]><w:document><w:body><w:p><w:r><w:t>x</w:t></w:r></w:p></w:body></w:document>',
          },
        ]),
      ),
    ).toEqual({ ok: false, code: 'NOT_PREVIEW' });
    // zip bomb: declared uncompressed size above the 128 MiB Office cap
    expect(
      checkOfficePreview(
        'docx',
        makeZip([{ name: 'word/document.xml', data: '<w:document/>', declaredSize: MAX_OFFICE_BYTES + 1 }]),
      ),
    ).toEqual({ ok: false, code: 'NOT_PREVIEW' });
    // a valid xlsx read as pptx (wrong extension for the container)
    expect(checkOfficePreview('pptx', sampleXlsx())).toEqual({ ok: false, code: 'NOT_PREVIEW' });
  });

  it('does not pass through extra fields: text sections carry locator/text, xlsx sections locator/rows/truncated', () => {
    const res = checkOfficePreview('docx', sampleDocx());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    for (const section of res.data.sections) {
      expect(Object.keys(section).sort()).toEqual(['locator', 'text']);
      expect(Object.keys(section.locator)).toEqual(['line']);
    }
    const sheetRes = checkOfficePreview('xlsx', sampleXlsx());
    expect(sheetRes.ok).toBe(true);
    if (!sheetRes.ok) return;
    for (const section of sheetRes.data.sections) {
      expect(Object.keys(section).sort()).toEqual(['locator', 'rows', 'truncated']);
      expect(Object.keys(section.locator)).toEqual(['sheet']);
    }
    expect(MAX_ZIP_ENTRIES).toBeGreaterThan(0);
  });

  it('extractOfficeBuffer keeps CSV text for knowledge; extractOfficeStructured returns xlsx rows and text otherwise', () => {
    expect(extractOfficeBuffer(sampleDocx(), '.docx')).toEqual([
      { locator: { line: 1 }, text: DOCX_TEXT },
    ]);
    expect(extractOfficeBuffer(sampleXlsx(), 'xlsx')).toEqual([
      { locator: { sheet: '预算表' }, text: XLSX_SHEET1_TEXT },
      { locator: { sheet: 'Summary' }, text: XLSX_SHEET2_TEXT },
    ]);
    expect(() => extractOfficeBuffer(sampleDocx(), 'html')).toThrow('Unsupported file');
    expect(() => extractOfficeBuffer(sampleDocx(), 'docx', { maxBytes: 10 })).toThrow('Document too large');
    expect(extractOfficeBuffer(sampleDocx(), 'docx', { maxBytes: sampleDocx().length })).toHaveLength(1);

    expect(extractOfficeStructured(sampleXlsx(), 'xlsx')).toEqual([
      {
        locator: { sheet: '预算表' },
        rows: [
          ['预算', '128', '备注'],
          [' Hello World', '', 'TRUE', 'a,b'],
          ['', '3.5', '', 'A & B <1>'],
        ],
      },
      { locator: { sheet: 'Summary' }, rows: [['42']] },
    ]);
    expect(extractOfficeStructured(sampleDocx(), '.docx')).toEqual([
      { locator: { line: 1 }, text: DOCX_TEXT },
    ]);
    expect(extractOfficeStructured(samplePptx(), 'pptx')).toEqual([
      { locator: { slide: 1 }, text: '第一张 开场' },
      { locator: { slide: 2 }, text: '第二张 议程\n第二段 合并 run' },
    ]);
    expect(() => extractOfficeStructured(sampleDocx(), 'html')).toThrow('Unsupported file');
    expect(() => extractOfficeStructured(sampleDocx(), 'docx', { maxBytes: 10 })).toThrow('Document too large');
  });
});
