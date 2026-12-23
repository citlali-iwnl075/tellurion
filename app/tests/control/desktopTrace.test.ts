// @vitest-environment node
// S214 B1: 桌面任务轨迹（摘要、截断、勾选/打码、录制器）纯逻辑单测。
import { test, expect } from 'vitest';
import {
  DESKTOP_TRACE_MAX_CONTROL_NAMES,
  DESKTOP_TRACE_MAX_STEPS,
  buildDesktopTraceStep,
  buildTraceReview,
  clipTraceText,
  hasSuccessfulTraceStep,
  manualSkillContentFromTrace,
  MANUAL_SKILL_MAX_CHARS,
  normalizeTraceReviewInput,
  summarizeDesktopTraceCall,
  type DesktopTrace,
} from '../../src/shared/control/desktopTrace';
import { createDesktopTraceRecorder } from '../../src/main/control/desktopTrace';

const controls = (items: Array<{ role: string; name: string }>) => JSON.stringify(items);

test('summarizes desktop_windows and desktop_look without reading any values', () => {
  expect(
    summarizeDesktopTraceCall('desktop_windows', {}, {
      ok: true,
      result: { ok: true, kind: 'windows', windows: [{ windowId: 'w1', title: 'Notepad' }, { windowId: 'w2', title: 'Excel' }] },
    }),
  ).toEqual({ summary: '查看可用窗口', detail: '可用窗口：Notepad、Excel' });

  const look = summarizeDesktopTraceCall('desktop_look', { windowId: 'w1' }, {
    ok: true,
    result: { ok: true, kind: 'view', viewId: 'v', width: 800, height: 600, controls: controls([{ role: 'button', name: '保存' }, { role: 'edit', name: '文件名' }]) },
  });
  expect(look.summary).toBe('查看窗口控件');
  expect(look.detail).toContain('控件 2 个');
  expect(look.detail).toContain('button「保存」');
  expect(look.detail).toContain('edit「文件名」');
  expect(look.input).toBeUndefined();
});

test('keeps at most 12 control names and marks the rest with a count', () => {
  const many = Array.from({ length: 15 }, (_, i) => ({ role: 'button', name: `按钮${i + 1}` }));
  const look = summarizeDesktopTraceCall('desktop_look', {}, {
    ok: true,
    result: { ok: true, kind: 'view', controls: controls(many) },
  });
  expect(DESKTOP_TRACE_MAX_CONTROL_NAMES).toBe(12);
  expect(look.detail).toContain('控件 15 个');
  expect(look.detail).toContain('按钮12');
  expect(look.detail).not.toContain('按钮13');
  expect(look.detail).toContain('等 15 个');
});

test('malformed or non-array controls fall back to a step without detail', () => {
  expect(summarizeDesktopTraceCall('desktop_look', {}, { ok: true, result: { ok: true, kind: 'view', controls: 'labels' } }))
    .toEqual({ summary: '查看窗口控件' });
  expect(summarizeDesktopTraceCall('desktop_look', {}, { ok: true, result: { ok: true, kind: 'view', controls: '{"a":1}' } }))
    .toEqual({ summary: '查看窗口控件' });
});

test('summarizes desktop_focus and future write tools with maskable input', () => {
  expect(summarizeDesktopTraceCall('desktop_focus', {}, { ok: true, result: { ok: true, kind: 'done' } }))
    .toEqual({ summary: '把目标窗口切到前台' });
  expect(summarizeDesktopTraceCall('desktop_focus', {}, { ok: false, code: 'CANCELLED' }).summary).toBe('切换窗口未成功');

  const type = summarizeDesktopTraceCall('desktop_type', { text: '发票 2026-03' }, { ok: true });
  expect(type).toEqual({ summary: '在窗口里输入文字', detail: '输入 10 个字符', input: '发票 2026-03' });
  expect(summarizeDesktopTraceCall('desktop_keys', { keys: 'Ctrl+S' }, { ok: true }))
    .toEqual({ summary: '按快捷键', input: 'Ctrl+S' });
  expect(summarizeDesktopTraceCall('desktop_open', { target: 'notepad' }, { ok: true }))
    .toEqual({ summary: '打开程序或网址', input: 'notepad' });
  const click = summarizeDesktopTraceCall('desktop_click', { x: 12, y: 34, button: 'left' }, { ok: true });
  expect(click.summary).toBe('点击窗口里的控件或位置');
  expect(click.detail).toBe('位置 (12, 34)，left');
  expect(summarizeDesktopTraceCall('desktop_unknown', {}, { ok: true })).toEqual({ summary: '调用 desktop_unknown' });
});

