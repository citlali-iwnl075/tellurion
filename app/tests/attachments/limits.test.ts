// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  ATTACHMENT_TYPES,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_EXCERPT_BYTES,
  MAX_MESSAGE_ATTACHMENT_BYTES,
  MAX_MESSAGE_EXCERPT_BYTES,
  MAX_NAME_CHARS,
  attachmentType,
  checkBatch,
  extensionOf,
} from '../../src/main/attachments/limits';

const MiB = 1024 * 1024;
const KiB = 1024;

describe('attachment limits', () => {
  it('uses the limits agreed in the design (§6)', () => {
    expect(MAX_ATTACHMENT_BYTES).toBe(20 * MiB);
    expect(MAX_ATTACHMENTS_PER_MESSAGE).toBe(5);
    expect(MAX_MESSAGE_ATTACHMENT_BYTES).toBe(50 * MiB);
    expect(MAX_EXCERPT_BYTES).toBe(32 * KiB);
    expect(MAX_MESSAGE_EXCERPT_BYTES).toBe(64 * KiB);
    expect(MAX_NAME_CHARS).toBe(200);
  });
});

describe('attachment type whitelist', () => {
  it('classifies plain text, code, office and image extensions', () => {
    for (const ext of ['txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'jsonl', 'yaml', 'yml', 'xml', 'log', 'ini', 'toml', 'html', 'htm']) {
      expect(attachmentType(`a.${ext}`)).toMatchObject({ kind: 'text' });
    }
    for (const ext of ['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py', 'rs', 'go', 'java', 'kt', 'swift', 'c', 'h', 'cc', 'cpp', 'hpp', 'cs', 'rb', 'php', 'sh', 'sql', 'css', 'scss', 'vue']) {
      expect(attachmentType(`a.${ext}`)).toMatchObject({ kind: 'text' });
    }
    for (const ext of ['docx', 'xlsx', 'pptx']) {
      expect(attachmentType(`a.${ext}`)).toMatchObject({ kind: 'office' });
    }
    for (const ext of ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp']) {
      expect(attachmentType(`a.${ext}`)).toMatchObject({ kind: 'image' });
    }
    // S426: PDF is accepted now.
    expect(attachmentType('a.pdf')).toMatchObject({ kind: 'pdf', mime: 'application/pdf' });
    expect(attachmentType('a.PDF')).toMatchObject({ kind: 'pdf', mime: 'application/pdf' });
    expect(ATTACHMENT_TYPES.png?.mime).toBe('image/png');
    expect(ATTACHMENT_TYPES.docx?.mime).toContain('wordprocessingml');
  });

  it('is case insensitive and ignores the directory part', () => {
    expect(extensionOf('Report.PNG')).toBe('png');
    expect(extensionOf('/tmp/dir/a.Bak.TXT')).toBe('txt');
    expect(attachmentType('C:\\Users\\me\\PHOTO.JPG')).toMatchObject({ kind: 'image' });
    expect(attachmentType('Notes.MD')).toMatchObject({ kind: 'text' });
    expect(attachmentType('Deck.PPTX')).toMatchObject({ kind: 'office' });
  });

  it('rejects executables, archives, svg, audio and files without a real extension', () => {
    for (const name of [
      'setup.exe',
      'run.EXE',
      'run.bat',
      'run.cmd',
      'script.ps1',
      'macro.vbs',
      'lib.dll',
      'app.msi',
      'link.lnk',
      'tool.jar',
      'bundle.zip',
      'archive.rar',
      'archive.7z',
      'archive.tar',
      'archive.gz',
      'logo.svg',
      'song.mp3',
      'voice.wav',
      'README',
      'noext.',
      '.txt',
      '.png',
    ]) {
      expect(attachmentType(name), name).toBeNull();
    }
  });

  it('does not treat prototype keys as allowed extensions', () => {
    expect(attachmentType('a.constructor')).toBeNull();
    expect(attachmentType('a.__proto__')).toBeNull();
    expect(extensionOf('a.toString')).toBe('tostring');
    expect(attachmentType('a.toString')).toBeNull();
  });
});

describe('per-message batch check', () => {
  it('accepts an empty batch and batches up to 5 files / 50 MiB', () => {
    expect(checkBatch([])).toEqual({ ok: true, data: { count: 0, totalBytes: 0 } });
    expect(checkBatch([{ bytes: 1 }, { bytes: 2 }, { bytes: 3 }, { bytes: 4 }, { bytes: 5 }])).toEqual({
      ok: true,
      data: { count: 5, totalBytes: 15 },
    });
    expect(checkBatch([{ bytes: MAX_ATTACHMENT_BYTES }, { bytes: MAX_ATTACHMENT_BYTES }, { bytes: 10 * MiB }])).toEqual({
      ok: true,
      data: { count: 3, totalBytes: 50 * MiB },
    });
    expect(checkBatch([{ bytes: 0 }])).toEqual({ ok: true, data: { count: 1, totalBytes: 0 } });
  });

  it('rejects a sixth file', () => {
    const six = Array.from({ length: 6 }, () => ({ bytes: 1 }));
    expect(checkBatch(six)).toEqual({ ok: false, code: 'TOO_MANY_ATTACHMENTS' });
  });

  it('rejects a single file over 20 MiB', () => {
    expect(checkBatch([{ bytes: MAX_ATTACHMENT_BYTES + 1 }])).toEqual({ ok: false, code: 'TOO_LARGE' });
  });

  it('rejects a batch one byte over 50 MiB', () => {
    expect(
      checkBatch([{ bytes: 20 * MiB }, { bytes: 20 * MiB }, { bytes: 10 * MiB + 1 }])
    ).toEqual({ ok: false, code: 'TOTAL_LARGE' });
  });

  it('rejects nonsensical byte counts', () => {
    expect(checkBatch([{ bytes: -1 }])).toEqual({ ok: false, code: 'INVALID_SIZE' });
    expect(checkBatch([{ bytes: Number.NaN }])).toEqual({ ok: false, code: 'INVALID_SIZE' });
    expect(checkBatch([{ bytes: 1.5 }])).toEqual({ ok: false, code: 'INVALID_SIZE' });
    expect(checkBatch([{ bytes: Number.POSITIVE_INFINITY }])).toEqual({ ok: false, code: 'INVALID_SIZE' });
  });
});
