// 1b (#20): file collisions in the team drawer (files tab) and the three workspace
// failure reasons that use snake_case i18n keys.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { TeamScreen } from '@/screens/TeamScreen';
import { TeamDrawerBody } from '@/screens/team/TeamDrawer';
import { setServiceBridge } from '@/lib/service';
import { resetDrafts } from '@/lib/drafts';
import { createDemoService, type MemoryService } from '@/mock/memoryService';
import { PARTNERS } from '@/mock/data';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { failureKey } from '@/lib/activity';
import type { Collaboration } from '../../protocol/index';

let svc: MemoryService;
const ui = () => render(<I18nProvider locale="zh-CN"><TeamScreen /></I18nProvider>);
const column = (name: string) => screen.getByRole('region', { name });

beforeEach(() => {
  localStorage.clear();
  resetPartnerSettings();
  resetDrafts();
  svc = createDemoService(new Date(2026, 11, 17, 1, 30).getTime());
  setServiceBridge(svc);
});
afterEach(() => {
  cleanup();
  resetDrafts();
  setServiceBridge(undefined);
});

function renderFiles(collab: Collaboration) {
  return render(
    <I18nProvider locale="zh-CN">
      <TeamDrawerBody tab="files" partners={PARTNERS} collab={collab} onMoreBoard={() => {}} />
    </I18nProvider>,
  );
}

describe('file collisions card (1b #20)', () => {
  it('lists files edited by two partners within the window, in plain words', () => {
    const base = svc.collab.get('tellurion')!;
    const collab: Collaboration = {
      ...base,
      submissions: [],
      collisions: [
        { path: 'src/app.ts', partnerIds: ['claude', 'codex'], minutesAgo: 3, editedAt: 0 },
        { path: 'docs/plan.md', partnerIds: ['codex', 'ghost'], minutesAgo: 12, editedAt: 0 },
      ],
    };
    renderFiles(collab);
    expect(screen.getByText('几位伙伴改了同一个文件')).toBeTruthy();
    expect(screen.getByText('src/app.ts：Claude、Codex 在 30 分钟内都改过')).toBeTruthy();
    // Unknown partner ids fall back to the raw id instead of disappearing.
    expect(screen.getByText('docs/plan.md：Codex、ghost 在 30 分钟内都改过')).toBeTruthy();
    expect(screen.getByText('只看得到本频道的改档。同一份文件可能互相覆盖，送出前先确认。')).toBeTruthy();
    // Submissions are empty in this fixture: the empty line stays below the card.
    expect(screen.getByText('还没有提交')).toBeTruthy();
    expect(document.querySelectorAll('.collision-card .collision-line')).toHaveLength(2);
    // S181: each line also shows the partners' small badges; unknown ids fall back to a ghost monogram.
    const lines = document.querySelectorAll('.collision-card .collision-line');
    expect(lines[0].querySelectorAll('.collision-people .p-badge')).toHaveLength(2);
    expect(lines[0].querySelectorAll('.collision-ghost')).toHaveLength(0);
    expect(lines[1].querySelectorAll('.collision-ghost')).toHaveLength(1);
    expect(lines[1].querySelector('.collision-ghost')?.textContent).toBe('G');
    expect(lines[1].querySelectorAll('.collision-people .p-badge')).toHaveLength(1);
  });

  it('shows no card when there are no collisions', () => {
    const base = svc.collab.get('tellurion')!;
    renderFiles({ ...base, collisions: [] });
    expect(screen.queryByText('几位伙伴改了同一个文件')).toBeNull();
    expect(document.querySelector('.collision-card')).toBeNull();
  });

  it('a snapshot without the optional collisions field still renders', () => {
    const base = svc.collab.get('tellurion')!;
    const { collisions: _drop, ...withoutCollisions } = base;
    renderFiles(withoutCollisions as Collaboration);
    expect(screen.queryByText('几位伙伴改了同一个文件')).toBeNull();
  });
});

describe('workspace failure reasons (1b)', () => {
  it('failureKey maps all three workspace reasons to their snake_case keys', () => {
    expect(failureKey('workspaceMissing')).toBe('parallel.why.workspace_missing');
    expect(failureKey('workspaceInvalid')).toBe('parallel.why.workspace_invalid');
    expect(failureKey('workspaceTimeout')).toBe('parallel.why.workspace_timeout');
    expect(failureKey('timeout')).toBe('parallel.why.timeout');
    expect(failureKey('trustRequired')).toBe('parallel.why.trustRequired');
  });

  it('parallel view shows each workspace reason sentence in the column', async () => {
    svc.teamActivities.clear();
    localStorage.setItem('tellurion.teamView.tellurion', 'parallel');
    ui();
    const claude = await waitFor(() => column('Claude'));
    act(() => {
      svc.setActivity('d-tellurion-claude', { phase: 'failed', runId: 'run-w1', steps: ['provider.request', 'provider.workspaceMissing'] });
    });
    let hint = await within(claude).findByRole('alert');
    expect(hint.textContent).toContain('这个团队的工作文件夹找不到（可能被移动或删除了）。请到团队设置重新指定。');

    act(() => {
      svc.setActivity('d-tellurion-claude', { phase: 'failed', runId: 'run-w2', steps: ['provider.request', 'provider.workspaceInvalid'] });
    });
    hint = await within(claude).findByRole('alert');
    expect(hint.textContent).toContain('这个团队的工作文件夹不能用（可能没有访问权限）。请到团队设置换一个。');

    act(() => {
      svc.setActivity('d-tellurion-claude', { phase: 'failed', runId: 'run-w3', steps: ['provider.request', 'provider.workspaceTimeout'] });
    });
    hint = await within(claude).findByRole('alert');
    expect(hint.textContent).toContain('30 分钟没有回应，已经停止。可以再发一次');

    // The generic sentence comes back for a plain failure.
    act(() => {
      svc.setActivity('d-tellurion-claude', { phase: 'failed', runId: 'run-w4', steps: ['provider.request', 'provider.failed'] });
    });
    await within(claude).findByText('上一个任务失败了');
    expect(within(claude).queryByRole('alert')).toBeNull();
  });
});
