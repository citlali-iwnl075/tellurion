/**
 * Standalone entry for the peer-dispatch MCP stdio server (S224, #137).
 *
 * Built to `out/main/teamDispatchMcp.js` as another electron-vite main entry and shipped
 * outside app.asar at `resources/mcp/teamDispatchMcp.js`. It is started by external partner
 * CLIs as:
 *   command: Tellurion.exe (or electron.exe in development)
 *   env:     ELECTRON_RUN_AS_NODE=1, TELLURION_TEAM_DISPATCH_BROKER, TELLURION_TEAM_DISPATCH_TOKEN
 *   args:    [scriptPath]
 *
 * This file only calls `main()` from mcpStdio.ts. It must never import 'electron' (there
 * is no electron module under ELECTRON_RUN_AS_NODE) or anything that reads settings files:
 * the child only talks to the main-process loopback broker.
 */
import { main } from './mcpStdio';

void main();
