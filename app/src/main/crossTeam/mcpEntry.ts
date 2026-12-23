/**
 * Standalone entry for the cross-team messaging MCP stdio server (S206, #123).
 *
 * Built to `out/main/crossTeamMcp.js` as another electron-vite main entry and shipped
 * outside app.asar at `resources/mcp/crossTeamMcp.js`. It is started by external partner
 * CLIs as:
 *   command: Tellurion.exe (or electron.exe in development)
 *   env:     ELECTRON_RUN_AS_NODE=1, TELLURION_CROSS_TEAM_BROKER, TELLURION_CROSS_TEAM_TOKEN
 *   args:    [scriptPath]
 *
 * This file only calls `main()` from mcpStdio.ts. It must never import 'electron' (there
 * is no electron module under ELECTRON_RUN_AS_NODE) or anything that reads settings files:
 * the child only talks to the main-process loopback broker.
 */
import { main } from './mcpStdio';

void main();
