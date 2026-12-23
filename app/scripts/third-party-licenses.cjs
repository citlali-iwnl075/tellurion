'use strict';
// Offline. Run node app/scripts/third-party-licenses.cjs before a direct electron-builder build.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { checkText } = require('./package-verify.cjs');
const app = path.resolve(__dirname, '..');
const root = path.dirname(app);
const target = 'x86_64-pc-windows-msvc';
const output = path.join(app, 'dist', 'THIRD_PARTY_LICENSES.txt');
const text = file => {
  const value = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (!value.trim() || value.includes('\uFFFD')) throw Error('Review license text: ' + path.basename(file));
  return value;
};

function documents(dir, label) {
  const names = fs.readdirSync(dir).filter(f =>
    /^(?:licen[cs]e|copying|unlicense|notice|copyright(?:notice)?)(?:[._-]|$)/i.test(f)
    && fs.lstatSync(path.join(dir, f)).isFile()).sort();
  if (!names.some(f => /^(?:licen[cs]e|copying|unlicense)/i.test(f))) throw Error('Missing license for ' + label);
  return names.map(f => '--- ' + f + '\n' + text(path.join(dir, f)));
}

function runtimeNotices() {
  const result = [];
  for (const [folder, mobile] of [[app, false], [path.join(root, 'mobile'), true]]) {
    const lock = JSON.parse(text(path.join(folder, 'package-lock.json'))).packages;
    // Capacitor is declared as devDependencies but its runtime is shipped. The CLI is build-only.
    const required = new Set(mobile ? ['@capacitor/core', '@capacitor/android', '@capacitor/ios', 'tslib']
      : ['electron', 'vite', 'esbuild', 'react', 'react-dom', 'qr', 'electron-updater', 'pdfjs-dist']);
    for (const key of Object.keys(lock).sort()) {
      if (!key) continue;
      const meta = lock[key];
      const name = key.split('node_modules/').at(-1);
      const explicit = key === 'node_modules/' + name && required.has(name);
      if (!explicit && (mobile || meta.dev)) continue;
      if (explicit) required.delete(name);
      if (meta.optional && /^@napi-rs\/canvas(?:-|$)/.test(name)) continue;
      const dir = path.join(folder, key);
      const info = JSON.parse(text(path.join(dir, 'package.json')));
      if (name !== info.name || info.version !== meta.version) throw Error('Lock mismatch: ' + key);
      result.push('npm / ' + name + ' ' + info.version + ' (' + (meta.license || info.license) + ')');
      if (name === 'lazy-val' && info.version === '1.0.5' && info.license === 'MIT' && info.author === 'Vladimir Krivosheev') {
        // No LICENSE in this tarball. Do not invent a copyright year or attribute another project's header.
        const mit = text(path.join(app, 'node_modules/electron-updater/LICENSE'));
        const start = mit.indexOf('Permission is hereby granted');
        if (start < 0) throw Error('Missing MIT terms');
        result.push('Author: Vladimir Krivosheev (lazy-val/package.json, MIT).\n' +
          'No separate license file supplied. MIT terms reproduced from electron-updater/LICENSE:\n' + mit.slice(start));
      } else result.push(...documents(dir, name));
      if (name === 'pdfjs-dist') {
        const header = text(path.join(dir, 'legacy/build/pdf.mjs')).match(/^\/\*\*[\s\S]*?@licend[\s\S]*?\*\//);
        if (!header) throw Error('Missing PDF.js notice');
        result.push(header[0], 'Adobe CMaps', ...documents(path.join(dir, 'cmaps'), name + '/cmaps'));
      }
    }
    if (required.size) throw Error('Missing lock entries: ' + [...required].join(', '));
  }
  return result;
}

function rustNotices(platform) {
  const data = JSON.parse(execFileSync('cargo', ['metadata', '--offline', '--locked', '--format-version', '1',
    '--filter-platform', platform], { cwd: path.join(root, 'service'), windowsHide: true,
    encoding: 'utf8', timeout: 90000, maxBuffer: 32 << 20 }));
  const result = [];
  for (const dep of data.packages.filter(p => p.source)) {
    const dir = path.dirname(dep.manifest_path);
    result.push('Cargo / ' + dep.name + ' ' + dep.version + ' (' + (dep.license || 'see license file') + ')',
      ...documents(dir, dep.name));
    // Additional notices for code vendored inside crates, outside the top-level license files.
    const nested = { ring: ['third_party/fiat', 'src/polyfill/once_cell'], 'tracing-core': ['src/spin'] };
    for (const sub of nested[dep.name] || []) result.push(dep.name + '/' + sub, ...documents(path.join(dir, sub), sub));
  }
  if (!result.length) throw Error('No Cargo notices');
  return result;
}

function generate(file = output, platform = target) {
  const sections = ['Tellurion — third-party licenses',
    'Desktop runtime, bundled helpers, mobile Capacitor runtimes and ' + (platform === target ? 'Windows x64' : platform) + ' Cargo graph (including build dependencies).\n' +
    'See also THIRD_PARTY_NOTICES.md and Electron’s LICENSE.electron.txt and LICENSES.chromium.html.',
    ...runtimeNotices(), ...rustNotices(platform)];
  const bytes = Buffer.from(sections.join('\n\n') + '\n');
  checkText(bytes, path.basename(file));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
  return file;
}

module.exports = { runtimeNotices, documents, generate };
if (require.main === module) console.log(generate());
