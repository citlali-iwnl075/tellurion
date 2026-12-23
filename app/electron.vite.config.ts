import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig } from 'electron-vite';
import mcpEntries from './scripts/mcp-entries.json';
import react from '@vitejs/plugin-react';

const appVersion = (JSON.parse(readFileSync(resolve(__dirname, 'package.json'), 'utf8')) as { version: string }).version;

export default defineConfig({
  main: {
    build: {
      // Portable archives omit node_modules. Keep the lazy NSIS adapter in out/main.
      externalizeDeps: { exclude: ['electron-updater'] },
      outDir: 'out/main',
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/main/index.ts'),
          ...Object.fromEntries(mcpEntries.map(name => [name + 'Mcp', resolve(__dirname, 'src/main', name, 'mcpEntry.ts')])),
        },
      },
    },
  },
  preload: {
    build: { outDir: 'out/preload' },
  },
  renderer: {
    root: resolve(__dirname, 'src/renderer'),
    define: { __APP_VERSION__: JSON.stringify(appVersion) },
    build: {
      outDir: resolve(__dirname, 'out/renderer'),
      // electron-vite leaves the renderer unminified by default; it loads faster minified.
      minify: 'esbuild',
      rollupOptions: { input: resolve(__dirname, 'src/renderer/index.html') },
    },
    resolve: { alias: { '@': resolve(__dirname, 'src/renderer/src') } },
    plugins: [react()],
  },
});
