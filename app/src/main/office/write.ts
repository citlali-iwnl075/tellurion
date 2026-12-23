import { crc32, deflateRawSync } from 'node:zlib';

// S452 (#121): turn a plain outline into a Word, Excel or PowerPoint file. Pure: no disk, no
// network. The caller decides where the bytes go and whether the user has allowed it.

export type OfficeBlock =
  | { type: 'heading'; level: 1 | 2 | 3; text: string }
  | { type: 'paragraph'; text: string }
  | { type: 'bullets' | 'numbers'; items: string[] }
  | { type: 'table'; rows: string[][] };
export type OfficeCell = string | number | boolean | null;
export type OfficeOutline =
  | { kind: 'docx'; title?: string; blocks: OfficeBlock[] }
  | { kind: 'xlsx'; sheets: { name: string; header?: boolean; rows: OfficeCell[][] }[] }
  | { kind: 'pptx'; slides: { title: string; bullets?: string[] }[] };

export const OFFICE_LIMITS = {
  textBytes: 1024 * 1024, blocks: 5_000, items: 1_000, tableRows: 2_000, tableColumns: 63,
  sheets: 50, rows: 50_000, columns: 256, cells: 200_000, cellChars: 32_767,
  slides: 200, bullets: 12,
} as const;

/* ------------------------------ checking ------------------------------ */

type Row = Record<string, unknown>;
const isRow = (v: unknown): v is Row => !!v && typeof v === 'object' && !Array.isArray(v);
const only = (v: Row, keys: string[]) => Object.keys(v).every((k) => keys.includes(k));
const list = (v: unknown, max: number, min = 1): v is unknown[] => Array.isArray(v) && v.length >= min && v.length <= max;

/** Input comes from a model: take exactly the shapes above, within the limits, or nothing. */
export function parseOfficeOutline(value: unknown): OfficeOutline | null {
  if (!isRow(value)) return null;
  let left: number = OFFICE_LIMITS.textBytes;
  const text = (v: unknown): v is string => typeof v === 'string' && (left -= Buffer.byteLength(v, 'utf8')) >= 0;
  const texts = (v: unknown, max: number): v is string[] => list(v, max) && v.every(text);
  if (value.kind === 'docx') {
    if (!only(value, ['kind', 'title', 'blocks']) || (value.title !== undefined && !text(value.title))) return null;
    if (!list(value.blocks, OFFICE_LIMITS.blocks)) return null;
    const ok = value.blocks.every((b) => {
      if (!isRow(b)) return false;
      switch (b.type) {
        case 'heading': return only(b, ['type', 'level', 'text']) && [1, 2, 3].includes(b.level as number) && text(b.text);
        case 'paragraph': return only(b, ['type', 'text']) && text(b.text);
        case 'bullets':
        case 'numbers': return only(b, ['type', 'items']) && texts(b.items, OFFICE_LIMITS.items);
        case 'table': return only(b, ['type', 'rows']) && list(b.rows, OFFICE_LIMITS.tableRows)
          && b.rows.every((r) => texts(r, OFFICE_LIMITS.tableColumns));
        default: return false;
      }
    });
    return ok ? (value as OfficeOutline) : null;
  }
  if (value.kind === 'xlsx') {
    if (!only(value, ['kind', 'sheets']) || !list(value.sheets, OFFICE_LIMITS.sheets)) return null;
    let cells: number = OFFICE_LIMITS.cells;
    const cell = (c: unknown) => c === null || typeof c === 'boolean' || (typeof c === 'number' && Number.isFinite(c))
      || (text(c) && c.length <= OFFICE_LIMITS.cellChars);
    const ok = value.sheets.every((s) => isRow(s) && only(s, ['name', 'header', 'rows']) && text(s.name) && s.name.trim() !== ''
      && (s.header === undefined || typeof s.header === 'boolean') && list(s.rows, OFFICE_LIMITS.rows, 0)
      && s.rows.every((r) => list(r, OFFICE_LIMITS.columns, 0) && (cells -= r.length) >= 0 && r.every(cell)));
    return ok ? (value as OfficeOutline) : null;
  }
  if (value.kind === 'pptx') {
    if (!only(value, ['kind', 'slides']) || !list(value.slides, OFFICE_LIMITS.slides)) return null;
    const ok = value.slides.every((s) => isRow(s) && only(s, ['title', 'bullets']) && text(s.title)
      && (s.bullets === undefined || (Array.isArray(s.bullets) && s.bullets.length <= OFFICE_LIMITS.bullets && s.bullets.every(text))));
    return ok ? (value as OfficeOutline) : null;
  }
  return null;
}

