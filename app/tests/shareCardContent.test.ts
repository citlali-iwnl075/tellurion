import { describe, expect, it } from 'vitest';
import type { Channel, Message, RunSteps } from '../../protocol/index';
import type { MessageKey } from '@/i18n/locales/zh-CN';
import zhCN from '@/i18n/locales/zh-CN';
import {
  buildShareContent,
  buildSharePayload,
  firstLineTitle,
  processOfRun,
  redactShareText,
  shareCopyText,
  shareFileStamp,
  shareFileName,
  shareQuestions,
  visibleAnswerText,
  type ShareT,
} from '@/lib/shareCard';
import {
  DEFAULT_SHARE_CARD_OPTIONS,
  SHARE_CARD_MAX_COPY_TEXT,
  SHARE_CARD_MAX_TEXT,
  SHARE_CARD_WIDTH,
  parseShareCardOptions,
  parseShareCardPayload,
  parseShareCardSize,
  sanitizeShareFileName,
  shareCardIsTooLarge,
} from '../src/shared/shareCard';

const messages = zhCN as unknown as Record<string, string>;
const t = ((key: MessageKey, vars?: Record<string, string | number>) => {
  let s = messages[key] ?? key;
  if (vars) for (const [k, v] of Object.entries(vars)) s = s.replace(`{{${k}}}`, String(v));
  return s;
}) as ShareT;

const TEAM: Channel = { id: 'ch-team', teamId: 'team-1', kind: 'team', name: '研发', channelSeq: 3 };
const DIRECT: Channel = { id: 'ch-direct', teamId: '', kind: 'direct', name: '小明', channelSeq: 1 };

function msg(partial: Partial<Message>): Message {
  return {
    id: 'm1',
    channelId: 'ch-team',
    channelSeq: 1,
    authorId: 'partner-claude',
    authorName: '小明',
    avatar: '',
    deviceId: 'dev',
    text: '',
    createdAt: 1_700_000_000_000,
    requestId: 'r1',
    ...partial,
  };
}

function run(partial: Partial<RunSteps>): RunSteps {
  return {
    runId: 'run1',
    replyId: 'm1',
    messageId: 'm1',
    partnerId: 'claude',
    phase: 'completed',
    thinkingSeconds: 0,
    steps: [],
    startedAt: null,
    completedAt: 0,
    ...partial,
  };
}

const baseInput = () => ({
  answer: msg({ text: '答案在这。' }),
  question: msg({ id: 'q1', authorId: 'me', text: '第一个问题？' }),
  speaker: '小明',
  meta: 'claude-sonnet-4 · 思考',
  run: null,
  dateLabel: '2026年12月18日',
  channel: TEAM,
  t,
});

describe('S162 share card redaction', () => {
  it('turns Windows and Unix home directories into ~ and keeps the rest of the path', () => {
    expect(redactShareText('见 C:\\Users\\bob\\proj\\app.ts 与 C:/Users/alice/x')).toBe('见 ~\\proj\\app.ts 与 ~/x');
    expect(redactShareText('打开 /Users/alice/work/a.md 和 /home/bob/.bashrc')).toBe('打开 ~/work/a.md 和 ~/.bashrc');
  });

  it('does not touch a path that merely contains "home" as a later segment', () => {
    expect(redactShareText('/opt/home/brew/bin')).toBe('/opt/home/brew/bin');
  });

  it('masks URL credentials, Bearer/Basic tokens and Authorization headers', () => {
    expect(redactShareText('https://user:pass@example.com/a?x=1')).toBe('https://***@example.com/a?x=1');
    expect(redactShareText('头：Bearer eyJhbGciOi.payload.sig')).toBe('头：Bearer ***');
    expect(redactShareText('Authorization: Bearer abcdef123456')).toBe('Authorization: ***');
    expect(redactShareText('authorization=Basic dXNlcjpwYXNz')).toBe('authorization=***');
  });

  it('masks named secrets and well-known key shapes', () => {
    expect(redactShareText('api_key: sk-abcdef123456')).toBe('api_key: ***');
    expect(redactShareText('token=abc123xyz')).toBe('token=***');
    expect(redactShareText('password = "hunter2"')).toBe('password = ***');
    expect(redactShareText('key sk-proj-ABCDEF1234567890 done')).toBe('key sk-proj-*** done');
    expect(redactShareText('ghp_abcdefghijklmnop')).toBe('ghp_***');
    expect(redactShareText('AIzaSyA1234567890abcdefghij')).toBe('AIza***');
    expect(redactShareText('AKIAABCDEFGHIJKLMNOP')).toBe('AKIA***');
  });

  it('leaves ordinary prose, numbers and paths alone', () => {
    const plain = '3 步没走完，文件在 D:\\work\\tellurion\\app 里，端口 8080。';
    expect(redactShareText(plain)).toBe(plain);
  });
});

