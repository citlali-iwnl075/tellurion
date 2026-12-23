// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { extract } from '../../src/main/knowledge/extract';
import { makeZip } from './fixtures';

const created: string[] = [];

async function makeTemp(): Promise<string> {
  const dir = await fsp.mkdtemp(join(tmpdir(), 'tellurion-kxml-'));
  created.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of created.splice(0)) {
    await fsp
      .rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
      .catch((): undefined => undefined);
  }
});

const UNCLOSED = 200_000;

async function measure(file: string): Promise<{ ms: number; outcome: 'empty' | 'invalid-xml' | string }> {
  const start = performance.now();
  try {
    const sections = await extract(file);
    const ms = performance.now() - start;
    const empty = sections.every((section) => section.text === '');
    return { ms, outcome: empty ? 'empty' : `text:${sections.map((section) => section.text.length).join(',')}` };
  } catch (error) {
    const ms = performance.now() - start;
    const message = error instanceof Error ? error.message : String(error);
    return { ms, outcome: /Invalid Office XML/.test(message) ? 'invalid-xml' : `error:${message}` };
  }
}

function expectFastPathological(result: { ms: number; outcome: string }): void {
  expect(['empty', 'invalid-xml']).toContain(result.outcome);
  expect(result.ms).toBeLessThan(1000);
}

describe('linear XML element scanner', () => {
  it('does not mis-match <w:p> against <w:pPr> or <w:t> against <w:tab>', async () => {
    const dir = await makeTemp();
    const file = join(dir, 'boundaries.docx');
    const xml =
      '<w:document><w:body>' +
      '<w:p><w:pPr><w:tabs><w:tab w:val="left"/></w:tabs></w:pPr><w:r><w:t>第一段</w:t></w:r></w:p>' +
      '<w:p><w:r><w:t>A</w:t><w:tab/><w:t>B</w:t></w:r></w:p>' +
      '</w:body></w:document>';
    await fsp.writeFile(file, makeZip([{ name: 'word/document.xml', data: xml }]));
    expect(await extract(file)).toEqual([{ locator: { line: 1 }, text: '第一段\nAB' }]);
  });

  it('still supports self-closing <si/> and <c r="C1"/> in xlsx', async () => {
    const dir = await makeTemp();
    const file = join(dir, 'selfclosing.xlsx');
    await fsp.writeFile(
      file,
      makeZip([
        {
          name: 'xl/workbook.xml',
          data: '<?xml version="1.0"?><workbook><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>',
        },
        {
          name: 'xl/_rels/workbook.xml.rels',
          data: '<?xml version="1.0"?><Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
        },
        {
          name: 'xl/sharedStrings.xml',
          data: '<?xml version="1.0"?><sst><si><t>x</t></si><si/></sst>',
        },
        {
          name: 'xl/worksheets/sheet1.xml',
          data:
            '<?xml version="1.0"?><worksheet><sheetData><row r="1">' +
            '<c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1"/><c r="D1"><v>7</v></c>' +
            '</row></sheetData></worksheet>',
        },
      ])
    );
    expect(await extract(file)).toEqual([{ locator: { sheet: 'S' }, text: 'x,,,7' }]);
  });

  it('finishes fast on a docx with 200k unclosed <w:p> tags', async () => {
    const dir = await makeTemp();
    const file = join(dir, 'unclosed-p.docx');
    const xml = '<w:document><w:body>' + '<w:p>'.repeat(UNCLOSED) + '</w:body></w:document>';
    await fsp.writeFile(file, makeZip([{ name: 'word/document.xml', data: xml }]));
    expectFastPathological(await measure(file));
  });

  it('finishes fast on an xlsx sheet with 200k unclosed <row> tags', async () => {
    const dir = await makeTemp();
    const file = join(dir, 'unclosed-row.xlsx');
    await fsp.writeFile(
      file,
      makeZip([
        {
          name: 'xl/workbook.xml',
          data: '<?xml version="1.0"?><workbook><sheets><sheet name="恶意" sheetId="1" r:id="rId1"/></sheets></workbook>',
        },
        {
          name: 'xl/_rels/workbook.xml.rels',
          data: '<?xml version="1.0"?><Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
        },
        {
          name: 'xl/worksheets/sheet1.xml',
          data: '<?xml version="1.0"?><worksheet><sheetData>' + '<row>'.repeat(UNCLOSED) + '</sheetData></worksheet>',
        },
      ])
    );
    expectFastPathological(await measure(file));
  });

  it('finishes fast on sharedStrings with 200k unclosed <si> tags', async () => {
    const dir = await makeTemp();
    const file = join(dir, 'unclosed-si.xlsx');
    await fsp.writeFile(
      file,
      makeZip([
        {
          name: 'xl/workbook.xml',
          data: '<?xml version="1.0"?><workbook><sheets><sheet name="恶意" sheetId="1" r:id="rId1"/></sheets></workbook>',
        },
        {
          name: 'xl/_rels/workbook.xml.rels',
          data: '<?xml version="1.0"?><Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
        },
        {
          name: 'xl/sharedStrings.xml',
          data: '<?xml version="1.0"?><sst>' + '<si>'.repeat(UNCLOSED) + '</sst>',
        },
        {
          name: 'xl/worksheets/sheet1.xml',
          data: '<?xml version="1.0"?><worksheet><sheetData></sheetData></worksheet>',
        },
      ])
    );
    expectFastPathological(await measure(file));
  });

  it('finishes fast on a pptx with 200k unclosed <a:p> tags', async () => {
    const dir = await makeTemp();
    const file = join(dir, 'unclosed-a-p.pptx');
    await fsp.writeFile(
      file,
      makeZip([
        {
          name: 'ppt/presentation.xml',
          data: '<?xml version="1.0"?><p:presentation xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>',
        },
        {
          name: 'ppt/_rels/presentation.xml.rels',
          data: '<?xml version="1.0"?><Relationships><Relationship Id="rId1" Target="slides/slide1.xml"/></Relationships>',
        },
        {
          name: 'ppt/slides/slide1.xml',
          data: '<?xml version="1.0"?><p:sld><p:cSld><p:spTree>' + '<a:p>'.repeat(UNCLOSED) + '</p:spTree></p:cSld></p:sld>',
        },
      ])
    );
    expectFastPathological(await measure(file));
  });
});
