import { describe, expect, it } from 'vitest';
import { chartPrompt, minutesPrompt, type TFunction } from '../../src/shared/batch8/officePrompts';

const keys: Record<string, string> = {
  'transcribe.prompt.chart': 'chart {{file}}',
  'transcribe.prompt.minutes': 'minutes {{transcript}} -> {{minutes}}',
  'transcribe.minutesSuffix': '纪要',
};

const fakeT: TFunction = (key, options) => {
  const template = keys[key] ?? key;
  return template.replace(/\{\{(\w+)\}\}/g, (_, name: string) => options?.[name] ?? '');
};

describe('officePrompts', () => {
  it('asks for a chart of the attached table', () => {
    expect(chartPrompt(fakeT, 'sales.xlsx')).toBe('chart sales.xlsx');
  });

  it('turns a transcript path into a sibling minutes path', () => {
    expect(minutesPrompt(fakeT, '/ws/会议录音.逐字稿.md')).toBe(
      'minutes /ws/会议录音.逐字稿.md -> /ws/会议录音.纪要.md'
    );
    expect(minutesPrompt(fakeT, '/ws/会议录音.逐字稿 (1).md')).toBe(
      'minutes /ws/会议录音.逐字稿 (1).md -> /ws/会议录音 (1).纪要.md'
    );
    expect(minutesPrompt(fakeT, 'meeting.transcript.md')).toBe('minutes meeting.transcript.md -> meeting.纪要.md');
    expect(minutesPrompt(fakeT, 'meeting.TRANSCRIPT.md')).toBe('minutes meeting.TRANSCRIPT.md -> meeting.纪要.md');
  });

  it('appends the suffix for names without the transcript marker', () => {
    expect(minutesPrompt(fakeT, '/ws/notes.txt')).toBe('minutes /ws/notes.txt -> /ws/notes.纪要.md');
    expect(minutesPrompt(fakeT, '/ws/noext')).toBe('minutes /ws/noext -> /ws/noext.纪要.md');
    expect(minutesPrompt(fakeT, '/ws/.hidden')).toBe('minutes /ws/.hidden -> /ws/.纪要.md');
  });
});