describe('S162 share card content', () => {
  it('takes the first non-empty line as the title, collapses spaces and truncates with an ellipsis', () => {
    expect(firstLineTitle('\n\n  帮我  看看   这个问题  \n第二行')).toBe('帮我 看看 这个问题');
    expect(firstLineTitle('')).toBe('');
    const long = '一'.repeat(120);
    const out = firstLineTitle(long);
    expect(Array.from(out)).toHaveLength(80);
    expect(out.endsWith('…')).toBe(true);
  });

  it('shows the reply body without team-only blocks, and the raw text in direct chats', () => {
    const raw = '先说明一下。\n【提问】要用哪一个？\n- 甲\n- 乙\n【/提问】\n【记忆提议】用户喜欢简短回答【/记忆提议】';
    expect(visibleAnswerText(msg({ text: raw }), TEAM)).toBe('先说明一下。');
    expect(visibleAnswerText(msg({ text: raw, imported: true }), TEAM)).toBe(raw);
    expect(visibleAnswerText(msg({ text: raw }), DIRECT)).toBe(raw);
    expect(visibleAnswerText(msg({ text: raw }), null)).toBe(raw);
  });

  it('builds the poster payload: redacted question + note, redacted answer, redacted title fallback', () => {
    const input = {
      ...baseInput(),
      question: msg({
        id: 'q1',
        authorId: 'me',
        text: '看看 C:\\Users\\bob\\a.txt\nBearer tok_12345 怎么回事？',
        attachments: [
          { id: 'a1', name: 'a.txt', mime: 'text/plain', bytes: 10, kind: 'text' },
          { id: 'a2', name: 'b.png', mime: 'image/png', bytes: 20, kind: 'image' },
        ] as Message['attachments'],
      }),
      answer: msg({ text: '结果在 /home/bob/out.txt 里。' }),
    };
    const payload = buildSharePayload(input);
    expect(payload).toMatchObject({
      version: 1,
      title: '看看 ~\\a.txt',
      speaker: '小明',
      dateLabel: '2026年12月18日',
      meta: 'claude-sonnet-4 · 思考',
      question: '看看 ~\\a.txt\nBearer *** 怎么回事？',
      questionNote: '附件 2 个',
      answer: '结果在 ~/out.txt 里。',
      process: null,
    });
    // The payload the renderer builds always passes main's strict parser.
    expect(parseShareCardPayload(payload)).toEqual(payload);
  });

  it('falls back to "speaker · date" when there is no question (or no attachments note)', () => {
    const noQuestion = buildSharePayload({ ...baseInput(), question: null });
    expect(noQuestion.title).toBe('小明 · 2026年12月18日');
    expect(noQuestion.question).toBeNull();
    expect(noQuestion.questionNote).toBeNull();

    const withQuestion = buildSharePayload({ ...baseInput(), question: msg({ text: '只有文字' }) });
    expect(withQuestion.question).toBe('只有文字');
    expect(withQuestion.questionNote).toBeNull();

    const blankQuestion = buildSharePayload({ ...baseInput(), question: msg({ text: '   \n  ' }) });
    expect(blankQuestion.question).toBeNull();
    expect(blankQuestion.title).toBe('小明 · 2026年12月18日');
  });

  it('summarises the run as thinking time + step labels with counts, in order', () => {
    const r = run({
      thinkingSeconds: 7,
      steps: ['provider.request', 'provider.reply', 'provider.request', 'custom.tool', 'custom.tool'],
    });
    const process = processOfRun(r, t);
    expect(process).not.toBeNull();
    expect(process!.title).toBe('做了什么');
    const chips = process!.chips;
    expect(chips[0]).toEqual({ text: '思考 7 秒', count: 0 });
    // every distinct label once, with how often it appeared
    const counts = Object.fromEntries(chips.slice(1).map((c) => [c.text, c.count]));
    expect(Object.values(counts).reduce((a, b) => a + b, 0)).toBe(5);
    expect(chips.map((c) => c.text)).toContain('custom.tool');
    expect(counts['custom.tool']).toBe(2);
    // same label always merges into one chip
    expect(new Set(chips.map((c) => c.text)).size).toBe(chips.length);
  });

  it('returns no process when the run has neither thinking time nor steps', () => {
    expect(processOfRun(null, t)).toBeNull();
    expect(processOfRun(run({ thinkingSeconds: 0, steps: [] }), t)).toBeNull();
  });

  it('copies a Markdown draft: question quoted, then the answer (both already redacted)', () => {
    const payload = buildSharePayload({ ...baseInput(), question: msg({ text: '第一行\n第二行' }) });
    expect(shareCopyText(payload)).toBe('> 第一行\n> 第二行\n\n答案在这。');
    const noQ = buildSharePayload({ ...baseInput(), question: null });
    expect(shareCopyText(noQ)).toBe('答案在这。');
  });

  it('builds the dialog content with a stamped, localized file name', () => {
    const when = new Date(2026, 11, 18, 15, 30, 5);
    expect(shareFileStamp(when)).toBe('20261218-1530');
    expect(shareFileName('20261218-1530', t)).toBe('分享卡-20261218-1530.png');
    const content = buildShareContent(baseInput(), when);
    expect(content.fileName).toBe('分享卡-20261218-1530.png');
    expect(content.text).toBe('> 第一个问题？\n\n答案在这。');
    expect(content.payload.answer).toBe('答案在这。');
  });
});

