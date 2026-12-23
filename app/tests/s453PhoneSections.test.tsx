import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { PhoneSectionView, type LoadSection } from '@/mobile/PhoneSections';
import { PhoneTeamRoom } from '@/mobile/PhoneTeamRoom';
import { PhoneLink } from '@/components/PhoneLink';
import { MobileRoot } from '@/mobile/MobileRoot';
import { remember, type PhoneBridge } from '@/mobile/link';
import { phoneSections, type PhoneSection, type PhoneSectionPage, type Progress } from '../src/shared/phone/wire';

const at = Date.UTC(2026, 11, 22, 9, 0);
const next = 'b'.repeat(32);
const pages: { [S in PhoneSection]: PhoneSectionPage<S> } = {
  tasks: { section: 'tasks', items: [
    { id: 't1', title: '整理首页', status: 'in_progress', owner: '甲', description: '先对齐标题', waitingFor: ['定颜色'], updatedAt: at },
    { id: 't2', title: '没有说明的任务', status: 'odd', updatedAt: at },
  ] },
  submissions: { section: 'submissions', items: [{ id: 's1', title: '首页初稿', partner: '乙', version: 2, createdAt: at, summary: '三个版本', files: ['home.md'], clipped: true }] },
  memory: { section: 'memory', items: [{ id: 'm1', text: '按钮用动词', author: '甲', updatedAt: at }], next },
  usage: { section: 'usage', items: [
    { partner: '甲', model: 'model-a', inputTokens: 12345, outputTokens: 0, period: 'day' },
    { partner: '甲', inputTokens: null, outputTokens: 678, period: 'week' },
  ] },
};
const from = (calls: unknown[][] = []): LoadSection => async (section, cursor) => {
  calls.push([section, cursor]);
  return pages[section] as never;
};
const team = (sections?: PhoneSection[]): Progress['teams'][number] => ({
  name: '小组', tasks: [{ title: '整理首页', status: 'in_progress' }], room: { ref: '1'.repeat(24), shared: true, ...(sections ? { sections } : {}) },
});
const room = (sections?: PhoneSection[], load: LoadSection | undefined = from()) => <PhoneTeamRoom locale="zh-CN" team={team(sections)}
  partners={undefined} truncated={false} approvalCount={0} approvals={null} active={0} board={<i>原看板</i>} channel="频道内容"
  files={null} composer={null} saving={false} load={load} />;
const width = (w: number) => { vi.stubGlobal('innerWidth', w); vi.stubGlobal('innerHeight', 900); };

beforeEach(() => width(390));
afterEach(() => { cleanup(); localStorage.clear(); vi.unstubAllGlobals(); });

it('shows only what the computer allows, and reads nothing before a panel is opened', async () => {
  const calls: unknown[][] = [];
  const view = render(room(undefined, from(calls)));
  for (const name of ['提交', '记忆本', '用量']) expect(screen.queryByRole('button', { name })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /任务看板/ }));
  expect(screen.getByText('原看板')).toBeTruthy();
  view.rerender(room(['submissions', 'memory'], from(calls)));
  expect(screen.queryByRole('button', { name: '用量' })).toBeNull();
  expect(calls).toEqual([]);
  fireEvent.click(screen.getByRole('button', { name: '记忆本' }));
  await screen.findByText('按钮用动词');
  expect(calls).toEqual([['memory', undefined]]);
  // Taken back on the computer: the text goes away with the tab.
  view.rerender(room(['submissions'], from(calls)));
  expect(screen.queryByText('按钮用动词')).toBeNull();
  expect(screen.getByText('频道内容').closest('[hidden]')).toBeNull();
});

it('keeps the channel beside the panel on a tablet', async () => {
  width(1200);
  render(room(['tasks', 'usage']));
  fireEvent.click(screen.getByRole('button', { name: '用量' }));
  const panel = screen.getByRole('dialog', { name: '用量' });
  await within(panel).findByText('12,345');
  expect(panel.dataset.panel).toBe('side');
  expect(screen.getByText('频道内容').closest('[hidden]')).toBeNull();
  // Unknown counts must not look like zero.
  expect(within(panel).getByText('没有记录')).toBeTruthy();
  expect(within(panel).getByText('0')).toBeTruthy();
  fireEvent.click(within(panel).getByRole('button', { name: '收起用量' }));
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('opens a task or a submission on tap', async () => {
  render(<PhoneSectionView section="tasks" locale="zh-CN" disabled={false} load={from()} />);
  const row = await screen.findByRole('button', { name: /整理首页/ });
  expect(screen.queryByText('先对齐标题')).toBeNull();
  fireEvent.click(row);
  expect(screen.getByText('先对齐标题')).toBeTruthy();
  expect(screen.getByText('定颜色')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /没有说明的任务/ })).toBeNull();
  cleanup();
  render(<PhoneSectionView section="submissions" locale="zh-CN" disabled={false} load={from()} />);
  fireEvent.click(await screen.findByRole('button', { name: /首页初稿.*第 2 版/ }));
  expect(screen.getByText('home.md')).toBeTruthy();
  expect(screen.getByText('已截短，完整内容请在电脑上看。')).toBeTruthy();
});

