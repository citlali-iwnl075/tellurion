import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import zhCN from '@/i18n/locales/zh-CN';
import { BoardCardActions, siblingMoves } from '@/screens/team/BoardCardActions';
import { createDemoService } from '@/mock/memoryService';

beforeEach(() => { localStorage.setItem('tellurion.locale', 'zh-CN'); });
afterEach(() => { localStorage.clear(); cleanup(); });

const rows = ['a', 'b', 'c'].map((id) => ({ id }));

it('works out the neighbour to move in front of', () => {
  expect(siblingMoves(rows, 'a', false)).toEqual({ up: undefined, down: 'c' });
  expect(siblingMoves(rows, 'b', false)).toEqual({ up: 'a', down: null });
  expect(siblingMoves(rows, 'c', false)).toEqual({ up: 'b', down: undefined });
  // More pages below: "to the end" is not where the user thinks it is.
  expect(siblingMoves(rows, 'b', true).down).toBeUndefined();
  expect(siblingMoves(rows, 'gone', false)).toEqual({ up: undefined, down: undefined });
});

it('deletes only after a second, explicit click', async () => {
  const onDelete = vi.fn(async () => false);
  render(<I18nProvider><BoardCardActions title="首页" version={1} hasChildren disabled={false} onMove={vi.fn()} onDelete={onDelete} /></I18nProvider>);
  fireEvent.click(screen.getByRole('button', { name: '删除「首页」' }));
  expect(onDelete).not.toHaveBeenCalled();
  expect(screen.getByText(zhCN['team.board.deleteKeepsChildren'])).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: zhCN['common.cancel'] }));
  expect(onDelete).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '删除「首页」' }));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: zhCN['team.board.delete'] })); });
  expect(onDelete).toHaveBeenCalledTimes(1);
  expect(screen.queryByText(zhCN['team.board.deleteKeepsChildren'])).toBeNull();
});

it('demo service refuses to delete a card others wait for, and keeps the new order', async () => {
  const svc = createDemoService(Date.now());
  const ch = (await svc.channels());
  if (!ch.ok) throw Error('channels');
  const id = ch.data.items.find((c) => c.kind === 'team')!.id;
  const make = async (title: string, deps: string[] | null) => {
    const r = await svc.createTask!(id, `r-${title}`, title, null, deps, null);
    if (!r.ok) throw Error(title);
    const b = await svc.collaboration!(id, null);
    if (!b.ok) throw Error('board');
    return b.data.board.find((x) => x.title === title)!;
  };
  const one = await make('one', null);
  const two = await make('two', [one.id]);
  expect(await svc.deleteTask!(one.id, 'd1', one.updatedAt!)).toMatchObject({ ok: false, code: 'TASK_HAS_DEPENDENTS' });
  expect((await svc.reorderTask!(two.id, 'm1', one.id, two.updatedAt!)).ok).toBe(true);
  const after = await svc.collaboration!(id, null);
  if (!after.ok) throw Error('board');
  const titles = after.data.board.map((x) => x.title);
  expect(titles.indexOf('two')).toBe(titles.indexOf('one') - 1);
});

it('asks again when the card changes while the question is open', async () => {
  const onDelete = vi.fn(async (_version: number) => true);
  const card = (title: string, version: number) => (
    <I18nProvider><BoardCardActions title={title} version={version} hasChildren={false} disabled={false} onDelete={onDelete} /></I18nProvider>
  );
  const view = render(card('首页', 1));
  fireEvent.click(screen.getByRole('button', { name: '删除「首页」' }));
  view.rerender(card('首页改版', 2));
  expect(screen.getByRole('alert').textContent).toContain('首页改版');
  expect(screen.queryByRole('button', { name: zhCN['team.board.delete'] })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: zhCN['team.board.deleteAgain'] }));
  expect(onDelete).not.toHaveBeenCalled();
  // The second half of a double click lands on the button that just appeared.
  fireEvent.click(screen.getByRole('button', { name: zhCN['team.board.delete'] }), { detail: 2 });
  expect(onDelete).not.toHaveBeenCalled();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: zhCN['team.board.delete'] }), { detail: 1 }); });
  expect(onDelete).toHaveBeenCalledWith(2);
});
