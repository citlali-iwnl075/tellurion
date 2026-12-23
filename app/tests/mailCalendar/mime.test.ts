// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  decodeEncodedWords,
  decodeHtmlEntities,
  htmlToText,
  MAX_MIME_DEPTH,
  normalizePlainText,
  parseMime,
  splitMultipart,
} from '../../src/main/mailCalendar/mime';

const enc = (s: string): string => Buffer.from(s, 'utf8').toString('base64');
const b64 = (bytes: number[]): string => Buffer.from(bytes).toString('base64');

const GB18030_NIHAO = [0xc4, 0xe3, 0xba, 0xc3]; // 你好
const BIG5_NIHAO = [0xa7, 0x41, 0xa6, 0x6e]; // 你好
const SJIS_KONNICHIHA = [0x82, 0xb1, 0x82, 0xf1, 0x82, 0xc9, 0x82, 0xbf, 0x82, 0xcd]; // こんにちは

describe('RFC 2047 encoded words', () => {
  it('decodes base64 and Q words', () => {
    expect(decodeEncodedWords(`=?UTF-8?B?${enc('你好')}?=`)).toBe('你好');
    expect(decodeEncodedWords('=?UTF-8?Q?Hello_=E4=BD=A0=E5=A5=BD?=')).toBe('Hello 你好');
    expect(decodeEncodedWords('plain =?utf-8?q?A=5FB?= tail')).toBe('plain A_B tail');
  });

  it('joins adjacent words, including one multibyte character split across words', () => {
    const bytes = Buffer.from('中文', 'utf8');
    const first = bytes.subarray(0, 4).toString('base64');
    const second = bytes.subarray(4).toString('base64');
    expect(decodeEncodedWords(`=?UTF-8?B?${first}?= =?UTF-8?B?${second}?=`)).toBe('中文');
    expect(decodeEncodedWords(`=?UTF-8?B?${enc('你')}?=\r\n\t=?UTF-8?B?${enc('好')}?=`)).toBe('你好');
  });

  it('decodes GB18030, Big5 and Shift_JIS words', () => {
    expect(decodeEncodedWords(`=?GB18030?B?${b64(GB18030_NIHAO)}?=`)).toBe('你好');
    expect(decodeEncodedWords(`=?GBK?B?${b64(GB18030_NIHAO)}?=`)).toBe('你好');
    expect(decodeEncodedWords(`=?Big5?B?${b64(BIG5_NIHAO)}?=`)).toBe('你好');
    expect(decodeEncodedWords(`=?Shift_JIS?B?${b64(SJIS_KONNICHIHA)}?=`)).toBe('こんにちは');
  });

  it('leaves malformed words alone', () => {
    expect(decodeEncodedWords('=?UTF-8?X?abc?=')).toBe('=?UTF-8?X?abc?=');
    expect(decodeEncodedWords('no encoded words here')).toBe('no encoded words here');
  });
});