/* ------------------------------ shared parts ------------------------------ */

const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const NS = 'http://schemas.openxmlformats.org';
const R = `${NS}/officeDocument/2006/relationships`;
const FONT = 'Microsoft YaHei';

/** XML 1.0 has no way to write most control characters or half a surrogate pair, so they go. */
function esc(value: string): string {
  return value
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
const lines = (value: string) => value.split(/\r\n|\r|\n/);

type Part = [name: string, xml: string];

function zip(parts: Part[]): Buffer {
  const files: Buffer[] = [];
  const index: Buffer[] = [];
  let offset = 0;
  for (const [name, xml] of parts) {
    const path = Buffer.from(name, 'utf8');
    const raw = Buffer.from(xml, 'utf8');
    const data = deflateRawSync(raw);
    // Version 2.0, UTF-8 names, deflate, 1980-01-01 (the same outline always gives the same file).
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(0x0800, 2);
    common.writeUInt16LE(8, 4);
    common.writeUInt16LE(0x21, 8);
    common.writeUInt32LE(crc32(raw), 10);
    common.writeUInt32LE(data.length, 14);
    common.writeUInt32LE(raw.length, 18);
    common.writeUInt16LE(path.length, 22);
    files.push(Buffer.from([0x50, 0x4b, 3, 4]), common, path, data);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10);
    index.push(Buffer.from([0x50, 0x4b, 1, 2, 20, 0]), common, tail, path);
    offset += 30 + path.length + data.length;
  }
  const directory = Buffer.concat(index);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(parts.length, 8);
  end.writeUInt16LE(parts.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...files, directory, end]);
}

const types = (overrides: [part: string, type: string][]): Part => ['[Content_Types].xml',
  `${HEAD}<Types xmlns="${NS}/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${
    overrides.map(([part, type]) => `<Override PartName="/${part}" ContentType="application/vnd.openxmlformats-officedocument.${type}+xml"/>`).join('')}</Types>`];
const rels = (name: string, targets: [type: string, target: string][]): Part => [name,
  `${HEAD}<Relationships xmlns="${NS}/package/2006/relationships">${
    targets.map(([type, target], i) => `<Relationship Id="rId${i + 1}" Type="${R}/${type}" Target="${target}"/>`).join('')}</Relationships>`];

/* ------------------------------ Word ------------------------------ */

