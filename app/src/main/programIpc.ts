import { app, ipcMain, type BrowserWindow } from 'electron';
import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { programs, phases, type ProgramState, type ProgramRow } from '../shared/programUpdates';
import { programFlow } from './programFlow';
import { windowsPrograms } from './programRuntime';
import { invalidateCatalog, providerStore } from './providers';
import { serviceClient } from './service';

function read(path: string): ProgramState {
  const state: ProgramState = { automatic:true, rows:{
    claude:{phase:'idle'}, codex:{phase:'idle'}, gemini:{phase:'idle'},
  }};
  if (!existsSync(path)) return state;
  try {
    const data = JSON.parse(readFileSync(path,'utf8'));
    state.automatic = data.automatic === true;
    for (const id of programs) {
      const r: ProgramRow = data.rows[id];
      if (!phases.includes(r.phase)) throw Error();
      const version = (v?: string) => typeof v === 'string' && /^\d+\.\d+\.\d+$/.test(v) ? v : undefined;
      const paused = r.paused === true || r.phase === 'updating';
      state.rows[id] = { version:r.phase === 'updating' ? undefined : version(r.version),
        previous:version(r.previous), checked:Number.isFinite(r.checked) ? r.checked : undefined,
        phase:paused && r.phase !== 'restored' ? 'paused' : r.phase === 'checking' ? 'idle' : r.phase, paused };
    }
  } catch { state.automatic = false; }
  return state;
}

export function registerProgramUpdates(window: () => BrowserWindow | null) {
  const enabled = process.platform === 'win32' && app.isPackaged && !process.env.TELLURION_SMOKE;
  const path = join(app.getPath('userData'),'partner-updates.json');
  const cwd = join(app.getPath('userData'),'program-probes');
  function send(channel: string, data?: ProgramState) {
    const win = window();
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(channel,data);
  }
  function create() {
    const state = read(path);
    const flow = programFlow(state,{
      ...windowsPrograms(cwd),
      selected: id => providerStore().providers[id]?.path ?? undefined,
      lease: async (partner,token,acquire) => {
        const client = serviceClient();
        return client ? client.request('/v1/internal/program-update','POST',{ partner,token,acquire }) : false;
      },
      save(data) {
        writeFileSync(path+'.tmp',JSON.stringify(data),{ mode:0o600 });
        renameSync(path+'.tmp',path);
      },
      emit: data => send('programUpdates:changed',data),
      refresh(id) {
        invalidateCatalog(id);
        send('programUpdates:catalog');
      },
    });
    mkdirSync(cwd,{recursive:true});
    flow.start();
    app.once('before-quit', () => flow.stop());
    return { state, flow };
  }
  let api: ReturnType<typeof create> | undefined;
  if (enabled) {
    try { api = create(); } catch { /* a missing installation environment must not block startup */ }
  }
  for (const action of ['state','check','setAutomatic'] as const) {
    ipcMain.handle('programUpdates:'+action, (event,...args) => {
      const win = window();
      if (!api || !win || win.isDestroyed() || event.sender !== win.webContents ||
          !event.senderFrame || event.senderFrame !== win.webContents.mainFrame) return null;
      if (action === 'state') return args.length ? null : api.state;
      if (args.length !== 1) return null;
      if (action === 'check') return programs.includes(args[0]) ? api.flow.check(args[0]) : null;
      try { return typeof args[0] === 'boolean' ? api.flow.automatic(args[0]) : null; }
      catch { return null; }
    });
  }
}
