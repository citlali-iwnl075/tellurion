import { expect, it, vi } from 'vitest';
import { homedir } from 'node:os';
import { defaultRoots, forbiddenDirReason } from '../src/main/workspace';
import { createSystemResourceSampler } from '../src/main/systemResources';
import { normalizeAccountsRoot } from '../src/shared/accounts/types';

it('keeps projects outside the signed app and Mac system folders', () => {
  const guard = { platform: 'darwin' as const, home: '/Users/Test', installDir: '/Downloads/Test.app/Contents/MacOS' };
  const roots = defaultRoots({ ...guard, isPackaged:true, execPath:guard.installDir+'/Test', documents:'/Users/Test/Documents', userData:'/Users/Test/Library/Test' });
  expect(roots.defaultRoot).toBe(roots.fallbackRoot);
  for (const dir of ['/Applications/X', '/library/Logs', '/Users/test/Library/X', '/Downloads/Test.app/Contents/Resources', '/System/Library', '/private/etc']) {
    expect(forbiddenDirReason(dir,guard)).toBe('SYSTEM_DIR');
  }
  expect(forbiddenDirReason('/Users/Test/Documents/Library',guard)).toBeNull();
});
it('accepts Mac account directories only on Mac', () => {
  const path = '/Users/Test/Library/Application Support/Tellurion/accounts';
  expect(normalizeAccountsRoot(path+'/', 'darwin')).toBe(path);
  expect(normalizeAccountsRoot(path, 'win32')).toBeNull();
  for (const dir of ['/', 'D:/X', '//server/share', 'relative', '/x/../y', '/x/./y']) {
    expect(normalizeAccountsRoot(dir,'darwin')).toBeNull();
  }
});
it('samples the home volume without spawning GPU tools', async () => {
  const execFile = vi.fn();
  const statfs = vi.fn(async () => ({ bsize:4096, bavail:262144 }));
  const snapshot = await createSystemResourceSampler({platform:'darwin',statfs,execFile}).read();
  expect(statfs).toHaveBeenCalledWith(homedir());
  expect(snapshot.diskFreeGb).toBe(1);
  expect(execFile).not.toHaveBeenCalled();
});
