import { makeZip, xmlEscape, type ZipEntryInput } from '../knowledge/fixtures';

/** Test-only builders for small OOXML workbooks / decks used by revision diff tests. */

function columnName(index: number): string {
  let name = '';
  let n = index;
  do {
    name = String.fromCharCode(65 + (n % 26)) + name;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return name;
}

/** Workbook where every cell is an inline string: rows are arrays of cell texts. */
export function makeXlsx(sheets: Array<{ name: string; rows: string[][] }>): Buffer {
  const entries: ZipEntryInput[] = [];
  entries.push({
    name: 'xl/workbook.xml',
    data:
      '<?xml version="1.0"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>' +
      sheets
        .map((sheet, index) => `<sheet name="${xmlEscape(sheet.name)}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`)
        .join('') +
      '</sheets></workbook>',
  });
  entries.push({
    name: 'xl/_rels/workbook.xml.rels',
    data:
      '<?xml version="1.0"?><Relationships>' +
      sheets
        .map((_, index) => `<Relationship Id="rId${index + 1}" Type="worksheet" Target="worksheets/sheet${index + 1}.xml"/>`)
        .join('') +
      '</Relationships>',
  });
  sheets.forEach((sheet, sheetIndex) => {
    const rows = sheet.rows
      .map(
        (row, rowIndex) =>
          `<row r="${rowIndex + 1}">` +
          row
            .map(
              (cell, cellIndex) =>
                `<c r="${columnName(cellIndex)}${rowIndex + 1}" t="inlineStr"><is><t>${xmlEscape(cell)}</t></is></c>`
            )
            .join('') +
          '</row>'
      )
      .join('');
    entries.push({
      name: `xl/worksheets/sheet${sheetIndex + 1}.xml`,
      data: `<?xml version="1.0"?><worksheet><sheetData>${rows}</sheetData></worksheet>`,
    });
  });
  return makeZip(entries);
}

/** Deck where each slide is a list of single-run paragraphs. */
export function makePptx(slides: string[][]): Buffer {
  const entries: ZipEntryInput[] = [];
  slides.forEach((paragraphs, index) => {
    const body = paragraphs
      .map((paragraph) => `<a:p><a:r><a:t>${xmlEscape(paragraph)}</a:t></a:r></a:p>`)
      .join('');
    entries.push({
      name: `ppt/slides/slide${index + 1}.xml`,
      data: `<?xml version="1.0"?><p:sld><p:cSld><p:spTree>${body}</p:spTree></p:cSld></p:sld>`,
    });
  });
  entries.push({
    name: 'ppt/presentation.xml',
    data:
      '<?xml version="1.0"?><p:presentation xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst>' +
      slides.map((_, index) => `<p:sldId id="${256 + index}" r:id="rId${index + 1}"/>`).join('') +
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
