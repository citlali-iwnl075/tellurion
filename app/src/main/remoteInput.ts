import { createTouchpad, type PadEvent, type Touchpad } from '../shared/control/remoteTouchpad';
import { startTouchWorker, type TouchWorker } from './control/touchWorker';

type Start = typeof startTouchWorker;
type Grant = { session: string; ready: Promise<boolean>; pad?: Touchpad; worker?: TouchWorker; over: boolean; closing?: Promise<boolean> };

/**
 * S408: pointer input for the one session that holds control. The service decides whether a batch may
 * run; this only executes it, and stops at once on this computer when someone here takes over.
 */
export function remoteInputs(takeBack: (session: string) => void, start: Start = startTouchWorker) {
  let grant: Grant | null = null;
  /** Control is given once per session, so a session that ended here never starts again. */
  const spent = new Set<string>();

  function stop(session: string | null): Promise<boolean> {
    if (session !== null) {
      spent.add(session);
      if (spent.size > 64) spent.delete(spent.values().next().value!);
    }
    const g = grant;
    if (!g || (session !== null && g.session !== session)) return Promise.resolve(true);
    g.over = true;
    g.closing ??= (async () => {
      await g.ready;
      await g.pad?.close();
      await g.worker?.close();
      if (grant === g) grant = null;
      return true;
    })().catch(() => false);
    return g.closing;
  }

  function begin(session: string): Promise<boolean> {
    if (spent.has(session)) return Promise.resolve(false);
    if (grant) return grant.session === session && !grant.over ? grant.ready : Promise.resolve(false);
    const g: Grant = { session, over: false, ready: Promise.resolve(false) };
    grant = g;
    g.ready = Promise.resolve().then(() => start(() => {
      if (g.over) return;
      g.over = true;
      takeBack(session);
      void stop(session);
    })).then((worker) => {
      g.worker = worker;
      if (g.over) return false;
      g.pad = createTouchpad(worker, () => !g.over && worker.alive());
      return true;
    }, () => {
      if (!g.over) { g.over = true; takeBack(session); void stop(session); }
      return false;
    });
    return g.ready;
  }

  return {
    begin,
    push(session: string, events: PadEvent[]) {
      if (!grant || grant.session !== session || grant.over || !grant.pad) return false;
      grant.pad.push(events);
      return true;
    },
    stop,
  };
}
