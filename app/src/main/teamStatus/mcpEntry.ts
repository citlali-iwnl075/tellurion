/**
 * Standalone entry for the read-only team status MCP stdio server (S187).
 *
 * Built to `out/main/teamStatusMcp.js` as another electron-vite main entry and
 * shipped outside app.asar at `resources/mcp/teamStatusMcp.js`. It is started
 * by external partner CLIs as:
 *   command: Tellurion.exe (or electron.exe in development)
 *   env:     ELECTRON_RUN_AS_NODE=1, TELLURION_USERDATA
 *   args:    [scriptPath]
 *
 * This file only calls `main()` from mcpStdio.ts. It must never import
 * 'electron' (there is no electron module under ELECTRON_RUN_AS_NODE) and must
 * never pull in the main-process entry (no window is created, no state is
 * written — the server can only read the sanitized snapshot file).
 */
import { main } from './mcpStdio';

void main();