describe('parseMime headers and bodies', () => {
  it('extracts from, subject, date and a quoted-printable UTF-8 body', () => {
    const raw = Buffer.from(
      [
        'From: =?UTF-8?B?' + enc('王小明') + '?= <wang@example.com>',
        'Subject: =?UTF-8?Q?Hello_=E4=BD=A0=E5=A5=BD?=',
        'Date: Tue, 22 Dec 2026 09:30:00 +0800 (CST)',
        'MIME-Version: 1.0',
        'Content-Type: text/plain; charset="utf-8"',
        'Content-Transfer-Encoding: quoted-printable',
        '',
        'Hello =',
        'world =E4=BD=A0=E5=A5=BD=21',
        '',
      ].join('\r\n'),
      'latin1'
    );
    const parsed = parseMime(raw);
    expect(parsed.from).toBe('王小明 <wang@example.com>');
    expect(parsed.subject).toBe('Hello 你好');
    expect(parsed.date).toBe('2026-12-22T01:30:00.000Z');
    expect(parsed.text).toBe('Hello world 你好!');
    expect(parsed.htmlOnly).toBe(false);
    expect(parsed.attachments).toEqual([]);
  });

  it('folds long headers and treats invalid dates as null', () => {
    const raw = Buffer.from(
      ['From: sender@example.com', 'Subject: a very long', ' folded subject', 'Date: not a date', '', 'body', ''].join(
        '\r\n'
      ),
      'latin1'
    );
    const parsed = parseMime(raw);
    expect(parsed.subject).toBe('a very long folded subject');
    expect(parsed.date).toBeNull();
    expect(parsed.text).toBe('body');
  });

  it('decodes base64 GB18030, Big5 and Shift_JIS bodies using TextDecoder', () => {
    const cases: Array<{ charset: string; bytes: number[]; expected: string }> = [
      { charset: 'GB18030', bytes: GB18030_NIHAO, expected: '你好' },
      { charset: 'gb2312', bytes: GB18030_NIHAO, expected: '你好' },
      { charset: 'Big5', bytes: BIG5_NIHAO, expected: '你好' },
      { charset: 'Shift_JIS', bytes: SJIS_KONNICHIHA, expected: 'こんにちは' },
      { charset: 'sjis', bytes: SJIS_KONNICHIHA, expected: 'こんにちは' },
    ];
    for (const c of cases) {
      const raw = Buffer.from(
        [
          'From: a@example.com',
          'Subject: test',
          'Content-Type: text/plain; charset=' + c.charset,
          'Content-Transfer-Encoding: base64',
          '',
          b64(c.bytes),
          '',
        ].join('\r\n'),
        'latin1'
      );
      const parsed = parseMime(raw);
      expect(parsed.text).toBe(c.expected);
    }
  });

  it('decodes a raw 8-bit UTF-8 header without encoded words', () => {
    const raw = Buffer.concat([
      Buffer.from('Subject: ', 'latin1'),
      Buffer.from('中文标题', 'utf8'),
      Buffer.from('\r\nFrom: a@example.com\r\n\r\nbody\r\n', 'latin1'),
    ]);
    expect(parseMime(raw).subject).toBe('中文标题');
  });

  it('handles base64 bodies with line breaks', () => {
    const text = '第一行\n第二行\n' + 'x'.repeat(200);
    const encoded = Buffer.from(text, 'utf8').toString('base64').replace(/(.{20})/g, '$1\r\n');
    const raw = Buffer.from(
      [
        'From: a@example.com',
        'Subject: b64',
        'Content-Type: text/plain; charset=utf-8',
        'Content-Transfer-Encoding: base64',
        '',
        encoded,
        '',
      ].join('\r\n'),
      'latin1'
    );
    expect(parseMime(raw).text).toBe(text);
  });
});

