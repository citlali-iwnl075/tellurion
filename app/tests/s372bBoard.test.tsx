import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { PhoneTeamRoom } from '@/mobile/PhoneTeamRoom';

function resize(width:number,height=900) {
  vi.stubGlobal('innerWidth',width);
  vi.stubGlobal('innerHeight',height);
  fireEvent(window,new Event('resize'));
}
function room(saving=false) {
  return <PhoneTeamRoom team={{name:'Room',room:{ref:'a'.repeat(24),shared:true},tasks:[]}}
    locale="en" partners={[]} truncated={false} approvalCount={0} approvals={null}
    active={1} board={<input aria-label="action" />} files={null} channel={<p>channel text</p>}
    composer={<textarea aria-label="draft"/>} saving={saving}/>;
}
afterEach(()=>{cleanup();vi.unstubAllGlobals();});

it('keeps both drafts while entering split view, short landscape and phone tabs',()=>{
  resize(820);
  render(room());
  const draft=screen.getByLabelText('draft');
  fireEvent.change(draft,{target:{value:'first'}});
  const opener=screen.getByRole('button',{name:/^Task board/});
  fireEvent.click(opener);
  const action=screen.getByLabelText('action');
  fireEvent.change(action,{target:{value:'second'}});
  for (const [width,height,mode] of [[820,900,'drawer'],[1100,860,'side'],[1366,530,'tab'],[390,820,'tab'],[700,900,'drawer']] as const) {
    resize(width,height);
    expect(document.querySelector('.pt-room')?.getAttribute('data-board')).toBe(mode);
    expect(document.querySelector('.pt-pane')).toHaveProperty('hidden',mode==='tab');
    expect(screen.getByDisplayValue('first')).toBe(draft);
    expect(screen.getByDisplayValue('second')).toBe(action);
  }
  const dialog=screen.getByRole('dialog') as HTMLDialogElement;
  const focus=vi.spyOn(opener,'focus');
  dialog.close=()=>{ dialog.open=false; };
  const close=vi.spyOn(dialog,'close');
  fireEvent.click(screen.getByRole('button',{name:'Close task board'}));
  expect(close.mock.invocationCallOrder[0]).toBeLessThan(focus.mock.invocationCallOrder[0]);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.activeElement).toBe(opener);
});

it('does not close an in-flight action on cancel and returns to the running shortcut',()=>{
  resize(820);
  const view=render(room());
  const shortcut=screen.getByRole('button',{name:/^Running/});
  fireEvent.click(shortcut);
  const cancel=()=>fireEvent(screen.getByRole('dialog'),new Event('cancel',{cancelable:true}));
  view.rerender(room(true));
  cancel();
  expect(screen.getByRole('dialog')).toBeTruthy();
  view.rerender(room());
  cancel();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.activeElement).toBe(shortcut);
});
