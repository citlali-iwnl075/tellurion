// S197 (#1): team chat shows the same workspace-failure hints as the parallel view, reusing the
// `parallel.why.workspace_*` wording. The failure code travels in the activity steps
// (`provider.workspaceMissing` / `provider.workspaceInvalid` / `provider.workspaceTimeout`).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { TeamScreen } from '@/screens/TeamScreen';
import { setServiceBridge } from '@/lib/service';
import { resetDrafts } from '@/lib/drafts';
import { createDemoService, type MemoryService } from '@/mock/memoryService';
import { resetPartnerSettings } from '@/lib/partnerSettings';

let svc: MemoryService;
const ui = () => render(<I18nProvider locale="zh-CN"><TeamScreen /></I18nProvider>);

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

describe('team chat workspace failure hints (S197 #1)', () => {
  it('shows the workspace_missing wording from the team activity failure code', async () => {
    ui();
    await screen.findByRole('textbox');
    act(() => {
      svc.setTeamActivity('tellurion', 'claude', {
        phase: 'failed',
        runId: 'run-wm',
        steps: ['provider.request', 'provider.workspaceMissing'],
      });
    });
    expect(await screen.findByText('这个团队的工作文件夹找不到（可能被移动或删除了）。请到团队设置重新指定。')).toBeTruthy();
    expect(screen.queryByText('上一个任务失败了')).toBeNull();
  });

  it('shows the workspace_invalid and workspace_timeout wording too, then falls back to the generic failure', async () => {
    ui();
    await screen.findByRole('textbox');
    act(() => {
      svc.setTeamActivity('tellurion', 'claude', {
        phase: 'failed',
        runId: 'run-wi',
        steps: ['provider.request', 'provider.workspaceInvalid'],
      });
    });
    expect(await screen.findByText('这个团队的工作文件夹不能用（可能没有访问权限）。请到团队设置换一个。')).toBeTruthy();

    act(() => {
      svc.setTeamActivity('tellurion', 'claude', {
        phase: 'failed',
        runId: 'run-wt',
        steps: ['provider.request', 'provider.workspaceTimeout'],
      });
    });
    expect(await screen.findByText('30 分钟没有回应，已经停止。可以再发一次')).toBeTruthy();

    // A plain failure still uses the generic sentence.
    act(() => {
      svc.setTeamActivity('tellurion', 'claude', {
        phase: 'failed',
        runId: 'run-pf',
        steps: ['provider.request', 'provider.failed'],
      });
    });
    await waitFor(() => expect(screen.getByText('上一个任务失败了')).toBeTruthy());
  });
});