it('adds the next page without repeating rows, and can try again after a failure', async () => {
  const load = vi.fn()
    .mockRejectedValueOnce(Error('OFFLINE'))
    .mockResolvedValueOnce(pages.memory)
    .mockResolvedValueOnce({ section: 'memory', items: [...pages.memory.items, { id: 'm2', text: '第二条', updatedAt: at }] });
  render(<PhoneSectionView section="memory" locale="zh-CN" disabled={false} load={load as unknown as LoadSection} />);
  await screen.findByRole('alert');
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await screen.findByText('按钮用动词');
  expect(screen.queryByRole('alert')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '更多' }));
  await screen.findByText('第二条');
  expect(load.mock.calls.map((c) => c[1])).toEqual([undefined, undefined, next]);
  expect(screen.getAllByText('按钮用动词')).toHaveLength(1);
  expect(screen.queryByRole('button', { name: '更多' })).toBeNull();
});

it('says so when a section is empty', async () => {
  render(<PhoneSectionView section="submissions" locale="en" disabled={false} load={(async () => ({ section: 'submissions', items: [] })) as unknown as LoadSection} />);
  await screen.findByText('No submissions yet.');
});

it('reads over the paired connection, and polling goes on afterwards', async () => {
  vi.useFakeTimers();
  const tick = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const binding = { address: '100.70.1.3', pin: 'a'.repeat(32), fingerprint: 'f'.repeat(64), deviceId: 'device-b437389f-71cd-477b-9886-28424437f8e5', generation: 1 };
  const ops: string[] = [];
  let asked: Record<string, unknown> = {};
  const bridge: PhoneBridge = {
    key: async () => ({ publicKey: '04' + 'f'.repeat(128), platform: 'ipados', fingerprint: binding.fingerprint }),
    sign: async () => ({ signature: 'test' }),
    exchange: async ({ body }) => {
      const input = JSON.parse(body);
      ops.push(input.op);
      if (input.op.endsWith('hallenge')) {
        if (input.op === 'sectionChallenge') asked = input;
        return { body: JSON.stringify({ view: 1, deviceId: binding.deviceId, generation: 1, expiresAt: Date.now() + 100000, nonce: 'a'.repeat(64) }) };
      }
      return { body: JSON.stringify(input.op === 'section' ? pages.memory
        : { truncated: false, teams: [team(input.room ? ['memory'] : undefined)] }) };
    },
  };
  vi.stubGlobal('Capacitor', { Plugins: { TellurionPhone: bridge } });
  remember(binding);
  try {
    render(<MobileRoot locale="zh-CN" />);
    await tick(); await tick(10);
    fireEvent.click(document.querySelector('.pt-entry[data-room]')!);
    await tick(); await tick(10);
    fireEvent.click(screen.getByRole('button', { name: '记忆本' }));
    await tick(); await tick(10);
    expect(screen.getByText('按钮用动词')).toBeTruthy();
    expect(asked).toMatchObject({ room: '1'.repeat(24), section: 'memory' });
    const polls = ops.filter((o) => o === 'progress').length;
    await tick(3500);
    expect(ops.filter((o) => o === 'progress').length).toBeGreaterThan(polls);
    expect(ops.filter((o) => o === 'section')).toHaveLength(1);
    expect(screen.getByText('按钮用动词')).toBeTruthy();
  } finally { cleanup(); vi.useRealTimers(); }
});

it('lets the computer grant each section on its own, all off at first', async () => {
  const on = { ok: true as const, data: { enabled: true as const, address: '100.70.1.3', pin: 'a'.repeat(32), rooms: [{ ref: '1'.repeat(24), name: '小组' }], permissions: [] } };
  const run = vi.fn(async () => on);
  render(<PhoneLink run={run as never} locale="zh-CN" devices={[{ id: 'd1', name: '平板', fingerprint: 'f'.repeat(64), generation: 1 } as never]} />);
  await screen.findByText('平板', { exact: false });
  expect(screen.getAllByRole('checkbox').every((b) => !(b as HTMLInputElement).checked)).toBe(true);
  for (const [scope, label] of [['tasks', /^任务详情/], ['submissions', /^提交 ·/], ['memory', /^团队记忆本/], ['usage', /^用量 ·/]] as const) {
    expect(phoneSections).toContain(scope);
    const block = screen.getByText(label).closest('details')!;
    fireEvent.click(block.querySelector('input')!);
    await waitFor(() => expect(run).toHaveBeenLastCalledWith({ deviceId: 'd1', generation: 1, room: '1'.repeat(24), scope, allow: true }));
    await waitFor(() => expect(block.querySelector('fieldset')!.disabled).toBe(false));
  }
});