describe('multipart handling', () => {
  function nest(levels: number, leafText: string): Buffer {
    let entity = `Content-Type: text/plain; charset=utf-8\r\n\r\n${leafText}\r\n`;
    for (let i = 0; i < levels; i++) {
      const b = `bnd${i}`;
      entity = `Content-Type: multipart/mixed; boundary="${b}"\r\n\r\n--${b}\r\n${entity}\r\n--${b}--\r\n`;
    }
    return Buffer.from(`From: a@example.com\r\nSubject: nest\r\n${entity}`, 'latin1');
  }

  it('descends into a multipart body and collects plain text', () => {
    expect(MAX_MIME_DEPTH).toBe(5);
    expect(parseMime(nest(1, 'LEVEL1')).text).toBe('LEVEL1');
    expect(parseMime(nest(5, 'LEVEL5')).text).toBe('LEVEL5');
  });

  it('stops before a 6th nesting level', () => {
    const parsed = parseMime(nest(6, 'TOO-DEEP'));
    expect(parsed.text).toBe('');
  });

  it('splits multipart bodies on real boundary lines only', () => {
    const body = Buffer.from(
      [
        'preamble --notaboundary',
        '--b1',
        'first',
        '--b1-not',
        'second',
        '--b1--',
        'epilogue',
        '',
      ].join('\r\n'),
      'latin1'
    );
    const parts = splitMultipart(body, 'b1').map((p) => p.toString('latin1'));
    expect(parts).toHaveLength(1);
    expect(parts[0]).toContain('first');
    expect(parts[0]).toContain('--b1-not');
    expect(parts[0]).toContain('second');
    expect(parts[0]).not.toContain('preamble');
    expect(parts[0]).not.toContain('epilogue');
  });

  it('collects attachment names and sizes without returning payload bytes', () => {
    const payload = 'Q0FDSEUtU0VDUkVULVBBWUxPQUQ='; // base64 of 19 bytes
    const raw = Buffer.from(
      [
        'From: a@example.com',
        'Subject: att',
        'MIME-Version: 1.0',
        'Content-Type: multipart/mixed; boundary="mix"',
        '',
        '--mix',
        'Content-Type: text/plain; charset=utf-8',
        '',
        'see attachments',
        '--mix',
        'Content-Type: application/pdf; name="report.pdf"',
        'Content-Disposition: attachment; filename="report.pdf"',
        'Content-Transfer-Encoding: base64',
        '',
        payload,
        '--mix',
        'Content-Type: text/plain; charset=utf-8',
        "Content-Disposition: attachment; filename*=utf-8''%E4%B8%AD%E6%96%87.txt",
        '',
        'abcde',
        '--mix',
        'Content-Type: application/octet-stream',
        'Content-Disposition: attachment; filename*0*=utf-8\'\'%E4%B8%AD%E6%96%87; filename*1*=%E6%96%87%E6%A1%A3.bin',
        'Content-Transfer-Encoding: base64',
        '',
        'aGVsbG8=',
        '--mix',
        'Content-Type: image/png; name="inline-name.png"',
        'Content-Transfer-Encoding: base64',
        '',
        'iVBORw0KGgo=',
        '--mix--',
        '',
      ].join('\r\n'),
      'latin1'
    );
    const parsed = parseMime(raw);
    expect(parsed.text).toBe('see attachments');
    expect(parsed.htmlOnly).toBe(false);
    expect(parsed.attachments).toEqual([
      { filename: 'report.pdf', size: Buffer.from(payload, 'base64').length, contentType: 'application/pdf' },
      { filename: '中文.txt', size: 5, contentType: 'text/plain' },
      { filename: '中文文档.bin', size: 5, contentType: 'application/octet-stream' },
      { filename: 'inline-name.png', size: 8, contentType: 'image/png' },
    ]);
    const serialized = JSON.stringify(parsed);
    expect(serialized).not.toContain(payload);
    expect(serialized).not.toContain('aGVsbG8=');
    expect(serialized).not.toContain('iVBORw0KGgo=');
    expect(serialized).not.toContain('abcde');
    expect(Object.keys(parsed.attachments[0]).sort()).toEqual(['contentType', 'filename', 'size']);
  });

  it('treats attached message/rfc822 as an attachment', () => {
    const raw = Buffer.from(
      [
        'From: a@example.com',
        'Subject: fwd',
        'Content-Type: multipart/mixed; boundary="m"',
        '',
        '--m',
        'Content-Type: text/plain',
        '',
        'body',
        '--m',
        'Content-Type: message/rfc822',
        'Content-Disposition: attachment; filename="inner.eml"',
        '',
        'From: x@example.com',
        'Subject: inner',
        '',
        'inner body',
        '--m--',
        '',
      ].join('\r\n'),
      'latin1'
    );
    const parsed = parseMime(raw);
    expect(parsed.text).toBe('body');
    expect(parsed.attachments).toHaveLength(1);
    expect(parsed.attachments[0].filename).toBe('inner.eml');
    expect(parsed.attachments[0].contentType).toBe('message/rfc822');
    expect(parsed.attachments[0].size).toBeGreaterThan(0);
  });
});

