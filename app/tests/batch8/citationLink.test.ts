import { describe, expect, it } from 'vitest';
import { buildCitationLink, CITATION_SCHEME, parseCitationLink } from '../../src/shared/batch8/citationLink';

describe('citationLink', () => {
  it('builds percent-encoded folder-relative links with a locator hash', () => {
    expect(buildCitationLink('pe-1', 'reports/2026 Q1/收入 表.xlsx')).toBe(
      'tellurion-file:pe-1/reports/2026%20Q1/%E6%94%B6%E5%85%A5%20%E8%A1%A8.xlsx'
    );
    expect(buildCitationLink('pe 1', 'a\\b\\c.md', { page: 3 })).toBe('tellurion-file:pe%201/a/b/c.md#page=3');
    expect(buildCitationLink('pe-1', 'a//b/', { slide: 5 })).toBe('tellurion-file:pe-1/a/b#slide=5');
    expect(buildCitationLink('pe-1', 'book.xlsx', { sheet: '季度 1' })).toBe(
      'tellurion-file:pe-1/book.xlsx#sheet=%E5%AD%A3%E5%BA%A6%201'
    );
    expect(buildCitationLink('pe-1', 'notes.md', { line: 12 })).toBe('tellurion-file:pe-1/notes.md#L12');
    expect(CITATION_SCHEME).toBe('tellurion-file:');
  });

  it('prefers page, then slide, then sheet, then line', () => {
    expect(buildCitationLink('p', 'f.pdf', { page: 1, slide: 2, sheet: 's', line: 3 })).toBe(
      'tellurion-file:p/f.pdf#page=1'
    );
    expect(buildCitationLink('p', 'f.pdf', { slide: 2, sheet: 's', line: 3 })).toBe('tellurion-file:p/f.pdf#slide=2');
    expect(buildCitationLink('p', 'f.pdf', { sheet: 's', line: 3 })).toBe('tellurion-file:p/f.pdf#sheet=s');
    expect(buildCitationLink('p', 'f.pdf', {})).toBe('tellurion-file:p/f.pdf');
  });

  it('round-trips build and parse', () => {
    const link = buildCitationLink('pe-1', '收入/2026 Q1.xlsx', { sheet: '汇总 1' });
    expect(parseCitationLink(link)).toEqual({
      pe_id: 'pe-1',
      relative_path: '收入/2026 Q1.xlsx',
      sheet: '汇总 1',
    });
    expect(parseCitationLink(buildCitationLink('pe-1', 'a/b.md', { line: 12 }))).toEqual({
      pe_id: 'pe-1',
      relative_path: 'a/b.md',
      line: 12,
    });
    expect(parseCitationLink(buildCitationLink('pe-1', 'a/b.pdf', { page: 4 }))).toEqual({
      pe_id: 'pe-1',
      relative_path: 'a/b.pdf',
      page: 4,
    });
    expect(parseCitationLink(buildCitationLink('pe-1', 'a/b.pptx', { slide: 4 }))).toEqual({
      pe_id: 'pe-1',
      relative_path: 'a/b.pptx',
      slide: 4,
    });
  });

  it('accepts the scheme case-insensitively', () => {
    expect(parseCitationLink('TELLURION-FILE:pe-1/a.md')).toEqual({ pe_id: 'pe-1', relative_path: 'a.md' });
  });

  it('rejects links that could step outside their folder', () => {
    expect(parseCitationLink('https://example.com/a.md')).toBeNull();
    expect(parseCitationLink('tellurion-file:pe-1')).toBeNull();
    expect(parseCitationLink('tellurion-file:/a.md')).toBeNull();
    expect(parseCitationLink('tellurion-file:pe-1/../secret')).toBeNull();
    expect(parseCitationLink('tellurion-file:pe-1/a/%2e%2e/b')).toBeNull();
    expect(parseCitationLink('tellurion-file:pe-1/a%2Fb')).toBeNull();
    expect(parseCitationLink('tellurion-file:pe-1/a%5Cb')).toBeNull();
    expect(parseCitationLink('tellurion-file:pe-1/./a')).toBeNull();
    expect(parseCitationLink('tellurion-file:pe-1/a//b')).toBeNull();
    expect(parseCitationLink('tellurion-file:pe-1/%E0%A4%A')).toBeNull();
  });

  it('rejects malformed locator hashes', () => {
    expect(parseCitationLink('tellurion-file:pe-1/a.md#L0')).toBeNull();
    expect(parseCitationLink('tellurion-file:pe-1/a.md#L1234567')).toBeNull();
    expect(parseCitationLink('tellurion-file:pe-1/a.md#page=0')).toBeNull();
    expect(parseCitationLink('tellurion-file:pe-1/a.md#page=x')).toBeNull();
    expect(parseCitationLink('tellurion-file:pe-1/a.md#chapter=2')).toBeNull();
    expect(parseCitationLink('tellurion-file:pe-1/a.md#sheet=%20')).toBeNull();
  });

  it('never builds an absolute or parent-relative reference', () => {
    for (const name of ['/outside', 'D:\\outside', '\\\\server\\share', '../x', 'a/../x', 'a.md:stream']) {
      expect(() => buildCitationLink('pe-1', name)).toThrow();
    }
  });

  it('rejects invalid project ids, drive prefixes and stream names after decoding', () => {
    for (const body of ['..%2Fdir/x', '%00/a', 'p/C%3A/a', 'p/a.md%3Astream', 'p/..%20/x']) {
      expect(parseCitationLink(CITATION_SCHEME + body)).toBeNull();
    }
  });
});
