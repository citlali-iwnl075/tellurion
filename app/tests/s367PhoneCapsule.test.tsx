// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { capsuleSummary, PhoneCapsule } from '@/mobile/PhoneCapsule';
import type { Progress } from '../src/shared/phone/wire';

const NOW = 1_000_000;
const roomA = 'a'.repeat(24);
const roomB = 'b'.repeat(24);

function lane(partnerId: string, runId: string, approvals: number[] = []) {
  return {
    channelId: 'c', partnerId, name: partnerId, version: '1', runId,
    approvals: approvals.map((expiresAt, i) => ({ id: `${partnerId}-${i}`, expiresAt })) as never,
  };
}

function progress(teams: Progress['teams']): Progress {
  return { teams, truncated: false };
}

afterEach(cleanup);

describe('S367 capsuleSummary', () => {
  it('counts busy lanes and unexpired approvals, targets the team that needs you first', () => {
    const data = progress([
      { name: 'A', tasks: [], room: { ref: roomA, shared: true }, lanes: [lane('claude', 'r1'), lane('codex', '')] },
      { name: 'B', tasks: [], room: { ref: roomB, shared: true }, lanes: [lane('gemini', '', [NOW + 1000, NOW - 1])] },
    ]);
    expect(capsuleSummary(data, NOW)).toEqual({ running: 1, waiting: 1, target: roomB });
  });

  it('falls back to the busy team, and to room summaries when lanes are absent', () => {
    const data = progress([
      { name: 'A', tasks: [], room: { ref: roomA, shared: true, summary: { running: 2, approvals: 0 } } },
    ]);
    expect(capsuleSummary(data, NOW)).toEqual({ running: 2, waiting: 0, target: roomA });
  });

  it('has no target when no team carries a room reference', () => {
    const data = progress([{ name: 'old', tasks: [], lanes: [lane('claude', 'r1')] }]);
    expect(capsuleSummary(data, NOW).target).toBeNull();
  });
});

describe('S367 PhoneCapsule', () => {
  it('stays hidden while nothing is going on', () => {
    const { container } = render(<PhoneCapsule data={progress([{ name: 'A', tasks: [], room: { ref: roomA, shared: true }, lanes: [lane('claude', '')] }])} locale="zh-CN" now={NOW} onOpen={() => {}} />);
    expect(container.querySelector('.phone-capsule')).toBeNull();
  });

  it('shows the counts and opens the team on tap', () => {
    const onOpen = vi.fn();
    const data = progress([
      { name: 'A', tasks: [], room: { ref: roomA, shared: true }, lanes: [lane('claude', 'r1', [NOW + 5000])] },
    ]);
    const { container } = render(<PhoneCapsule data={data} locale="zh-CN" now={NOW} onOpen={onOpen} />);
    expect(container.querySelector('.pet-inline-anchor.phone-capsule-anchor')).not.toBeNull();
    const button = screen.getByRole('button', { name: '打开需要你的团队' });
    expect(button.textContent).toContain('1 位在做事');
    expect(button.textContent).toContain('等你 1');
    fireEvent.click(button);
    expect(onOpen).toHaveBeenCalledWith(roomA);
  });

  it('is mounted on the connected phone screen and styled with reduced-motion fallbacks', () => {
    const link = readFileSync(resolve(__dirname, '../src/renderer/src/mobile/ComputerLink.tsx'), 'utf8');
    const css = readFileSync(resolve(__dirname, '../src/renderer/src/mobile/phoneTeam.css'), 'utf8');
    expect(link).toContain('<PhoneCapsule data={{...data,teams:data.teams.filter(');
    expect(css).toContain('.phone-capsule-anchor.pet-snapping');
    expect(css).toMatch(/prefers-reduced-motion: reduce\)[\s\S]*\.phone-capsule-run i \{ animation: none; \}/);
  });
});
