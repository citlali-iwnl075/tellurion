// @vitest-environment node
import { expect, it, vi } from 'vitest';
const expose = vi.hoisted(() => vi.fn());
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: expose }, ipcRenderer: {}, webUtils: {},
}));
it('Mac desktop exposes phone and account support but no Windows-only controls', async () => {
  const orig = Object.getOwnPropertyDescriptor(process, 'platform')!;
  try {
    Object.defineProperty(process,'platform',{ value:'darwin', configurable:true });
    await import('../src/preload/index');
    const bridge = expose.mock.calls.find(([name]) => name === 'tellurion')![1];
    expect(bridge.service.devices).toBeTypeOf('function');
    expect(bridge.platform).toBe('darwin');
    for (const key of ['desktopControl','commandBar','voiceControl','programUpdates','stt','localModels'])
      expect(bridge[key]).toBeUndefined();
    for (const key of ['accounts','service','updates']) expect(bridge[key]).toBeDefined();
  } finally {
    Object.defineProperty(process,'platform',orig);
  }
});
