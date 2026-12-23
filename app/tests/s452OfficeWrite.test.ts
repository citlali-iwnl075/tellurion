// @vitest-environment node
import { mkdirSync, writeFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { extractOffice } from '../src/main/knowledge/office';
import { parseOfficeOutline, sheetNames, writeOffice, type OfficeOutline } from '../src/main/office/write';

const read = async (o: OfficeOutline) => {
  const file = writeOffice(o);
  // S452_OUT keeps the files for a look in real Office.
  if (process.env.S452_OUT) { mkdirSync(process.env.S452_OUT, { recursive: true }); writeFileSync(`${process.env.S452_OUT}/sample.${o.kind}`, file); }
  const r = await extractOffice(new Uint8Array(file), o.kind);
  if (!r.ok) throw Error(r.code);
  return r.sections;
};

const docx: OfficeOutline = { kind: 'docx', title: '季度回顾', blocks: [
  { type: 'heading', level: 1, text: '进度' },
  { type: 'paragraph', text: '第一行 <b> & "引号"\n第二行\u0000😀\ud83d' },
  { type: 'bullets', items: ['一', '二'] },
  { type: 'numbers', items: ['先做', '再做'] },
  { type: 'numbers', items: ['重新从一开始'] },
  { type: 'table', rows: [['项目', '数量'], ['苹果', '3'], ['只有一格']] },
] };
const xlsx: OfficeOutline = { kind: 'xlsx', sheets: [
  { name: '收支/12月', rows: [['日期', '金额', '已付'], ['12/22', 1280.5, true], ['=1+1', null, false], ['两行\n文字', -3, null]] },
  { name: '收支:12月', rows: [] },
] };
const pptx: OfficeOutline = { kind: 'pptx', slides: [
  { title: '新版介绍' },
  { title: '这次多了什么', bullets: ['断线会自己接回来', '看板可以移动和删除', '能读 Word、Excel 和 PowerPoint'] },
  { title: '字很多的一页', bullets: Array.from({ length: 12 }, (_, i) => `第 ${i + 1} 点：${'这是一段比较长的说明文字，用来看会不会超出页面。'.repeat(2)}`) },
] };

it('writes a Word file our own reader understands', async () => {
  const [section] = await read(docx);
  expect(section!.text).toBe('季度回顾|# 进度|第一行 <b> & "引号"第二行😀|一|二|先做|再做|重新从一开始|项目 | 数量|苹果 | 3|只有一格'.replace(/(?<! )\|(?! )/g, '\n').replace('季度回顾', '# 季度回顾'));
});

it('keeps numbers, blanks and text that looks like a formula in Excel, and repairs sheet names', async () => {
  const sections = await read(xlsx);
  expect(sections.map((s) => s.locator)).toEqual([{ sheet: '收支 12月' }, { sheet: '收支 12月 (2)' }]);
  expect(sections[0]!.text).toBe('日期,金额,已付\n12/22,1280.5,TRUE\n=1+1,,FALSE\n"两行\n文字",-3');
  expect(writeOffice(xlsx).includes(Buffer.from('<f>'))).toBe(false);
  expect(sheetNames(['a'.repeat(40), 'A'.repeat(40), "''", 'History', '😀'.repeat(20)]).every((n) => n.length > 0 && n.length <= 31)).toBe(true);
  expect(new Set(sheetNames(['x', 'X', 'x']).map((n) => n.toLowerCase())).size).toBe(3);
});

it('writes slides in order', async () => {
  const sections = await read(pptx);
  expect(sections).toHaveLength(3);
  expect(sections[1]!.text).toBe('这次多了什么\n断线会自己接回来\n看板可以移动和删除\n能读 Word、Excel 和 PowerPoint');
});

it('gives the same bytes for the same outline', () => {
  for (const o of [docx, xlsx, pptx]) expect(writeOffice(o).equals(writeOffice(o))).toBe(true);
});

it('takes only known shapes within the limits', () => {
  for (const o of [docx, xlsx, pptx]) expect(parseOfficeOutline(o)).toBe(o);
  const bad: unknown[] = [
    null, [], {}, { kind: 'doc', blocks: [] }, { kind: 'docx', blocks: [] }, { ...docx, path: 'C:/x' },
    { kind: 'docx', blocks: [{ type: 'heading', level: 4, text: 'x' }] }, { kind: 'docx', blocks: [{ type: 'image', src: 'x' }] },
    { kind: 'docx', blocks: [{ type: 'paragraph', text: 'x'.repeat(1024 * 1024 + 1) }] }, { kind: 'docx', blocks: [{ type: 'table', rows: [[]] }] },
    { kind: 'xlsx', sheets: [{ name: ' ', rows: [] }] }, { kind: 'xlsx', sheets: [{ name: 'a', rows: [[Number.NaN]] }] },
    { kind: 'xlsx', sheets: [{ name: 'a', rows: [[{ f: '1+1' }]] }] }, { kind: 'xlsx', sheets: [{ name: 'a', rows: [Array(257).fill(1)] }] },
    { kind: 'pptx', slides: [{ title: 'a', bullets: Array(13).fill('x') }] }, { kind: 'pptx', slides: [{ bullets: ['x'] }] },
  ];
  for (const v of bad) expect(parseOfficeOutline(v)).toBeNull();
});
