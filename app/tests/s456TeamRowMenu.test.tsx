import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { TeamList } from '@/components/TeamList';

const team = (n: number, teamId = 't' + n) => ({ id: 'c' + n, teamId, kind: 'team', name: '团队' + n, memberIds: [], members: [], revision: 1 }) as never;
beforeEach(() => localStorage.setItem('tellurion.locale', 'zh-CN'));
afterEach(() => { cleanup(); localStorage.clear(); });
const show = (over: object = {}) => render(<I18nProvider><TeamList teams={[team(1, 'home'), team(2), team(3)]} active="c1" tags={new Map()}
  partners={[]} tablet={false} close={() => {}} select={() => {}} create={() => {}} edit={() => {}} {...over} /></I18nProvider>);
const open = (n: number) => { fireEvent.click(screen.getByRole('button', { name: `团队${n} 的更多操作` })); return screen.getByRole('menu'); };
const order = () => [...document.querySelectorAll('[data-room-id]')].map((x) => (x as HTMLElement).dataset.roomId);

it('puts pinned teams first and remembers them', () => {
  show();
  fireEvent.click(within(open(3)).getByRole('menuitem', { name: '置顶' }));
  expect(order()).toEqual(['c3', 'c1', 'c2']);
  cleanup();
  show();
  expect(order()).toEqual(['c3', 'c1', 'c2']);
  fireEvent.click(within(open(3)).getByRole('menuitem', { name: '取消置顶' }));
  expect(order()).toEqual(['c1', 'c2', 'c3']);
});

it('opens settings and the archive-or-delete dialog for that team without switching to it', () => {
  const edit = vi.fn(), select = vi.fn();
  show({ edit, select });
  fireEvent.click(within(open(2)).getByRole('menuitem', { name: '重命名和设置' }));
  expect(edit).toHaveBeenCalledWith(expect.objectContaining({ teamId: 't2' }));
  fireEvent.click(within(open(2)).getByRole('menuitem', { name: '归档或删除' }));
  const dialog = screen.getByRole('dialog', { name: '团队2' });
  expect(within(dialog).getByRole('button', { name: '删除团队' })).toBeTruthy();
  fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(select).not.toHaveBeenCalled();
});

it('offers no archive or delete for the built-in team, and Escape closes the menu', () => {
  show();
  const menu = open(1);
  expect(within(menu).queryByRole('menuitem', { name: '归档或删除' })).toBeNull();
  fireEvent.keyDown(menu, { key: 'Escape' });
  expect(screen.queryByRole('menu')).toBeNull();
});