describe('S162 share payload checks (shared with main)', () => {
  const good = () =>
    buildSharePayload({
      ...baseInput(),
      run: run({ thinkingSeconds: 3, steps: ['provider.request'] }),
      question: msg({ text: '问题' }),
    });

  it('accepts the renderer-built payload and options unchanged', () => {
    const payload = good();
    expect(parseShareCardPayload(payload)).toEqual(payload);
    expect(parseShareCardOptions({ theme: 'dark', showQuestion: false, showProcess: true })).toEqual({
      theme: 'dark',
      showQuestion: false,
      showProcess: true,
    });
    expect(DEFAULT_SHARE_CARD_OPTIONS).toEqual({ theme: 'light', showQuestion: true, showProcess: true });
  });

  it('rejects malformed payloads instead of coercing them', () => {
    const bad = (mutate: (p: Record<string, unknown>) => void) => {
      const p: Record<string, unknown> = { ...good() };
      mutate(p);
      return parseShareCardPayload(p);
    };
    expect(parseShareCardPayload(null)).toBeNull();
    expect(parseShareCardPayload('x')).toBeNull();
    expect(parseShareCardPayload([])).toBeNull();
    expect(bad((p) => (p.version = 2))).toBeNull();
    expect(bad((p) => (p.title = ''))).toBeNull();
    expect(bad((p) => (p.title = 'x'.repeat(301)))).toBeNull();
    expect(bad((p) => (p.answer = 42))).toBeNull();
    expect(bad((p) => (p.answer = 'x'.repeat(SHARE_CARD_MAX_TEXT + 1)))).toBeNull();
    expect(bad((p) => (p.meta = 7))).toBeNull();
    expect(bad((p) => (p.question = undefined))).toBeNull();
    expect(bad((p) => ((p.question = null), (p.questionNote = '附件 1 个')))).toBeNull();
    expect(bad((p) => (p.process = { title: '做了什么', chips: 'x' }))).toBeNull();
    expect(bad((p) => (p.process = { title: '做了什么', chips: [{ text: 'x', count: -1 }] }))).toBeNull();
    expect(bad((p) => (p.process = { title: '做了什么', chips: [{ text: 'x', count: 1.5 }] }))).toBeNull();
    expect(bad((p) => (p.process = { title: '做了什么', chips: [{ text: '', count: 1 }] }))).toBeNull();
    expect(bad((p) => (p.process = { title: '', chips: [] }))).toBeNull();
    expect(bad((p) => (p.process = { title: 't', chips: new Array(41).fill({ text: 'x', count: 1 }) }))).toBeNull();
  });

  it('rejects malformed options and sizes', () => {
    expect(parseShareCardOptions(null)).toBeNull();
    expect(parseShareCardOptions({ theme: 'paper', showQuestion: true, showProcess: true })).toBeNull();
    expect(parseShareCardOptions({ theme: 'light', showQuestion: 1, showProcess: true })).toBeNull();
    expect(parseShareCardOptions({ theme: 'light', showQuestion: true })).toBeNull();

    expect(parseShareCardSize({ width: SHARE_CARD_WIDTH, height: 512.4 })).toEqual({ width: SHARE_CARD_WIDTH, height: 512 });
    expect(parseShareCardSize({ width: SHARE_CARD_WIDTH - 1, height: 512 })).toBeNull();
    expect(parseShareCardSize({ width: SHARE_CARD_WIDTH, height: 0 })).toBeNull();
    expect(parseShareCardSize({ width: SHARE_CARD_WIDTH, height: 99_999 })).toBeNull();
    expect(parseShareCardSize({ width: SHARE_CARD_WIDTH, height: Number.NaN })).toBeNull();
    expect(parseShareCardSize(null)).toBeNull();
  });

  it('sanitizes the suggested file name: no path separators, always .png, never empty', () => {
    expect(sanitizeShareFileName('分享卡-20261218-1530.png')).toBe('分享卡-20261218-1530.png');
    expect(sanitizeShareFileName('..\\..\\evil/name')).toBe('name.png');
    expect(sanitizeShareFileName('a:b*c?d"e<f>g|h.png')).toBe('a b c d e f g h.png');
    expect(sanitizeShareFileName('report.txt')).toBe('report.txt.png');
    expect(sanitizeShareFileName('REPORT.PNG')).toBe('REPORT.PNG');
    expect(sanitizeShareFileName('')).toBe('Tellurion-share.png');
    expect(sanitizeShareFileName(null)).toBe('Tellurion-share.png');
    expect(sanitizeShareFileName('   ')).toBe('Tellurion-share.png');
    expect(sanitizeShareFileName('...')).toBe('Tellurion-share.png');
    expect(sanitizeShareFileName('a\u0000b\u001fc')).toBe('a b c.png');
    const long = sanitizeShareFileName('长'.repeat(200));
    expect(long.length).toBeLessThanOrEqual(80);
    expect(long.endsWith('.png')).toBe(true);
  });
});