describe('HTML to text fallback', () => {
  it('decodes entities', () => {
    expect(decodeHtmlEntities('a &amp; b &lt;c&gt; &#20013;&#x6587; &copy; &nbsp; &unknown;')).toBe(
      'a & b <c> 中文 ©   &unknown;'
    );
  });

  it('drops script, style, head, hidden elements and tags', () => {
    const html = [
      '<html><head><title>Page title</title><style>p{color:red}</style></head><body>',
      '<!-- comment <p>inside comment</p> -->',
      '<p>Hello <b>world</b></p>',
      '<script>alert("evil")</script>',
      '<noscript>enable js</noscript>',
      '<template><p>template text</p></template>',
      '<svg><text>svg text</text></svg>',
      '<div hidden>hidden attr text</div>',
      '<div style="display: none">display none text</div>',
      '<span style="visibility:hidden">visibility hidden text</span>',
      '<div hidden><p>nested hidden <b>deep</b></p></div>',
      '<p hidden>p hidden</p>',
      '<ul><li>one</li><li>two</li></ul>',
      '<p>Visible &amp; safe</p>',
      '<a href="https://remote.example/track">link text</a>',
      '<img src="https://remote.example/pixel.png" alt="pixel">',
      '</body></html>',
    ].join('');
    const text = htmlToText(html);
    const flat = text.replace(/\n+/g, ' ').replace(/\s+/g, ' ').trim();
    expect(flat).toContain('Hello world');
    expect(flat).toContain('- one');
    expect(flat).toContain('- two');
    expect(flat).toContain('Visible & safe');
    expect(flat).toContain('link text');
    expect(text).not.toContain('Page title');
    expect(text).not.toContain('color:red');
    expect(text).not.toContain('alert');
    expect(text).not.toContain('evil');
    expect(text).not.toContain('enable js');
    expect(text).not.toContain('template text');
    expect(text).not.toContain('svg text');
    expect(text).not.toContain('hidden attr text');
    expect(text).not.toContain('display none text');
    expect(text).not.toContain('visibility hidden text');
    expect(text).not.toContain('nested hidden');
    expect(text).not.toContain('p hidden');
    expect(text).not.toContain('comment');
    expect(text).not.toContain('<');
    expect(text).not.toContain('remote.example');
  });

  it('converts a HTML-only message to plain text and flags htmlOnly', () => {
    const raw = Buffer.from(
      [
        'From: =?UTF-8?B?' + enc('寄件人') + '?= <sender@example.com>',
        'Subject: =?UTF-8?B?' + enc('HTML 通知') + '?=',
        'Date: Wed, 23 Dec 2026 00:00:00 +0000',
        'Content-Type: text/html; charset=utf-8',
        'Content-Transfer-Encoding: quoted-printable',
        '',
        '<html><body><script>steal()</script><style>.x{}</style>',
        '<p>First =E6=AE=B5</p><div hidden>secret</div><p>Second</p>',
        '<img src=3D"https://remote.example/a.png"></body></html>',
        '',
      ].join('\r\n'),
      'latin1'
    );
    const parsed = parseMime(raw);
    expect(parsed.htmlOnly).toBe(true);
    expect(parsed.subject).toBe('HTML 通知');
    expect(parsed.from).toBe('寄件人 <sender@example.com>');
    expect(parsed.text).toContain('First 段');
    expect(parsed.text).toContain('Second');
    expect(parsed.text).not.toContain('steal');
    expect(parsed.text).not.toContain('secret');
    expect(parsed.text).not.toContain('.x{}');
    expect(parsed.text).not.toContain('remote.example');
    expect(parsed.text).not.toContain('<');
  });

  it('prefers the plain-text alternative when both alternatives exist', () => {
    const raw = Buffer.from(
      [
        'From: a@example.com',
        'Subject: alt',
        'Content-Type: multipart/alternative; boundary="alt"',
        '',
        '--alt',
        'Content-Type: text/plain; charset=utf-8',
        '',
        'PLAIN VERSION',
        '--alt',
        'Content-Type: text/html; charset=utf-8',
        '',
        '<p>HTML VERSION</p>',
        '--alt--',
        '',
      ].join('\r\n'),
      'latin1'
    );
    const parsed = parseMime(raw);
    expect(parsed.text).toBe('PLAIN VERSION');
    expect(parsed.htmlOnly).toBe(false);
  });

  it('normalizes whitespace without collapsing paragraph breaks', () => {
    expect(normalizePlainText('a  \r\nb\r\n\r\n\r\n\r\nc\t')).toBe('a\nb\n\nc');
  });
});

it('S421 stops at the mailbox byte limit even before MIME decoding',()=>{
  expect(()=>parseMime(Buffer.alloc(256*1024+1))).toThrow('TOO_LARGE');
});
