import { parseAction, validId } from '../../shared/appTools/tool';
import { createRunBroker, type RunBrokerPaths } from '../runBroker';
import { createActions, type AppHost, type RunContext } from './actions';

export function createAppToolsDelivery(options: RunBrokerPaths & AppHost) {
  const broker = createRunBroker(options, 'appToolsMcp.js');
  async function launch(cwd: string, ctx: RunContext, enabled: () => Promise<boolean>) {
    if (!validId(ctx.runId) || !validId(ctx.channelId) || !validId(ctx.partnerId)
      || typeof ctx.teamChannel !== 'boolean' || !await enabled()) return null;
    return broker.launch(cwd, over => {
      const run = createActions(options, { ...ctx, signal: over }, async () => {
        try { return !over.aborted && await enabled() && !over.aborted; } catch { return false; }
      });
      return async (name, args) => {
        const action = parseAction(name, args);
        return action ? run(action) : { ok: false, code: 'INVALID' };
      };
    });
  }
  return { launch, dispose: broker.dispose };
}

export type AppToolsDelivery = ReturnType<typeof createAppToolsDelivery>;
