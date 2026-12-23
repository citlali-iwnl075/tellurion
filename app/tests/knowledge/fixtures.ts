import { deflateRawSync } from 'node:zlib';

/** Test-only helpers to build small OOXML (zip) fixtures without extra packages. */

export interface ZipEntryInput {
  name: string;
  data: string | Buffer;
  /** Store uncompressed (method 0) instead of deflate. */
  store?: boolean;
  /** Lie about the uncompressed size in the headers (zip-bomb tests). */
  declaredSize?: number;
  /** Set general purpose flag bit 0 (traditional encryption) on both headers. */
  encrypted?: boolean;
}

export function makeZip(entries: ZipEntryInput[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const raw = typeof entry.data === 'string' ? Buffer.from(entry.data, 'utf8') : entry.data;
    const method = entry.store ? 0 : 8;
    const payload = entry.store ? raw : deflateRawSync(raw);
    const uncompressedSize = entry.declaredSize ?? raw.length;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    if (entry.encrypted) local.writeUInt16LE(0x1, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(uncompressedSize, 22);
    local.writeUInt16LE(name.length, 26);
    localParts.push(local, name, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    if (entry.encrypted) central.writeUInt16LE(0x1, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(uncompressedSize, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, name);

    offset += local.length + name.length + payload.length;
  }
  const central = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(central.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, central, eocd]);
}

export function xmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** Paragraphs may be one string (single run) or several runs joined together. */
export function makeDocx(paragraphs: Array<string | string[]>): Buffer {
  const body = paragraphs
    .map((paragraph) => {
      const runs = (Array.isArray(paragraph) ? paragraph : [paragraph])
        .map((text) => `<w:r><w:t xml:space="preserve">${xmlEscape(text)}</w:t></w:r>`)
        .join('');
      return `<w:p>${runs}</w:p>`;
    })
    .join('');
  return makeZip([
    {
      name: 'word/document.xml',
      data:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
        `<w:body>${body}</w:body></w:document>`,
    },
  ]);
}

export const sampleDocx = (): Buffer =>
  makeDocx(['第一段 预算 白皮书', ['第二段 ', '拆成两个 run & <标签>'], '第三段']);

export const DOCX_TEXT = '第一段 预算 白皮书\n第二段 拆成两个 run & <标签>\n第三段';

/** Two-sheet workbook: 预算表 (shared string, inline string, bool, quoted CSV) and Summary. */
export const sampleXlsx = (): Buffer =>
  makeZip([
    {
      name: 'xl/workbook.xml',
      data:
        '<?xml version="1.0"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>' +
        '<sheet name="预算表" sheetId="1" r:id="rId1"/>' +
        '<sheet name="Summary" sheetId="2" r:id="rId2"/>' +
        '</sheets></workbook>',
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data:
        '<?xml version="1.0"?><Relationships>' +
        '<Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/>' +
        '<Relationship Id="rId2" Type="worksheet" Target="/xl/worksheets/sheet2.xml"/>' +
        '</Relationships>',
    },
    {
      name: 'xl/sharedStrings.xml',
      data:
        '<?xml version="1.0"?><sst>' +
        '<si><t>预算</t></si>' +
        '<si><r><t xml:space="preserve"> Hello </t></r><r><t>World</t></r></si>' +
        '<si><t>A &amp; B &lt;1&gt;</t></si>' +
        '</sst>',
    },
    {
      name: 'xl/worksheets/sheet1.xml',
      data:
        '<?xml version="1.0"?><worksheet><sheetData>' +
        '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1"><v>128</v></c><c r="C1" t="inlineStr"><is><t>备注</t></is></c></row>' +
        '<row r="2"><c r="A2" t="s"><v>1</v></c><c r="C2" t="b"><v>1</v></c><c r="D2" t="str"><v>a,b</v></c></row>' +
        '<row r="3"></row>' +
        '<row r="4"><c r="B4"><v>3.5</v></c><c r="D4" t="s"><v>2</v></c></row>' +
        '</sheetData></worksheet>',
    },
    {
      name: 'xl/worksheets/sheet2.xml',
      data: '<?xml version="1.0"?><worksheet><sheetData><row r="1"><c r="A1"><v>42</v></c></row></sheetData></worksheet>',
    },
  ]);

export const XLSX_SHEET1_TEXT = '预算,128,备注\n Hello World,,TRUE,"a,b"\n,3.5,,A & B <1>';
export const XLSX_SHEET2_TEXT = '42';

export const samplePptx = (order: number[] = [1, 2]): Buffer => {
  const slides: Array<Array<string | string[]>> = [
    ['第一张 开场'],
    ['第二张 议程', ['第二段 ', '合并 run']],
  ];
  const entries: ZipEntryInput[] = [];
  slides.forEach((paragraphs, index) => {
    const n = index + 1;
    const body = paragraphs
      .map((paragraph) => {
        const runs = (Array.isArray(paragraph) ? paragraph : [paragraph])
          .map((text) => `<a:r><a:t>${xmlEscape(text)}</a:t></a:r>`)
          .join('');
        return `<a:p>${runs}</a:p>`;
      })
      .join('');
    entries.push({
      name: `ppt/slides/slide${n}.xml`,
      data: `<?xml version="1.0"?><p:sld><p:cSld><p:spTree>${body}</p:spTree></p:cSld></p:sld>`,
    });
  });
  entries.push({
    name: 'ppt/presentation.xml',
    data:
      '<?xml version="1.0"?><p:presentation xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst>' +
      order.map((n) => `<p:sldId id="${255 + n}" r:id="rId${n}"/>`).join('') +
      '</p:sldIdLst></p:presentation>',
  });
  entries.push({
    name: 'ppt/_rels/presentation.xml.rels',
    data:
      '<?xml version="1.0"?><Relationships>' +
      slides
        .map((_, index) => `<Relationship Id="rId${index + 1}" Type="slide" Target="slides/slide${index + 1}.xml"/>`)
        .join('') +
      '</Relationships>',
  });
  return makeZip(entries);
};

/** S433: general PPTX builder with optional per-slide notes and a custom slide order. */
export function makePptx(
  slides: Array<{ paragraphs: Array<string | string[]>; notes?: string[] }>,
  order?: number[]
): Buffer {
  const entries: ZipEntryInput[] = [];
  slides.forEach((slide, index) => {
    const n = index + 1;
    const body = slide.paragraphs
      .map((paragraph) => {
        const runs = (Array.isArray(paragraph) ? paragraph : [paragraph])
          .map((text) => `<a:r><a:t>${xmlEscape(text)}</a:t></a:r>`)
          .join('');
        return `<a:p>${runs}</a:p>`;
      })
      .join('');
    entries.push({
      name: `ppt/slides/slide${n}.xml`,
      data: `<?xml version="1.0"?><p:sld><p:cSld><p:spTree>${body}</p:spTree></p:cSld></p:sld>`,
    });
    if (slide.notes && slide.notes.length > 0) {
      entries.push({
        name: `ppt/slides/_rels/slide${n}.xml.rels`,
        data:
          '<?xml version="1.0"?><Relationships>' +
          `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide${n}.xml"/>` +
          '</Relationships>',
      });
      const notesBody = slide.notes
        .map((text) => `<a:p><a:r><a:t>${xmlEscape(text)}</a:t></a:r></a:p>`)
        .join('');
      entries.push({
        name: `ppt/notesSlides/notesSlide${n}.xml`,
        data:
          '<?xml version="1.0"?><p:notes><p:cSld><p:spTree>' +
          notesBody +
          '<a:p><a:fld type="slidenum"><a:t>99</a:t></a:fld></a:p>' +
          '</p:spTree></p:cSld></p:notes>',
      });
    }
  });
  const finalOrder = order ?? slides.map((_, index) => index + 1);
  entries.push({
    name: 'ppt/presentation.xml',
    data:
      '<?xml version="1.0"?><p:presentation xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst>' +
      finalOrder.map((n) => `<p:sldId id="${255 + n}" r:id="rId${n}"/>`).join('') +
      '</p:sldIdLst></p:presentation>',
  });
  entries.push({
    name: 'ppt/_rels/presentation.xml.rels',
    data:
      '<?xml version="1.0"?><Relationships>' +
      slides
        .map((_, index) => `<Relationship Id="rId${index + 1}" Type="slide" Target="slides/slide${index + 1}.xml"/>`)
        .join('') +
      '</Relationships>',
  });
  return makeZip(entries);
}

/** S433: generic workbook builder for multi-sheet / formula / escaping tests. */
export function makeXlsx(
  sheets: Array<{ name: string; xml: string }>,
  options: { sharedStrings?: string; relTargets?: Record<string, string> } = {}
): Buffer {
  const entries: ZipEntryInput[] = [];
  const rels = sheets
    .map(
      (_, index) =>
        `<Relationship Id="rId${index + 1}" Type="worksheet" Target="${options.relTargets?.[String(index + 1)] ?? `worksheets/sheet${index + 1}.xml`}"/>`
    )
    .join('');
  entries.push({
    name: 'xl/workbook.xml',
    data:
      '<?xml version="1.0"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>' +
      sheets.map((sheet, index) => `<sheet name="${xmlEscape(sheet.name)}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`).join('') +
      '</sheets></workbook>',
  });
  entries.push({
    name: 'xl/_rels/workbook.xml.rels',
    data: `<?xml version="1.0"?><Relationships>${rels}</Relationships>`,
  });
  if (options.sharedStrings !== undefined) {
    entries.push({ name: 'xl/sharedStrings.xml', data: options.sharedStrings });
  }
  sheets.forEach((sheet, index) => {
    entries.push({ name: `xl/worksheets/sheet${index + 1}.xml`, data: sheet.xml });
  });
  return makeZip(entries);
}

/** S433: a DOCX with a heading (style), an outline-level heading, a title paragraph and a table. */
export function makeRichDocx(): Buffer {
  const xml =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
    '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>第一章 总则</w:t></w:r></w:p>' +
    '<w:p><w:r><w:t>正文段落 &amp; 细节</w:t></w:r></w:p>' +
    '<w:p><w:pPr><w:outlineLvl w:val="1"/></w:pPr><w:r><w:t>小节</w:t></w:r></w:p>' +
    '<w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>文件标题</w:t></w:r></w:p>' +
    '<w:tbl>' +
    '<w:tr><w:tc><w:p><w:r><w:t>姓名</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>分数</w:t></w:r></w:p></w:tc></w:tr>' +
    '<w:tr><w:tc><w:p><w:r><w:t>A</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>90 分</w:t></w:r></w:p></w:tc><w:tc><w:p/></w:tc></w:tr>' +
    '</w:tbl>' +
    '<w:p><w:r><w:t>结尾</w:t></w:r></w:p>' +
    '</w:body></w:document>';
  return makeZip([{ name: 'word/document.xml', data: xml }]);
}

export const RICH_DOCX_TEXT =
  '# 第一章 总则\n正文段落 & 细节\n## 小节\n# 文件标题\n姓名 | 分数\nA | 90 分\n结尾';
