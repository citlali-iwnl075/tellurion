import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import { once } from 'node:events';
import { isAbsolute, join } from 'node:path';
import { BROKER_ENV, TOKEN_ENV, record } from '../shared/appTools/tool';

export type ToolResult = { ok: true; data: unknown } | { ok: false; code: string };
export type ToolHandler = (name: unknown, args: unknown) => Promise<ToolResult>;

export interface RunBrokerPaths {
  execPath: string;
  isPackaged: boolean;
  resourcesPath: string;
  appPath: string;
}

async function readRequest(req: IncomingMessage): Promise<unknown> {
  const parts: Buffer[] = [];
  let bytes = 0;
  for await (const part of req.iterator({ destroyOnReturn: false })) {
    bytes += part.length;
    if (bytes > 1024 * 1024) return null;
    parts.push(part);
  }
  try { return JSON.parse(Buffer.concat(parts).toString('utf8')); } catch { return null; }
}

// One private loopback listener per CLI run. No service bearer, API key or caller-selected
// endpoint reaches the stdio process. Revoke on prepared.dispose(), startup failure or shutdown.
export function createRunBroker(options: RunBrokerPaths, script: string) {
  const listeners = new Set<() => void>();
  let stopped = false;
  const entry = options.isPackaged ? join(options.resourcesPath, 'mcp', script)
    : join(options.appPath, 'out', 'main', script);

  /** `make` gets a signal that aborts when the run is over. */
  async function launch(cwd: string, make: (over: AbortSignal) => ToolHandler) {
    if (stopped || !isAbsolute(cwd)) return null;
    const token = randomBytes(32).toString('hex');
    const life = new AbortController();
    const run = make(life.signal);
    let host = '';

    async function handle(req: IncomingMessage): Promise<ToolResult> {
      if (life.signal.aborted || req.method !== 'POST' || req.url !== '/call' || req.headers.host !== host
        || req.headers.origin !== undefined || req.headers.authorization !== 'Bearer ' + token
        || req.headers['content-type'] !== 'application/json') return { ok: false, code: 'FORBIDDEN' };
      const body = await readRequest(req);
      if (!record(body) || body.cwd !== cwd || Object.keys(body).some(k => !['cwd', 'name', 'arguments'].includes(k))) {
        return { ok: false, code: 'INVALID' };
      }
      return run(body.name, body.arguments);
    }

    const server = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, (req, res) => {
      const reply = (out: ToolResult) => {
        res.writeHead(out.ok ? 200 : out.code === 'FORBIDDEN' ? 403 : 400, {
          'Content-Type': 'application/json', 'Cache-Control': 'no-store', Connection: 'close',
        });
        res.end(JSON.stringify(out));
      };
      void handle(req).then(reply, () => reply({ ok: false, code: 'UNAVAILABLE' }));
    });
    const dispose = () => {
      if (life.signal.aborted) return;
      life.abort();
      listeners.delete(dispose);
      server.close();
      server.closeAllConnections();
    };
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (stopped || !address || typeof address === 'string') {
        dispose();
        return null;
      }
      server.on('error', dispose);
      server.unref();
      listeners.add(dispose);
      host = '127.0.0.1:' + address.port;
      return {
        config: {
          command: options.execPath, args: [entry],
          env: { ELECTRON_RUN_AS_NODE: '1', [BROKER_ENV]: 'http://' + host, [TOKEN_ENV]: token },
        },
        dispose,
      };
    } catch {
      dispose();
      return null;
    }
  }

  return { launch, dispose() { stopped = true; for (const close of listeners) close(); } };
}