test('clips text by code points, strips control characters and keeps newlines only in multi-line fields', () => {
  expect(clipTraceText('a\u0007b\nc\u0000', 20, true)).toBe('ab c');
  expect(clipTraceText('a\u0007b\nc', 20, false)).toBe('ab\nc');
  expect(clipTraceText('一二三四五', 3)).toBe('一二三');
  expect(clipTraceText(null, 5)).toBe('');
  expect(clipTraceText(12345, 3)).toBe('123');
  expect(clipTraceText('x'.repeat(500), 10)).toBe('x'.repeat(10));
});

test('buildDesktopTraceStep keeps index/time/ok/code and clips every field', () => {
  const step = buildDesktopTraceStep(3, 123.6, 'desktop_look', {}, { ok: false, code: ' DENIED ' });
  expect(step).toEqual({ index: 3, atMs: 124, tool: 'desktop_look', ok: false, code: 'DENIED', summary: '查看窗口控件未成功' });
  const long = buildDesktopTraceStep(1, -5, 'desktop_' + 'x'.repeat(60), {}, { ok: true });
  expect(long.atMs).toBe(0);
  expect(long.tool.length).toBe(40);
  expect(long.summary.length).toBeLessThanOrEqual(120);
});

test('buildTraceReview drops excluded steps, removes masked input and clips', () => {
  const trace: Pick<DesktopTrace, 'steps'> = {
    steps: [
      { index: 1, atMs: 0, tool: 'desktop_windows', ok: true, summary: '查看可用窗口' },
      { index: 2, atMs: 10, tool: 'desktop_look', ok: true, summary: '查看窗口控件', detail: '控件 1 个：button「保存」' },
      { index: 3, atMs: 20, tool: 'desktop_type', ok: true, summary: '在窗口里输入文字', input: 'secret text' },
    ],
  };
  expect(buildTraceReview(trace)).toEqual({
    steps: [
      { tool: 'desktop_windows', ok: true, summary: '查看可用窗口' },
      { tool: 'desktop_look', ok: true, summary: '查看窗口控件', detail: '控件 1 个：button「保存」' },
      { tool: 'desktop_type', ok: true, summary: '在窗口里输入文字', input: 'secret text' },
    ],
  });
  const reviewed = buildTraceReview(trace, { excluded: [1], masked: [3] });
  expect(reviewed.steps.map((s) => s.tool)).toEqual(['desktop_look', 'desktop_type']);
  expect(reviewed.steps[1].input).toBeUndefined();
  expect(JSON.stringify(reviewed)).not.toContain('secret text');
});

test('normalizeTraceReviewInput accepts valid reviewed steps and rejects bad shapes', () => {
  const ok = normalizeTraceReviewInput({
    steps: [
      { tool: 'desktop_windows', ok: true, summary: ' 查看可用窗口 ' },
      { tool: 'desktop_type', ok: true, summary: '在窗口里输入文字', input: 'abc', extra: 'ignored' },
    ],
  });
  expect(ok).toEqual({
    steps: [
      { tool: 'desktop_windows', ok: true, summary: '查看可用窗口' },
      { tool: 'desktop_type', ok: true, summary: '在窗口里输入文字', input: 'abc' },
    ],
  });
  expect(normalizeTraceReviewInput(null)).toBeNull();
  expect(normalizeTraceReviewInput([])).toBeNull();
  expect(normalizeTraceReviewInput({ steps: [] })).toBeNull();
  expect(normalizeTraceReviewInput({ steps: 'x' })).toBeNull();
  expect(normalizeTraceReviewInput({ steps: [{ tool: '', ok: true, summary: 'x' }] })).toBeNull();
  expect(normalizeTraceReviewInput({ steps: [{ tool: 'desktop_look', ok: 'yes', summary: 'x' }] })).toBeNull();
  expect(normalizeTraceReviewInput({ steps: [{ tool: 'desktop_look', ok: true, summary: '  ' }] })).toBeNull();
  expect(normalizeTraceReviewInput({ steps: [{ tool: 'desktop_look', ok: true, summary: 'x' }, 'bad'] })).toBeNull();
  expect(normalizeTraceReviewInput({ steps: Array.from({ length: DESKTOP_TRACE_MAX_STEPS + 1 }, () => ({ tool: 'desktop_look', ok: true, summary: 'x' })) })).toBeNull();
  const clipped = normalizeTraceReviewInput({ steps: [{ tool: 'desktop_look', ok: true, summary: 'x'.repeat(500), detail: 'y'.repeat(5000), input: 'z'.repeat(2000), code: 'C'.repeat(100) }] });
  expect(clipped!.steps[0].summary.length).toBe(120);
  expect(clipped!.steps[0].detail!.length).toBe(1200);
  expect(clipped!.steps[0].input!.length).toBe(600);
  expect(clipped!.steps[0].code!.length).toBe(40);
});

