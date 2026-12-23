// @vitest-environment jsdom
// S425: ProgramUpdates no longer swallows a failed state() read, and survives rows that omit a program.
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '@/i18n';
import { UpdatesCard } from '@/components/UpdatesCard';
import type { ProgramBridge, ProgramState } from '../src/shared/programUpdates';
import type { UpdateBridge, UpdateState } from '../src/shared/updates';

afterEach(() => {
  cleanup();
  delete (window as unknown as { tellurion?: unknown }).tellurion;
});

function updateBridge(): UpdateBridge {
  const initial: UpdateState = { phase: 'idle', automatic: false };
  return {
    state: vi.fn(async () => initial),
    setAutomatic: vi.fn(async () => initial),
    ignore: vi.fn(async () => initial),
    check: vi.fn(async () => initial),
    download: vi.fn(async () => initial),
    install: vi.fn(async () => initial),
    onChange: vi.fn(() => () => {}),
  };
}

function installPrograms(state: ProgramBridge['state']) {
  const bridge: ProgramBridge = {
    state,
    check: vi.fn(async () => null),
    setAutomatic: vi.fn(async () => null),
    onChange: vi.fn(() => () => {}),
    onCatalog: vi.fn(() => () => {}),
  };
  (window as unknown as { tellurion?: unknown }).tellurion = {
    platform: 'win32',
    isDesktop: true,
    onNavigate: () => () => {},
    programUpdates: bridge,
  };
  return bridge;
}

async function ui() {
  render(<I18nProvider locale="zh-CN"><UpdatesCard bridge={updateBridge()} /></I18nProvider>);
  await act(async () => {});
}

describe('S425 ProgramUpdates', () => {
  it('shows a plain alert when reading the program state fails instead of hiding silently', async () => {
    installPrograms(vi.fn(async () => { throw new Error('ipc down'); }));
    await ui();
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('未能检查，请稍后再试'));
  });

  it('treats a null state as a failed read too', async () => {
    installPrograms(vi.fn(async () => null));
    await ui();
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('未能检查，请稍后再试'));
  });

  it('renders the rows it gets and skips a program missing from rows without crashing', async () => {
    const partial = {
      automatic: true,
      rows: {
        claude: { phase: 'current', version: '2.0.0' },
        codex: { phase: 'current', version: '1.1.0' },
      },
    } as unknown as ProgramState;
    installPrograms(vi.fn(async () => partial));
    await ui();
    await waitFor(() => expect(screen.getByText(/Claude Code/)).toBeTruthy());
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText(/Antigravity CLI/)).toBeNull();
  });
});