function docx(doc: Extract<OfficeOutline, { kind: 'docx' }>): Buffer {
  const run = (value: string) => lines(value).map((l) => `<w:t xml:space="preserve">${esc(l)}</w:t>`).join('<w:br/>');
  const para = (value: string, props = '') => `<w:p>${props ? `<w:pPr>${props}</w:pPr>` : ''}<w:r>${run(value)}</w:r></w:p>`;
  // Every numbered list restarts at 1, so each one needs its own w:num.
  let numbered = 1;
  const body = doc.blocks.map((b) => {
    switch (b.type) {
      case 'heading': return para(b.text, `<w:pStyle w:val="Heading${b.level}"/>`);
      case 'paragraph': return para(b.text);
      case 'bullets':
      case 'numbers': {
        const id = b.type === 'bullets' ? 1 : ++numbered;
        return b.items.map((item) => para(item, `<w:pStyle w:val="ListParagraph"/><w:numPr><w:ilvl w:val="0"/><w:numId w:val="${id}"/></w:numPr>`)).join('');
      }
      case 'table': {
        const columns = Math.max(...b.rows.map((r) => r.length));
        const width = Math.floor(9026 / columns);
        const grid = `<w:tblGrid>${`<w:gridCol w:w="${width}"/>`.repeat(columns)}</w:tblGrid>`;
        const rows = b.rows.map((r, at) => `<w:tr>${at === 0 ? '<w:trPr><w:tblHeader/></w:trPr>' : ''}${
          Array.from({ length: columns }, (_, c) => `<w:tc><w:tcPr><w:tcW w:w="${width}" w:type="dxa"/>${at === 0 ? '<w:shd w:val="clear" w:color="auto" w:fill="EEF1F6"/>' : ''}</w:tcPr><w:p><w:pPr><w:spacing w:before="40" w:after="40"/></w:pPr><w:r>${at === 0 ? '<w:rPr><w:b/></w:rPr>' : ''}${run(r[c] ?? '')}</w:r></w:p></w:tc>`).join('')}</w:tr>`).join('');
        // The empty paragraph keeps two tables in a row from merging, and Word wants one after a final table.
        return `<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="${width * columns}" w:type="dxa"/><w:tblLayout w:type="fixed"/></w:tblPr>${grid}${rows}</w:tbl><w:p/>`;
      }
    }
  }).join('');
  const W = `xmlns:w="${NS}/wordprocessingml/2006/main"`;
  const heading = (level: number, size: number, before: number) =>
    `<w:style w:type="paragraph" w:styleId="Heading${level}"><w:name w:val="heading ${level}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="${before}" w:after="100"/><w:outlineLvl w:val="${level - 1}"/></w:pPr><w:rPr><w:b/><w:color w:val="1F2A44"/><w:sz w:val="${size}"/><w:szCs w:val="${size}"/></w:rPr></w:style>`;
  const border = (side: string) => `<w:${side} w:val="single" w:sz="4" w:space="0" w:color="BFC5D0"/>`;
  const styles = `${HEAD}<w:styles ${W}><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri" w:eastAsia="${FONT}"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="300" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>`
    + '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>'
    + '<w:style w:type="table" w:default="1" w:styleId="TableNormal"><w:name w:val="Normal Table"/><w:tblPr><w:tblInd w:w="0" w:type="dxa"/><w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:left w:w="108" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/><w:right w:w="108" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style>'
    + '<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:after="240"/></w:pPr><w:rPr><w:b/><w:color w:val="1F2A44"/><w:sz w:val="44"/><w:szCs w:val="44"/></w:rPr></w:style>'
    + heading(1, 32, 320) + heading(2, 27, 260) + heading(3, 24, 200)
    + '<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:after="60"/></w:pPr></w:style>'
    + `<w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/><w:basedOn w:val="TableNormal"/><w:tblPr><w:tblBorders>${['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map(border).join('')}</w:tblBorders></w:tblPr></w:style></w:styles>`;
  const level = (id: number, format: string, text: string) =>
    `<w:abstractNum w:abstractNumId="${id}"><w:multiLevelType w:val="singleLevel"/><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="${format}"/><w:lvlText w:val="${text}"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="480" w:hanging="360"/></w:pPr></w:lvl></w:abstractNum>`;
  const numbering = `${HEAD}<w:numbering ${W}>${level(0, 'bullet', '•')}${level(1, 'decimal', '%1.')}<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>${
    Array.from({ length: numbered - 1 }, (_, i) => `<w:num w:numId="${i + 2}"><w:abstractNumId w:val="1"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="1"/></w:lvlOverride></w:num>`).join('')}</w:numbering>`;
  const title = doc.title?.trim() ? para(doc.title.trim(), '<w:pStyle w:val="Title"/>') : '';
  return zip([
    types([['word/document.xml', 'wordprocessingml.document.main'], ['word/styles.xml', 'wordprocessingml.styles'], ['word/numbering.xml', 'wordprocessingml.numbering']]),
    rels('_rels/.rels', [['officeDocument', 'word/document.xml']]),
    ['word/document.xml', `${HEAD}<w:document ${W}><w:body>${title}${body}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr></w:body></w:document>`],
    rels('word/_rels/document.xml.rels', [['styles', 'styles.xml'], ['numbering', 'numbering.xml']]),
    ['word/styles.xml', styles],
    ['word/numbering.xml', numbering],
  ]);
}

/* ------------------------------ Excel ------------------------------ */

const columnName = (index: number): string => (index >= 26 ? columnName(Math.floor(index / 26) - 1) : '') + String.fromCharCode(65 + (index % 26));

/** Excel refuses a workbook over a bad or repeated sheet name, so repair instead of failing. */
export function sheetNames(wanted: string[]): string[] {
  const used = new Set<string>();
  return wanted.map((name, at) => {
    // eslint-disable-next-line no-control-regex
    const clean = [...name.replace(/[[\]:*?/\\\u0000-\u001f]/g, ' ').trim().replace(/^'+|'+$/g, '')].join('');
    const cut = (max: number) => { let out = ''; for (const ch of clean || `Sheet${at + 1}`) { if (out.length + ch.length > max) break; out += ch; } return out.trim(); };
    let result = cut(31);
    for (let n = 2; used.has(result.toLowerCase()) || result.toLowerCase() === 'history'; n++) result = `${cut(31 - ` (${n})`.length)} (${n})`;
    used.add(result.toLowerCase());
    return result;
  });
}

