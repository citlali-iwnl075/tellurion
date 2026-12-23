import { randomUUID } from 'node:crypto';
import { programs, type Program, type ProgramRow, type ProgramState } from '../shared/programUpdates';

export type Source = 'native' | 'npm';
export type Runtime = {
  selected(id: Program): string | undefined;
  source(id: Program, exe: string, signal: AbortSignal): Promise<Source | null>;
  busy(id: Program, exe: string, signal: AbortSignal): Promise<boolean>;
  lease(id: Program, token: string, acquire: boolean): Promise<boolean>;
  version(exe: string, signal: AbortSignal): Promise<string>;
  latest(signal: AbortSignal): Promise<string>;
  install(exe: string, target: string | null, signal: AbortSignal): Promise<void>;
  verify(id: Program, exe: string, signal: AbortSignal): Promise<void>;
  refresh(id: Program): void;
  save(state: ProgramState): void;
  emit(state: ProgramState): void;
};

export function exact(v: unknown): string {
  if (typeof v !== 'string' || !/^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/.test(v)) throw Error();
  return v;
}
function compare(a: string, b: string) {
  const parts = exact(b).split('.');
  return exact(a).split('.').map((n,i) => Number(n) - Number(parts[i])).find(Boolean) ?? 0;
}

// Ten minutes: native installers download a few hundred MB. The service lock (900 s) outlasts this plus the 90 s rollback.
export function programFlow(state: ProgramState, io: Runtime, timeout = 600000) {
  const timers = new Map<Program, ReturnType<typeof setTimeout>>();
  const running = new Set<Program>();
  const day = 86400000;
  let stopped = false;
  function schedule(id: Program, delay: number) {
    clearTimeout(timers.get(id));
    if (!stopped && state.automatic && !state.rows[id].paused)
      timers.set(id, setTimeout(() => void check(id, false), delay));
  }
  function set(id: Program, patch: Partial<ProgramRow>) {
    Object.assign(state.rows[id], patch);
    io.save(state);
    io.emit(state);
  }
  async function check(id: Program, manual = true) {
    const row = state.rows[id];
    if (stopped || running.has(id) || (!manual && (!state.automatic || row.paused))) return state;
    running.add(id);
    clearTimeout(timers.get(id));
    const token = randomUUID();
    let exe: string | undefined;
    let acquired = false, changed = false, npm = false;
    let old = '';
    const deadline = AbortSignal.timeout(timeout);
    const allowed = () => !stopped && (manual || state.automatic) && io.selected(id) === exe;
    async function work() {
      exe = io.selected(id);
      set(id, { phase: 'checking', checked: Date.now() });
      if (!exe) return set(id, { phase: 'missing', version: undefined });
      if (!(acquired = await io.lease(id, token, true)) || await io.busy(id, exe, deadline))
        return set(id, { phase: 'deferred' });
      const source = await io.source(id, exe, deadline);
      deadline.throwIfAborted();
      if (!source) return set(id, { phase: 'manual', version: undefined });
      old = exact(await io.version(exe, deadline));
      set(id, { version: old });
      npm = source === 'npm';
      const target = npm ? exact(await io.latest(deadline)) : null;
      if (target && compare(target, old) <= 0) return set(id, { phase: 'current', paused: false });
      if (!allowed() || await io.source(id, exe, deadline) !== source || await io.busy(id, exe, deadline))
        return set(id, { phase: 'deferred' });
      deadline.throwIfAborted();
      if (!allowed()) return set(id, { phase: 'deferred' });
      // Durable before mutation. A crash midway requires an explicit retry.
      set(id, { phase: 'updating', previous: old, paused: true });
      changed = true;
      await io.install(exe, target, deadline);
      const next = exact(await io.version(exe, deadline));
      if (target ? next !== target : compare(next, old) < 0) throw Error();
      await io.verify(id, exe, deadline);
      deadline.throwIfAborted();
      changed = false;
      set(id, { phase: next === old ? 'current' : 'updated', version: next, paused: false });
      if (io.selected(id) === exe) io.refresh(id);
    }
    try {
      await work();
    } catch {
      let restored = false;
      if (exe && changed && npm) {
        const signal = AbortSignal.timeout(90000);
        try {
          if (io.selected(id) !== exe || await io.busy(id, exe, signal)) throw Error();
          await io.install(exe, old, signal);
          if (await io.version(exe, signal) !== old) throw Error();
          await io.verify(id, exe, signal);
          restored = true;
        } catch { /* retain the pause recorded before installation */ }
      }
      Object.assign(row, changed ? { phase: restored ? 'restored' : 'paused', paused: true,
        version: restored ? old : undefined } : { phase: 'failed' });
      try { io.save(state); } catch { /* storage unavailable */ }
      io.emit(state);
    } finally {
      if (acquired) await io.lease(id, token, false).catch(() => false);
      running.delete(id);
      schedule(id, row.phase === 'deferred' ? 600000 : day);
    }
    return state;
  }
  return {
    check,
    start() { programs.forEach((id,i) => schedule(id, 60000 + i * 30000)); },
    stop() { stopped = true; timers.forEach(clearTimeout); },
    automatic(on: boolean) {
      const next = { ...state, automatic: on };
      io.save(next);
      state.automatic = on;
      io.emit(state);
      this.start();
      return state;
    },
  };
}