describe('shareQuestions', () => {
  it('pairs each partner reply with the nearest earlier message the user wrote', () => {
    const list = [
      msg({ id: 'u1', authorId: 'owner', text: '第一问' }),
      msg({ id: 'a1', authorId: 'partner-claude', text: '第一答' }),
      msg({ id: 'a1b', authorId: 'partner-claude', text: '补充' }),
      msg({ id: 'u2', authorId: 'owner', text: '第二问' }),
      msg({ id: 'a2', authorId: 'partner-codex', text: '第二答' }),
    ];
    const map = shareQuestions(list);
    expect(map.get('a1')?.id).toBe('u1');
    expect(map.get('a1b')?.id).toBe('u1');
    expect(map.get('a2')?.id).toBe('u2');
    expect(map.has('u1')).toBe(false);
    expect(map.has('u2')).toBe(false);
  });

  it('skips system notices and summary rows instead of taking them as the question', () => {
    const list = [
      msg({ id: 'u1', authorId: 'owner', text: '真正的提问' }),
      msg({ id: 's1', authorId: 'owner', kind: 'summary_request', text: '请小克总结这一轮讨论' }),
      msg({ id: 'sum1', authorId: 'partner-claude', kind: 'summary', text: '总结正文' }),
      msg({ id: 'a1', authorId: 'partner-claude', text: '回答' }),
      msg({ id: 'sys', authorId: 'system', text: '系统通知' }),
      msg({ id: 'a2', authorId: 'partner-codex', text: '另一个回答' }),
    ];
    const map = shareQuestions(list);
    expect(map.get('a1')?.id).toBe('u1');
    expect(map.get('a2')?.id).toBe('u1');
    expect(map.has('sum1')).toBe(false);
    expect(map.has('sys')).toBe(false);
  });

  it('leaves replies before any user message unpaired', () => {
    const list = [
      msg({ id: 'a0', authorId: 'partner-claude', text: '开场白' }),
      msg({ id: 'u1', authorId: 'owner', text: '问' }),
      msg({ id: 'a1', authorId: 'partner-claude', text: '答' }),
    ];
    const map = shareQuestions(list);
    expect(map.has('a0')).toBe(false);
    expect(map.get('a1')?.id).toBe('u1');
  });
});

