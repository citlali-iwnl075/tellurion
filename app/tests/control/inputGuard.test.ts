// @vitest-environment node
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, expect, test, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import { doubleEscape, guardDesktopInput, INPUT_GUARD, type Interrupt } from '../../src/main/control/inputGuard';
import { HELPER_BOOTSTRAP, WINDOWS_POWERSHELL } from '../../src/main/control/windowsHelper';

const launch = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({spawn: launch}));

function setup() {
  const controller = new AbortController();
  const interrupt = vi.fn((reason: Interrupt) => controller.abort(reason));
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(),
    exitCode: null, kill: vi.fn(),
  });
  launch.mockReturnValue(child);
  const contents = new EventEmitter();
  const win = Object.assign(new EventEmitter(), {
    webContents: contents, isDestroyed: () => false, isFocused: vi.fn(() => true),
    getNativeWindowHandle: () => Buffer.from([21,0,0,0,0,0,0,0]),
  });
  const awaitingApproval = vi.fn(() => false);
  const handingOff = vi.fn(() => false);
  const ready = guardDesktopInput({win:win as unknown as BrowserWindow, target:{hwnd:'47',pid:209,stamp:'638412345678900001'}, signal:controller.signal,
    interrupt, awaitingApproval, handingOff});
  const emit = (keys: string) => child.stdout.write(keys);
  const key = (key: string, options = {}) => contents.emit('before-input-event',
    {preventDefault:vi.fn()}, {key,type:'keyDown',...options});
  const mouse = (type: string) => contents.emit('before-mouse-event', {}, {type,movementX:1});
  return {win, child, contents, controller, interrupt, awaitingApproval, handingOff, ready, emit, key, mouse};
}
afterEach(() => {vi.useRealTimers(); vi.clearAllMocks();});

test('Escape uses two distinct OS presses, inclusive 1000 ms, even across tick wrap', () => {
  const press = doubleEscape();
  expect(press(1)).toBe(false);
  expect(press(1002)).toBe(false);
  expect(press(2002)).toBe(true);
  expect(press(2003)).toBe(false);
  expect(press(0xfffffff0)).toBe(false);
  expect(press(8)).toBe(true);
  expect(INPUT_GUARD).toContain('NoRepeat=0x4000');
  expect(INPUT_GUARD).toContain('RegisterHotKey(IntPtr.Zero,1,NoRepeat,Escape)');
  expect(INPUT_GUARD).not.toMatch(/SetWindowsHookEx|GetKeyboardState|ToUnicode|GetKeyNameText|ReadKey/);
});

test('the fixed guard starts on private pipes, receives split/coalesced events and detaches once', async () => {
  const {emit,ready,interrupt,child,contents,win,controller} = setup();
  expect(launch).toHaveBeenCalledWith(WINDOWS_POWERSHELL,expect.arrayContaining([HELPER_BOOTSTRAP]),
    {shell:false,windowsHide:true,stdio:'pipe'});
  expect(child.stdin.read().toString()).toBe(Buffer.from(INPUT_GUARD).toString('base64')+'\n21:47:209:638412345678900001\n');
  emit('REA');
  emit('DY\r\nESC 2000\r\nOK\r\nESC 30');
  const close = await ready;
  expect(interrupt).not.toHaveBeenCalled();
  emit('01\nESC 3100\nMOVE\n');
  expect(controller.signal.reason).toBe('emergency-stop');
  expect(interrupt).toHaveBeenCalledOnce();
  close();
  child.emit('exit');
  expect(child.kill).toHaveBeenCalledOnce();
  expect(contents.listenerCount('before-input-event')).toBe(0);
  expect(contents.listenerCount('before-mouse-event')).toBe(0);
  expect(win.listenerCount('blur')).toBe(0);
});

test.each(['move','pointer outside','wheel','typing','blur','target input'])('local takeover · %s',async mode=>{
  const {emit,ready,key,mouse,win,controller,handingOff,interrupt} = setup();
  emit('READY\n');
  await ready;
  key('Shift');
  key('Alt');
  key('Control');
  key('x',{type:'keyUp'});
  expect(interrupt).not.toHaveBeenCalled();
  if (mode==='move') mouse('mouseMove');
  if (mode==='pointer outside') emit('MOVE\n');
  if (mode==='wheel') mouse('mouseWheel');
  if (mode==='typing') key('普');
  if (mode==='blur') win.emit('blur');
  if (mode==='target input') {
    handingOff.mockReturnValue(true);
    win.emit('blur');
    expect(interrupt).not.toHaveBeenCalled();
    emit('INPUT\n');
  }
  expect(controller.signal.reason).toBe('takeover');
});

test.each(['typing','after decision','lost foreground','hotkey'])('approval is already paused, never a general input exception · %s',async mode=>{
  const {emit,ready,key,mouse,awaitingApproval,win,interrupt} = setup();
  emit('READY\n');
  await ready;
  awaitingApproval.mockReturnValue(true);
  mouse('mouseMove');
  mouse('mouseDown');
  emit('MOVE\n');
  key('Tab');
  key('Enter');
  expect(interrupt).not.toHaveBeenCalled();
  if (mode==='typing') key('a');
  if (mode==='after decision') {awaitingApproval.mockReturnValue(false); mouse('mouseMove');}
  if (mode==='lost foreground') {win.isFocused.mockReturnValue(false); emit('MOVE\n');}
  if (mode==='hotkey') emit('ESC 20\nESC 950\n');
  expect(interrupt).toHaveBeenCalledWith(mode==='hotkey'?'emergency-stop':'takeover');
});

test.each(['abort','exit','unknown','timeout','excess'])('no task without a confirmed input guard · %s',async mode=>{
  vi.useFakeTimers();
  const {emit,ready,controller,child,interrupt} = setup();
  if (mode==='abort') controller.abort();
  if (mode==='exit') child.emit('exit',1);
  if (mode==='unknown') emit('ERR\n');
  if (mode==='timeout') vi.advanceTimersByTime(4001);
  if (mode==='excess') emit('A'.repeat(33));
  await expect(ready).rejects.toThrow(mode==='abort'?'CANCELLED':'UNAVAILABLE');
  expect(child.kill).toHaveBeenCalledOnce();
  expect(interrupt).toHaveBeenCalledTimes(mode==='abort'?0:1);
});

test('a recycled or closed window ends the grant even while idle at approval', async()=>{
  const {ready,emit,awaitingApproval,controller,child} = setup();
  emit('READY\n');
  await ready;
  awaitingApproval.mockReturnValue(true);
  emit('STALE\n');
  expect(controller.signal.reason).toBe('target-changed');
  expect(child.kill).toHaveBeenCalledOnce();
});

test.each(['bad line','stalled','broken pipe','exit'])('loss of emergency input fails closed · %s',async mode=>{
  vi.useFakeTimers();
  const {ready,child,interrupt,emit} = setup();
  emit('READY\n');
  await ready;
  vi.advanceTimersByTime(1250);
  emit('OK\n');
  vi.advanceTimersByTime(1250);
  expect(interrupt).not.toHaveBeenCalled();
  if (mode==='bad line') emit('ESC 4294967296\n');
  if (mode==='stalled') vi.advanceTimersByTime(251);
  if (mode==='broken pipe') child.stdin.emit('error',Error('closed'));
  if (mode==='exit') child.emit('exit',1);
  expect(interrupt).toHaveBeenCalledWith('disconnected');
  expect(child.kill).toHaveBeenCalledOnce();
});
