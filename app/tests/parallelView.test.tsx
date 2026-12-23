import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen, within as withinEl } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { ParallelView, useTeamView } from '@/screens/team/ParallelView';
import { resetPartnerSettings } from '@/lib/partnerSettings';

function renderView(teamId = 'team-a') {
  return render(
    <I18nProvider locale="zh-CN">
      <ParallelView teamId={teamId} />
    </I18nProvider>,
  );
}

describe('ParallelView', () => {
  beforeEach(() => {
    localStorage.clear();
    resetPartnerSettings();
  });
  afterEach(cleanup);

  it('one column per partner, each with its own draft', () => {
    renderView();
    expect(screen.getAllByRole('region')).toHaveLength(4);
    fireEvent.change(screen.getByPlaceholderText('发给Claude…'), { target: { value: 'for claude' } });
    expect((screen.getByPlaceholderText('发给Codex…') as HTMLTextAreaElement).value).toBe('');
    cleanup();
    renderView();
    expect((screen.getByPlaceholderText('发给Claude…') as HTMLTextAreaElement).value).toBe('for claude');
  });

  it('sending adds the line to that column only and clears its box', () => {
    renderView();
    const box = screen.getByPlaceholderText('发给Codex…');
    fireEvent.change(box, { target: { value: '看一下这个' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(within('Codex').getByText('看一下这个')).toBeTruthy();
    expect(within('Claude').queryByText('看一下这个')).toBeNull();
    expect((box as HTMLTextAreaElement).value).toBe('');
  });

  it('maximize shows one column, restore brings the rest back', () => {
    renderView();
    fireEvent.click(within('Gemini').getByRole('button', { name: '放大这一栏' }));
    expect(screen.getAllByRole('region')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: '回到并排' }));
    expect(screen.getAllByRole('region')).toHaveLength(4);
  });

  it('each team remembers its own view', () => {
    const a = renderHook(() => useTeamView('team-a'));
    act(() => a.result.current[1]('parallel'));
    expect(renderHook(() => useTeamView('team-a')).result.current[0]).toBe('parallel');
    expect(renderHook(() => useTeamView('team-b')).result.current[0]).toBe('chat');
  });
});

function within(name: string) {
  return withinEl(screen.getByRole('region', { name }));
}
