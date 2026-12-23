// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createPet, destroyPet, registerPetIpc } from '../src/main/pet';

const mock = vi.hoisted(() => ({
  listeners: new Map<string, (...args: unknown[]) => void>(),
  saved: { visible: true, right: -746, bottom: 320 },
  bounds: { x: 0, y: 0, width: 54, height: 60 },
  main: {}, pet: {}, write: vi.fn(), move: vi.fn(),
}));
vi.mock('node:fs', () => ({
  readFileSync: () => JSON.stringify(mock.saved),
  writeFileSync: (_path: string, value: string) => mock.write(JSON.parse(value)),
}));
vi.mock('../src/main/ipcGuard', () => ({ senderIs: (e: unknown, w: unknown) => e === w }));
vi.mock('electron', () => {
  const primary = { workArea: { x: 0, y: 0, width: 1200, height: 800 } };
  const other = { workArea: { x: -800, y: 0, width: 800, height: 600 } };
  return {
    app: { getPath: () => 'test' },
    ipcMain: {
      on: (name: string, handler: (...args: unknown[]) => void) => mock.listeners.set(name, handler),
      handle: vi.fn(),
    },
    screen: {
      getPrimaryDisplay: () => primary, getAllDisplays: () => [primary, other],
      getDisplayNearestPoint: ({ x }: { x: number }) => x < 0 ? other : primary,
      getCursorScreenPoint: () => ({ x: 15, y: 20 }), on: vi.fn(), off: vi.fn(),
    },
    BrowserWindow: class {
      constructor({ x, y, width, height }: typeof mock.bounds) {
        mock.pet = this;
        mock.bounds = { x, y, width, height };
      }
      getBounds = () => ({ ...mock.bounds });
      setBounds = (b: typeof mock.bounds) => { mock.bounds = b; mock.move(b); };
      setAlwaysOnTop = vi.fn();
      setVisibleOnAllWorkspaces = vi.fn();
      isVisible = () => mock.saved.visible;
      isDestroyed = () => false;
      webContents = { on: vi.fn(), send: vi.fn(), setWindowOpenHandler: vi.fn() };
      once = vi.fn();
      on = vi.fn();
      destroy = vi.fn();
    },
  };
});
const emit = (name: string, from: unknown, arg: unknown) => mock.listeners.get('pet:' + name)!(from, arg);

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mock.saved = { visible: true, right: -746, bottom: 320 };
  registerPetIpc(() => mock.main as never);
  createPet(vi.fn(), '', '');
});
afterEach(() => { destroyPet(); vi.useRealTimers(); });

it('keeps the old screen on startup and resize, ignores untrusted windows and coordinates', () => {
  expect(mock.bounds.x).toBe(-800);
  emit('resize', mock.pet, { width: 340, height: 400, capsule: 120 });
  emit('resetPosition', {}, false);
  emit('resetPosition', mock.main, { right: 100 });
  expect(mock.write).not.toHaveBeenCalled();
  expect(mock.bounds.x).toBe(-800);
});

it('springs from the pet menu to the primary display despite the panel collapsing; saves only once', () => {
  emit('resize', mock.pet, { width: 340, height: 400, capsule: 120 });
  emit('resetPosition', mock.pet, false);
  emit('resize', mock.pet, { width: 54, height: 120, capsule: 120 });
  vi.advanceTimersByTime(80);
  expect(mock.bounds.x).toBeGreaterThan(-800);
  expect(mock.bounds.x).toBeLessThan(1146);
  vi.advanceTimersByTime(500);
  expect(mock.bounds).toEqual({ x: 1146, y: 530, width: 54, height: 120 });
  expect(mock.write).toHaveBeenCalledExactlyOnceWith({ visible: true });
  expect(vi.getTimerCount()).toBe(0);
});

it('jumps directly on reduced motion and resets a hidden pet without showing it', () => {
  emit('resetPosition', mock.main, true);
  expect(mock.bounds).toMatchObject({ x: 1146, y: 590 });
  mock.saved.visible = false;
  emit('resetPosition', mock.main, false);
  expect(mock.write).toHaveBeenLastCalledWith({ visible: false });
  expect(vi.getTimerCount()).toBe(0);
});

it('lets a new drag or shutdown immediately interrupt the return', () => {
  emit('resetPosition', mock.main, false);
  vi.advanceTimersByTime(48);
  emit('drag', mock.pet, 'start');
  const now = { ...mock.bounds };
  vi.advanceTimersByTime(500);
  expect(mock.bounds).toEqual(now);
  emit('resetPosition', mock.main, false);
  destroyPet();
  expect(vi.getTimerCount()).toBe(0);
});
