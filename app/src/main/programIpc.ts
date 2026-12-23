import { app, ipcMain, type BrowserWindow } from 'electron';
import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { programs, phases, type ProgramState, type ProgramRow } from '../shared/programUpdates';
import { programFlow } from './programFlow';
import { windowsPrograms } from './programRuntime';
import { isAgent, windowsAgents, withAgents } from './agentUpdates';
import { agentCatalog, findAgent } from '../../../protocol/acpAgents.mjs';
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
    for (const id of [...programs, ...Object.keys(data.rows).filter(isAgent)]) {
      const r: ProgramRow = data.rows[id];
      if (!phases.includes(r.phase)) throw Error();
      const version = (v?: string) => typeof v === 'string' && /^\d{1,9}(?:\.\d{1,9}){1,3}$/.test(v) ? v : undefined;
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
      ...withAgents(windowsPrograms(cwd),windowsAgents(cwd)),
      selected: id => (isAgent(id) ? findAgent(id) : providerStore().providers[id as typeof programs[number]]?.path) ?? undefined,
      // The list refreshed every ten minutes may be old: ask the service itself.
      wanted: async id => {
        if (!isAgent(id)) return true;
        const page = await serviceClient()?.request('/v1/partners').catch(() => null);
        if (!page) return false;
        const active = page.items.some(p => p.id === id);
        if (!active) void follow();
        return active;
      },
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
    // Only agents the user has added here are kept up to date, never everything found on the computer.
    const follow = async () => {
      const page = await serviceClient()?.request('/v1/partners').catch(() => null);
      if (!page) return;
      const active = new Set(page.items.map(p => p.id));
      try {
        flow.track(agentCatalog('').filter(a => a.enabled && active.has(a.id))
          .map(a => ({ id:a.id, name:a.name, url:a.installUrl })));
      } catch { /* state could not be saved; try again later */ }
    };
    const soon = setTimeout(() => void follow(),30000), often = setInterval(() => void follow(),600000);
    app.once('before-quit', () => { clearTimeout(soon); clearInterval(often); flow.stop(); });
    return { state, flow, follow };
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
      if (action === 'state') {
        if (args.length) return null;
        void api.follow(); // the settings page hears about new agents through programUpdates:changed
        return api.state;
      }
      if (args.length !== 1) return null;
      if (action === 'check') return typeof args[0] === 'string' && Object.hasOwn(api.state.rows,args[0]) ? api.flow.check(args[0]) : null;
      try { return typeof args[0] === 'boolean' ? api.flow.automatic(args[0]) : null; }
      catch { return null; }
    });
  }
}
