/**
 * Standalone entry for the image generation MCP stdio server (S195, #56).
 *
 * Built to `out/main/imageGenMcp.js` as another electron-vite main entry and shipped
 * outside app.asar at `resources/mcp/imageGenMcp.js`. It is started by external partner
 * CLIs as:
 *   command: Tellurion.exe (or electron.exe in development)
 *   env:     ELECTRON_RUN_AS_NODE=1, TELLURION_IMAGE_GEN_BROKER, TELLURION_IMAGE_GEN_TOKEN
 *   args:    [scriptPath]
 *
 * This file only calls `main()` from mcpStdio.ts. It must never import 'electron' (there
 * is no electron module under ELECTRON_RUN_AS_NODE), the image stores, or anything that
 * could read the API key: the child only talks to the main-process loopback broker.
 */
import { main } from './mcpStdio';

void main();
