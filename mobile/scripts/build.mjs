// Builds www/ (Capacitor's webDir) from the shared React renderer in app/src/renderer.
// Uses the Vite and React plugin already installed in app/node_modules; nothing is installed here.
// base is './' because Capacitor serves the built files from the local app, not a web server.
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const mobileRoot = resolve(here, '..');
const repoRoot = resolve(mobileRoot, '..');
const appRoot = join(repoRoot, 'app');
const rendererRoot = join(appRoot, 'src', 'renderer');
const rendererSrc = join(rendererRoot, 'src');
const outDir = join(mobileRoot, 'www');

const appRequire = createRequire(join(appRoot, 'package.json'));
const load = async (name) => import(pathToFileURL(appRequire.resolve(name)).href);

const { build } = await load('vite');
const reactModule = await load('@vitejs/plugin-react');
const react = reactModule.default ?? reactModule;

const version = JSON.parse(readFileSync(join(mobileRoot, 'package.json'), 'utf8')).version;
// The update reminder is the only outside request, and only once a release repository is set.
const hasReleases = !/releaseRepository: Repository \| null = null;/.test(
  readFileSync(join(appRoot, 'src', 'shared', 'githubReleases.ts'), 'utf8'));

// The desktop entry installs browser demo bridges in the absence of Electron.
// Switch entries before Vite builds its module graph, even for a URL with demo flags.
const mobileEntry = {
  name: 'tellurion-mobile-entry',
  transformIndexHtml: {
    order: 'pre',
    handler(html) {
      const entry = 'src="./src/main.tsx"';
      if (html.split(entry).length !== 2) throw new Error('Expected one shared renderer entry');
      const connect = "connect-src 'self'";
      if (html.split(connect).length !== 2) throw new Error('Expected one connect-src');
      return html.replace(connect, connect + (hasReleases ? ' https://api.github.com' : ''))
        .replace(entry, 'src="./src/mobile/main.tsx"')
        .replace('data-device="desktop"', 'data-device="mobile"')
        .replace('initial-scale=1"', 'initial-scale=1, viewport-fit=cover"');
    },
  },
  generateBundle(_, bundle) {
    const ids = Object.values(bundle).flatMap(chunk => chunk.type === 'chunk' ? chunk.moduleIds : []);
    for (const id of ids) {
      const file = relative(rendererSrc, id).replaceAll('\\', '/');
      if (file === 'main.tsx' || file === 'App.tsx' || file.startsWith('mock/')) {
        this.error('Desktop or demo module in mobile build: ' + file);
      }
    }
  },
};

await build({
  configFile: false,
  root: rendererRoot,
  base: './',
  // S171 (#96): tells the renderer it is inside the phone shell (lib/platform.ts isMobileShell()).
  define: {
    'import.meta.env.VITE_TELLURION_SHELL': JSON.stringify('mobile'),
    'import.meta.env.VITE_TELLURION_VERSION': JSON.stringify(version),
  },
  resolve: { alias: { '@': rendererSrc } },
  plugins: [mobileEntry, react()],
  build: {
    outDir,
    emptyOutDir: true,
    minify: 'esbuild',
    rollupOptions: { input: join(rendererRoot, 'index.html') },
  },
});

const qrDir = dirname(appRequire.resolve('qr'));
writeFileSync(join(outDir,'THIRD_PARTY_NOTICES.txt'), 'qr 0.7.2\n' + readFileSync(join(qrDir,'LICENSE-MIT'),'utf8'));

console.log(`built ${relative(repoRoot, outDir)}`);