describe('S162 self-review guards', () => {
  it('keeps a chip with emoji step labels within what main accepts (UTF-16 units)', () => {
    const steps = ['\u{1F680}'.repeat(80), '思考中\u{1F680}'.repeat(30)];
    const payload = buildSharePayload({
      answer: msg({ id: 'a', authorId: 'partner-claude', text: '答' }),
      question: null,
      speaker: '小克',
      meta: null,
      run: { thinkingSeconds: 0, steps },
      channel: null,
      dateLabel: '2026年12月18日',
      t,
    });
    expect(payload.process?.chips.length).toBe(2);
    for (const chip of payload.process?.chips ?? []) expect(chip.text.length).toBeLessThanOrEqual(60);
    expect(parseShareCardPayload(payload)).not.toBeNull();
  });

  it('worst-case copied text (max question quoted line by line + max answer) stays within SHARE_CARD_MAX_COPY_TEXT', () => {
    const longQuestion = 'a\n'.repeat(SHARE_CARD_MAX_TEXT / 2 - 1) + 'a';
    expect(longQuestion.length).toBe(SHARE_CARD_MAX_TEXT - 1);
    const payload = buildSharePayload({
      answer: msg({ id: 'a', authorId: 'partner-claude', text: 'x'.repeat(SHARE_CARD_MAX_TEXT) }),
      question: { ...msg({ id: 'q', authorId: 'owner', text: longQuestion }), attachments: [{ id: 'f', name: 'a', kind: 'file' } as never] },
      speaker: '小克',
      meta: null,
      run: null,
      channel: null,
      dateLabel: '2026年12月18日',
      t,
    });
    const text = shareCopyText(payload);
    expect(text.startsWith('> a\n> a')).toBe(true);
    expect(text.length).toBeLessThanOrEqual(SHARE_CARD_MAX_COPY_TEXT);
  });
});

describe('shareCardIsTooLarge', () => {
  it('is true only for a well-formed size taller than the cap', () => {
    expect(shareCardIsTooLarge({ width: 390, height: 12001 })).toBe(true);
    expect(shareCardIsTooLarge({ width: 390, height: 12000 })).toBe(false);
    expect(shareCardIsTooLarge({ width: 100, height: 12001 })).toBe(false);
    expect(shareCardIsTooLarge({ width: 390, height: Number.NaN })).toBe(false);
    expect(shareCardIsTooLarge({ width: 390, height: '12001' })).toBe(false);
    expect(shareCardIsTooLarge(null)).toBe(false);
    expect(shareCardIsTooLarge([])).toBe(false);
  });
});
