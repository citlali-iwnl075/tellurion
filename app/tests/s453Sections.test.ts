// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { sectionPage } from '../src/main/phone/sections';
import { validSectionPage } from '../src/shared/phone/wire';

it('projects clipped text and only file names, never passing extra service fields', async () => {
  const request = vi.fn().mockResolvedValueOnce([{
    id:'s', title:'report', partner:'A', version:1, createdAt:1, summary:'x'.repeat(1700),
    files:['C:\\work\\file.csv','sub/notes.txt'], extra:'private',
  }]);
  const grant = { deviceId:'a', generation:1, room:'b', scope:'submissions' as const };
  const page = await sectionPage({request},'general',grant,'submissions');
  expect(page.items[0]).toEqual({id:'s',title:'report',partner:'A',version:1,createdAt:1,
    summary:'x'.repeat(1599)+'…',files:['file.csv','notes.txt'],clipped:true});
  expect(validSectionPage(page,'tasks')).toBe(false);
  expect(validSectionPage({...page,items:Array(31).fill(page.items[0])},'submissions')).toBe(false);
  expect(validSectionPage({...page,items:[{...page.items[0],files:['private/file']}]},'submissions')).toBe(false);
});