function xlsx(book: Extract<OfficeOutline, { kind: 'xlsx' }>): Buffer {
  const names = sheetNames(book.sheets.map((s) => s.name));
  const wide = (value: OfficeCell) => Math.max(...lines(String(value ?? '')).map((l) => { let n = 0; for (const ch of l.slice(0, 60)) n += ch.codePointAt(0)! > 0x2e7f ? 2 : 1; return n; }));
  const sheets = book.sheets.map((sheet): string => {
    const header = sheet.header !== false && sheet.rows.length > 1;
    const widths: number[] = [];
    const rows = sheet.rows.map((row, r) => {
      const cells = row.map((value, c) => {
        if (value === null || value === '') return '';
        if (r < 200) widths[c] = Math.max(widths[c] ?? 0, wide(value));
        const at = `r="${columnName(c)}${r + 1}"`;
        const style = header && r === 0 ? ' s="1"' : typeof value === 'string' && /[\r\n]/.test(value) ? ' s="2"' : '';
        if (typeof value === 'number') return `<c ${at}${style}><v>${value}</v></c>`;
        if (typeof value === 'boolean') return `<c ${at}${style} t="b"><v>${value ? 1 : 0}</v></c>`;
        // Text stays text, also when it starts with "=": a file must not carry formulas nobody asked for.
        return `<c ${at}${style} t="inlineStr"><is><t xml:space="preserve">${esc(lines(value).join('\n'))}</t></is></c>`;
      }).join('');
      return cells ? `<row r="${r + 1}">${cells}</row>` : '';
    }).join('');
    const cols = Array.from(widths, (w, c) => (w ? `<col min="${c + 1}" max="${c + 1}" width="${Math.min(60, Math.max(9, w + 2))}" customWidth="1"/>` : '')).join('');
    return `${HEAD}<worksheet xmlns="${NS}/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0">${header ? '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>' : ''}</sheetView></sheetViews>${cols ? `<cols>${cols}</cols>` : ''}<sheetData>${rows}</sheetData></worksheet>`;
  });
  const font = (bold: string) => `<font>${bold}<sz val="11"/><name val="${FONT}"/><family val="2"/></font>`;
  const styles = `${HEAD}<styleSheet xmlns="${NS}/spreadsheetml/2006/main"><fonts count="2">${font('')}${font('<b/>')}</fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFEEF1F6"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;
  return zip([
    types([['xl/workbook.xml', 'spreadsheetml.sheet.main'], ['xl/styles.xml', 'spreadsheetml.styles'], ...sheets.map((_, i): [string, string] => [`xl/worksheets/sheet${i + 1}.xml`, 'spreadsheetml.worksheet'])]),
    rels('_rels/.rels', [['officeDocument', 'xl/workbook.xml']]),
    ['xl/workbook.xml', `${HEAD}<workbook xmlns="${NS}/spreadsheetml/2006/main" xmlns:r="${R}"><sheets>${names.map((n, i) => `<sheet name="${esc(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`],
    rels('xl/_rels/workbook.xml.rels', [...sheets.map((_, i): [string, string] => ['worksheet', `worksheets/sheet${i + 1}.xml`]), ['styles', 'styles.xml']]),
    ['xl/styles.xml', styles],
    ...sheets.map((xml, i): Part => [`xl/worksheets/sheet${i + 1}.xml`, xml]),
  ]);
}

/* ------------------------------ PowerPoint ------------------------------ */