test('recorder numbers steps, measures elapsed time with the injected clock and caps at 100 steps', () => {
  let now = 1000;
  const recorder = createDesktopTraceRecorder({ userText: '请帮我看一下记事本窗口', partnerId: 'deepseek', targetProgram: 'Notepad.exe', startedAt: 500, now: () => now });
  expect(recorder.stepCount).toBe(0);
  expect(recorder.hasSuccessfulStep).toBe(false);

  now = 1500;
  const first = recorder.record('desktop_windows', {}, { ok: true, result: { ok: true, kind: 'windows', windows: [{ windowId: 'w', title: 'Notepad' }] } });
  expect(first).toEqual({ index: 1, atMs: 1000, tool: 'desktop_windows', ok: true, summary: '查看可用窗口', detail: '可用窗口：Notepad' });
  expect(recorder.hasSuccessfulStep).toBe(true);

  now = 1750;
  expect(recorder.record('desktop_click', { x: 1, y: 2 }, { ok: false, code: 'DENIED' })).toMatchObject({ index: 2, atMs: 1250, ok: false, code: 'DENIED' });
  expect(recorder.stepCount).toBe(2);

  const snap = recorder.snapshot();
  expect(snap.version).toBe(1);
  expect(snap.userText).toBe('请帮我看一下记事本窗口');
  expect(snap.partnerId).toBe('deepseek');
  expect(snap.targetProgram).toBe('Notepad.exe');
  expect(snap.startedAt).toBe(500);
  expect(snap.durationMs).toBe(1250);
  expect(snap.steps.map((s) => s.index)).toEqual([1, 2]);
  (snap.steps[0] as { summary: string }).summary = 'mutated';
  expect(recorder.snapshot().steps[0].summary).toBe('查看可用窗口');

  now = 2000;
  for (let i = 0; i < DESKTOP_TRACE_MAX_STEPS + 5; i++) recorder.record('desktop_look', {}, { ok: true });
  expect(recorder.stepCount).toBe(DESKTOP_TRACE_MAX_STEPS);
  expect(recorder.snapshot().truncated).toBe(true);
  expect(recorder.finish().durationMs).toBe(1500);
});

test('recorder clips user text / partner / program and a failed-only trace has no successful step', () => {
  const recorder = createDesktopTraceRecorder({
    userText: 'u'.repeat(2000), partnerId: 'p'.repeat(200), targetProgram: 't\u0007'.repeat(100), startedAt: 0, now: () => 0,
  });
  recorder.record('desktop_click', {}, { ok: false, code: 'DENIED' });
  const trace = recorder.finish();
  expect(recorder.hasSuccessfulStep).toBe(false);
  expect(hasSuccessfulTraceStep(trace)).toBe(false);
  expect(trace.userText.length).toBe(600);
  expect(trace.partnerId.length).toBe(64);
  expect(trace.targetProgram.length).toBeLessThanOrEqual(80);
  expect(trace.truncated).toBe(false);
  expect(hasSuccessfulTraceStep(null)).toBe(false);
  expect(hasSuccessfulTraceStep(undefined)).toBe(false);
});

test('manualSkillContentFromTrace builds a plain draft from only the reviewed steps (S214 B3)', () => {
  const content = manualSkillContentFromTrace(
    { userText: '把记事本打开', targetProgram: 'notepad.exe' },
    {
      steps: [
        { tool: 'desktop_windows', ok: true, summary: '查看可用窗口', detail: '可用窗口：记事本' },
        { tool: 'desktop_type', ok: true, summary: '在窗口里输入文字', input: '周报' },
        { tool: 'desktop_focus', ok: false, code: 'DENIED', summary: '切换窗口未成功' },
      ],
    }
  );
  expect(content).toContain('# 电脑操作技能草稿');
  expect(content).toContain('目标程序：notepad.exe');
  expect(content).toContain('用户请求：把记事本打开');
  expect(content).toContain('1. 查看可用窗口（桌面工具 `desktop_windows`）');
  expect(content).toContain('- 细节：可用窗口：记事本');
  expect(content).toContain('2. 在窗口里输入文字（桌面工具 `desktop_type`）');
  expect(content).toContain('- 输入文字：周报');
  expect(content).toContain('3. 切换窗口未成功（桌面工具 `desktop_focus`，未成功）');
  expect(content).toContain('何时停下问用户');
  // A step left out of the review never appears in the manual draft either.
  expect(content).not.toContain('desktop_look');
});

test('manualSkillContentFromTrace clips to a size the local skill validator accepts', () => {
  const steps = Array.from({ length: DESKTOP_TRACE_MAX_STEPS }, (_, i) => ({
    tool: 'desktop_look',
    ok: true,
    summary: `第 ${i} 步`,
    detail: '细'.repeat(1200),
  }));
  const content = manualSkillContentFromTrace({ userText: '', targetProgram: 'notepad.exe' }, { steps });
  expect(content.length).toBeLessThanOrEqual(MANUAL_SKILL_MAX_CHARS);
  expect(new TextEncoder().encode(content).length).toBeLessThan(128 * 1024);
  expect(content).toContain('已截断');
});
