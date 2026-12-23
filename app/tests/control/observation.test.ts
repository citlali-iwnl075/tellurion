// @vitest-environment node
import { afterEach, expect, test, vi } from 'vitest';
import { focusBlock, fresh, observe, readScene, sceneChange, type Scene, VIEW_TTL_MS } from '../../src/main/control/observation';

const target={hwnd:'42',pid:210,stamp:'638412345678900011',title:'Editor',program:'app.exe',
  x:-520,y:0,width:510,height:401,dpi:144,minimized:false};
const scene:Scene={main:'21',foreground:'21',focus:'22',targetFocus:'0',cover:'main',
  geometry:'-520,0,510,401,144',mainGeometry:'-200,20,700,480,144',inputTick:0xffffffff};

afterEach(()=>{vi.restoreAllMocks();vi.useRealTimers();});

test('the private native scene is bound to the host, selected geometry and actual focus',()=>{
  const result=readScene({...scene,unexpected:'private'},target,'21');
  expect(result).toEqual(scene);
  expect(Object.isFrozen(result)).toBe(true);
  expect(readScene({...scene,foreground:'42',targetFocus:'22'},target,'21')).not.toBeNull();
  expect(readScene(scene,target,'23')).toBeNull();
  expect(readScene(scene,{...target,dpi:96},'21')).toBeNull();
  expect(readScene(scene,{...target,hwnd:'21'},'21')).toBeNull();
});

test.each([
  {main:'0'},{foreground:'91'},{foreground:target.hwnd,focus:'21',targetFocus:'0'},
  {focus:'0'},{focus:22},{targetFocus:'-4'},{geometry:undefined},{geometry:'-520,0,511,401,144'},
  {mainGeometry:'0,0,0,30,96'},{cover:'unknown'},{inputTick:NaN},{inputTick:-1},{inputTick:4294967296},
])('refuses malformed or unrelated native field %o',bad=>{
  expect(readScene({...scene,...bad},target,scene.main)).toBeNull();
});

test('an observation is immutable, expires at 30s or earlier with the grant and cannot survive clock rollback',()=>{
  vi.useFakeTimers();
  const source={...scene};
  const view=observe('first',source,Date.now()+90_000);
  const short=observe('second',source,Date.now()+250);
  expect(view.viewId).not.toBe(short.viewId);
  source.focus='33';
  expect(view.scene.focus).toBe('22');
  expect(Object.isFrozen(view.scene)).toBe(true);
  expect(Object.isFrozen(view)).toBe(true);
  expect(VIEW_TTL_MS).toBe(30_000);
  expect(fresh(view)).toBe(true);
  vi.setSystemTime(view.at-1);
  expect(fresh(view)).toBe(false);
  vi.setSystemTime(view.at+250);
  expect(fresh(short)).toBe(false);
  vi.setSystemTime(view.at+29_999);
  expect(fresh(view)).toBe(true);
  vi.setSystemTime(view.at+30_000);
  expect(fresh(view)).toBe(false);
  vi.setSystemTime(view.at+1000);
  vi.spyOn(performance,'now').mockReturnValue(view.monotonic+30_000);
  expect(fresh(view)).toBe(false);
});

test('only the approval interaction permits a changed input tick, never a new owner or overlay',()=>{
  const view=observe('first',scene,Date.now()+90_000);
  const click={...scene,inputTick:1};
  expect(focusBlock(view,click)).toBe('INPUT_CHANGED');
  expect(focusBlock(view,click,true)).toBeNull();
  expect(sceneChange(click,{...click,inputTick:2})).toBe('INPUT_CHANGED');
  for (const changed of [{main:'22'},{foreground:'42'},{focus:'91'},{targetFocus:'99'},
      {cover:'clear' as const},{cover:'blocked' as const},{geometry:'0,0,510,401,144'},
      {mainGeometry:'0,0,700,480,144'}]) {
    expect(focusBlock(view,{...click,...changed},true)).not.toBeNull();
  }
  for (const denied of [{...scene,cover:'blocked' as const},{...scene,foreground:'42',targetFocus:scene.focus}]) {
    expect(focusBlock(observe('same',denied,Date.now()+90_000),denied)).not.toBeNull();
  }
});