function pptx(deck: Extract<OfficeOutline, { kind: 'pptx' }>): Buffer {
  const P = `xmlns:a="${NS}/drawingml/2006/main" xmlns:r="${R}" xmlns:p="${NS}/presentationml/2006/main"`;
  const GROUP = '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>';
  const box = (x: number, y: number, w: number, h: number) => `<a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${w}" cy="${h}"/></a:xfrm>`;
  const shape = (id: number, name: string, ph: string, props: string, text: string, body = '<a:bodyPr/>') =>
    `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph ${ph}/></p:nvPr></p:nvSpPr><p:spPr>${props}</p:spPr><p:txBody>${body}<a:lstStyle/>${text}</p:txBody></p:sp>`;
  const para = (value: string, size = '') => `<a:p>${lines(value).map((l) => `<a:r><a:rPr lang="zh-CN"${size}/><a:t>${esc(l)}</a:t></a:r>`).join('<a:br/>')}</a:p>`;
  const EMPTY = '<a:p><a:endParaRPr lang="zh-CN"/></a:p>';
  const bar = (id: number, x: number, y: number, w: number, h: number) =>
    `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="Accent"/><p:cNvSpPr/><p:nvPr userDrawn="1"/></p:nvSpPr><p:spPr>${box(x, y, w, h)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:schemeClr val="accent1"/></a:solidFill><a:ln><a:noFill/></a:ln></p:spPr></p:sp>`;
  const TITLE = box(838200, 480000, 10515600, 900000);
  const BODY = box(838200, 1640000, 10515600, 4500000);
  const map = '<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>';
  const levels = Array.from({ length: 9 }, (_, i) => `<a:lvl${i + 1}pPr marL="${285750 * (i + 1)}" indent="-285750"><a:spcBef><a:spcPts val="900"/></a:spcBef><a:buFont typeface="Arial"/><a:buChar char="•"/><a:defRPr sz="2000"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill><a:latin typeface="+mn-lt"/><a:ea typeface="+mn-ea"/></a:defRPr></a:lvl${i + 1}pPr>`).join('');
  const master = `${HEAD}<p:sldMaster ${P}><p:cSld><p:bg><p:bgPr><a:solidFill><a:schemeClr val="bg1"/></a:solidFill><a:effectLst/></p:bgPr></p:bg><p:spTree>${GROUP}${shape(2, 'Title', 'type="title"', `${TITLE}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>`, EMPTY, '<a:bodyPr anchor="b"><a:normAutofit/></a:bodyPr>')}${shape(3, 'Body', 'type="body" idx="1"', `${BODY}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>`, EMPTY, '<a:bodyPr><a:normAutofit/></a:bodyPr>')}</p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/><p:sldLayoutId id="2147483650" r:id="rId2"/></p:sldLayoutIdLst><p:txStyles><p:titleStyle><a:lvl1pPr algn="l"><a:buNone/><a:defRPr sz="3200" b="1"><a:solidFill><a:schemeClr val="tx2"/></a:solidFill><a:latin typeface="+mj-lt"/><a:ea typeface="+mj-ea"/></a:defRPr></a:lvl1pPr></p:titleStyle><p:bodyStyle>${levels}</p:bodyStyle><p:otherStyle><a:defPPr><a:defRPr lang="zh-CN"/></a:defPPr></p:otherStyle></p:txStyles></p:sldMaster>`;
  const layouts = [
    `${HEAD}<p:sldLayout ${P} type="titleOnly" preserve="1"><p:cSld name="Title"><p:spTree>${GROUP}${bar(4, 838200, 4050000, 1200000, 57150)}${shape(2, 'Title', 'type="title"', box(838200, 1900000, 10515600, 2000000), EMPTY, '<a:bodyPr anchor="b"><a:normAutofit/></a:bodyPr>').replace('<a:lstStyle/>', '<a:lstStyle><a:lvl1pPr><a:defRPr sz="4400"/></a:lvl1pPr></a:lstStyle>')}</p:spTree></p:cSld>${map}</p:sldLayout>`,
    `${HEAD}<p:sldLayout ${P} type="obj" preserve="1"><p:cSld name="Title and Content"><p:spTree>${GROUP}${bar(4, 838200, 1450000, 720000, 38100)}${shape(2, 'Title', 'type="title"', '', EMPTY)}${shape(3, 'Content', 'idx="1"', '', EMPTY)}</p:spTree></p:cSld>${map}</p:sldLayout>`,
  ];
  const color = (name: string, value: string) => `<a:${name}><a:srgbClr val="${value}"/></a:${name}>`;
  const theme = `${HEAD}<a:theme xmlns:a="${NS}/drawingml/2006/main" name="Plain"><a:themeElements><a:clrScheme name="Plain">${color('dk1', '23262D')}${color('lt1', 'FFFFFF')}${color('dk2', '1F2A44')}${color('lt2', 'EEF1F6')}${color('accent1', '4F6BED')}${color('accent2', '2A9D8F')}${color('accent3', 'E9A23B')}${color('accent4', 'D1495B')}${color('accent5', '7A5CC2')}${color('accent6', '5C6B7A')}${color('hlink', '3556D8')}${color('folHlink', '7A5CC2')}</a:clrScheme><a:fontScheme name="Plain">${['major', 'minor'].map((f) => `<a:${f}Font><a:latin typeface="Calibri"/><a:ea typeface="${FONT}"/><a:cs typeface=""/></a:${f}Font>`).join('')}</a:fontScheme><a:fmtScheme name="Plain"><a:fillStyleLst>${'<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>'.repeat(3)}</a:fillStyleLst><a:lnStyleLst>${[6350, 12700, 19050].map((w) => `<a:ln w="${w}"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln>`).join('')}</a:lnStyleLst><a:effectStyleLst>${'<a:effectStyle><a:effectLst/></a:effectStyle>'.repeat(3)}</a:effectStyleLst><a:bgFillStyleLst>${'<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>'.repeat(3)}</a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`;
  const slides = deck.slides.map((slide) => {
    const bullets = (slide.bullets ?? []).filter((b) => b.trim() !== '');
    // PowerPoint only shrinks text once somebody edits it, so start from a size that fits.
    const rowsAt = (size: number) => bullets.reduce((n, b) => n + lines(b).reduce((m, l) => { let w = 0; for (const ch of l) w += ch.codePointAt(0)! > 0x2e7f ? 1 : 0.55; return m + Math.max(1, Math.ceil((w * size) / 780)); }, 0), 0);
    const size = [20, 18, 16, 14, 12].find((s) => rowsAt(s) * s * 1.2 + bullets.length * 9 <= 340) ?? 10;
    const fit = size === 20 ? '' : ` sz="${size * 100}"`;
    const body = bullets.length ? shape(3, 'Content', 'idx="1"', '', bullets.map((b) => para(b, fit)).join('')) : '';
    return { layout: bullets.length ? 2 : 1, xml: `${HEAD}<p:sld ${P}><p:cSld><p:spTree>${GROUP}${shape(2, 'Title', 'type="title"', '', para(slide.title))}${body}</p:spTree></p:cSld>${map}</p:sld>` };
  });
  return zip([
    types([['ppt/presentation.xml', 'presentationml.presentation.main'], ['ppt/slideMasters/slideMaster1.xml', 'presentationml.slideMaster'],
      ['ppt/slideLayouts/slideLayout1.xml', 'presentationml.slideLayout'], ['ppt/slideLayouts/slideLayout2.xml', 'presentationml.slideLayout'],
      ['ppt/theme/theme1.xml', 'theme'], ...slides.map((_, i): [string, string] => [`ppt/slides/slide${i + 1}.xml`, 'presentationml.slide'])]),
    rels('_rels/.rels', [['officeDocument', 'ppt/presentation.xml']]),
    ['ppt/presentation.xml', `${HEAD}<p:presentation ${P}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst>${slides.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 3}"/>`).join('')}</p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`],
    rels('ppt/_rels/presentation.xml.rels', [['slideMaster', 'slideMasters/slideMaster1.xml'], ['theme', 'theme/theme1.xml'], ...slides.map((_, i): [string, string] => ['slide', `slides/slide${i + 1}.xml`])]),
    ['ppt/slideMasters/slideMaster1.xml', master],
    rels('ppt/slideMasters/_rels/slideMaster1.xml.rels', [['slideLayout', '../slideLayouts/slideLayout1.xml'], ['slideLayout', '../slideLayouts/slideLayout2.xml'], ['theme', '../theme/theme1.xml']]),
    ...layouts.flatMap((xml, i): Part[] => [[`ppt/slideLayouts/slideLayout${i + 1}.xml`, xml], rels(`ppt/slideLayouts/_rels/slideLayout${i + 1}.xml.rels`, [['slideMaster', '../slideMasters/slideMaster1.xml']])]),
    ['ppt/theme/theme1.xml', theme],
    ...slides.flatMap((s, i): Part[] => [[`ppt/slides/slide${i + 1}.xml`, s.xml], rels(`ppt/slides/_rels/slide${i + 1}.xml.rels`, [['slideLayout', `../slideLayouts/slideLayout${s.layout}.xml`]])]),
  ]);
}

export function writeOffice(outline: OfficeOutline): Buffer {
  switch (outline.kind) {
    case 'docx': return docx(outline);
    case 'xlsx': return xlsx(outline);
    case 'pptx': return pptx(outline);
  }
}
