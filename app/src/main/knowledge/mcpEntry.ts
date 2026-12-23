/**
 * Standalone entry for the knowledge MCP stdio server (S41).
 *
 * Built to `out/main/knowledgeMcp.js` as a second electron-vite main entry and
 * shipped outside app.asar at `resources/mcp/knowledgeMcp.js`. It is started by
 * external partner CLIs as:
 *   command: Tellurion.exe (or electron.exe in development)
 *   env:     ELECTRON_RUN_AS_NODE=1, TELLURION_KNOWLEDGE_ROOTS, TELLURION_USERDATA
 *   args:    [scriptPath]
 *
 * This file only calls `main()` from mcpStdio.ts. It must never import
 * 'electron' (there is no electron module under ELECTRON_RUN_AS_NODE) and must
 * never pull in the main-process entry (no window is created).
 */
import { main } from './mcpStdio';

void main();
