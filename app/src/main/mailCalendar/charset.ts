/**
 * Charset helpers shared by the mail MIME parser and the iCalendar parser.
 * Uses the WHATWG TextDecoder that ships with Node (full ICU), so GB18030,
 * Big5 and Shift_JIS decode without any extra package.
 */

const CHARSET_ALIASES: Record<string, string> = {
  'utf8': 'utf-8',
  'utf-8': 'utf-8',
  'us-ascii': 'utf-8',
  'ascii': 'utf-8',
  'gb2312': 'gb18030',
  'gbk': 'gb18030',
  'x-gbk': 'gb18030',
  'gb_2312-80': 'gb18030',
  'gb18030': 'gb18030',
  'csgb2312': 'gb18030',
  'big5': 'big5',
  'big5-hkscs': 'big5',
  'x-x-big5': 'big5',
  'cp950': 'big5',
  'shift_jis': 'shift_jis',
  'shift-jis': 'shift_jis',
  'sjis': 'shift_jis',
  'x-sjis': 'shift_jis',
  'ms932': 'shift_jis',
  'windows-31j': 'shift_jis',
  'csshiftjis': 'shift_jis',
  'iso-8859-1': 'windows-1252',
  'latin1': 'windows-1252',
  'latin-1': 'windows-1252',
  'windows-1252': 'windows-1252',
  'ks_c_5601-1987': 'euc-kr',
  'euc-kr': 'euc-kr',
  'utf-16': 'utf-16le',
  'utf-16le': 'utf-16le',
  'utf-16be': 'utf-16be',
};

export function normalizeCharset(charset: string | undefined | null): string {
  if (!charset) return 'utf-8';
  const key = charset.trim().replace(/^["']|["']$/g, '').toLowerCase();
  return CHARSET_ALIASES[key] ?? key;
}

/** Decode bytes with the given charset; unknown labels fall back to UTF-8. */
export function decodeCharsetBytes(bytes: Uint8Array, charset?: string | null): string {
  const label = normalizeCharset(charset);
  try {
    return new TextDecoder(label, { fatal: false }).decode(bytes);
  } catch {
    try {
      return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    } catch {
      return Buffer.from(bytes).toString('latin1');
    }
  }
}
