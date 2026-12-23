// Unsigned Windows x64 folder. Never point the packager at a working tree or user profile.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { createRequire } = require('node:module');
const { build, Platform, Arch } = require('electron-builder');
const fromBuilder = createRequire(require.resolve('electron-builder'));
const fromPackager = createRequire(fromBuilder.resolve('app-builder-lib'));
const asar = fromPackager('@electron/asar');
const { Data, NtExecutable, NtExecutableResource, Resource } = fromPackager('resedit');
const app = path.resolve(__dirname, '..');
const project = path.dirname(app);
const service = path.join(project, 'service');
const pkg = require('../package.json');
const version = pkg.devDependencies.electron;
const filename = 'electron-v' + version + '-win32-x64.zip';
const digest = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const { generate } = require('./third-party-licenses.cjs');
const dist = path.join(project, 'dist');
const extra = 'tellurion-service.exe';
const icon = path.join(app, 'resources', 'brand', 'app.ico');
const packaging = require('./package-config.cjs');
const { releaseEnv, buildFile, chunkFile, requiredChunks, checkText, resourceHash, serviceArtifact,
  listFiles, snapshotResources, verifyResources } = require('./package-verify.cjs');

// Use the builder's existing resource library. The standard signing toolchain
// would otherwise require a separate download even for this unsigned folder.
function embedIcon(file) {
  const images = Data.IconFile.from(fs.readFileSync(icon)).icons.map(item => item.data);
  const exe = NtExecutable.from(fs.readFileSync(file));
  const resources = NtExecutableResource.from(exe);
  const groups = entries => Resource.IconGroupEntry.fromEntries(entries);
  const integrity = entries => entries.find(e => e.type === 'INTEGRITY' && e.id === 'ELECTRONASAR');
  const original = groups(resources.entries);
  if (original.length !== 1 || !images.length || !integrity(resources.entries)) throw Error('Unexpected Electron resources');
  const before = Buffer.from(integrity(resources.entries).bin);
  Resource.IconGroupEntry.replaceIconsForResource(resources.entries, original[0].id, original[0].lang, images);
  resources.outputResource(exe);
  fs.writeFileSync(file, Buffer.from(exe.generate()));

  const { entries } = NtExecutableResource.from(NtExecutable.from(fs.readFileSync(file)));
  const installed = groups(entries)[0].getIconItemsFromEntries(entries);
  if (!before.equals(Buffer.from(integrity(entries).bin)) || installed.length !== images.length ||
      installed.some((image, i) => !Buffer.from(image.bin).equals(Buffer.from(images[i].bin)))) {
    throw Error('Executable icon or ASAR integrity verification failed');
  }
}

function runtimeZip() {
  const cache = process.env.ELECTRON_CACHE || process.env.electron_config_cache;
  const zip = process.env.TELLURION_ELECTRON_ZIP || (cache && fs.readdirSync(cache)
    .map(d => path.join(cache, d, filename)).find(f => fs.existsSync(f)));
  if (!zip || !path.isAbsolute(zip) || path.basename(zip) !== filename) {
    throw Error('Provide TELLURION_ELECTRON_ZIP pointing to the cached ' + filename);
  }
  if (digest(zip) !== require('../node_modules/electron/checksums.json')[filename]) {
    throw Error('Electron SHA-256 mismatch');
  }
  return zip;
}

function run(bin, args, cwd, capture = false, env = process.env) {
  return execFileSync(bin, args, {
    cwd, env, windowsHide: true, stdio: capture ? 'pipe' : 'inherit', encoding: 'utf8', timeout: 600000, maxBuffer: 32 << 20,
  });
}

async function pack() {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw Error('Windows x64 only');
  const zip = runtimeZip();
  if (digest(icon) !== 'f6904dcbd149a75096a06931b24b0a06ea0f705692a96e5ca5345ccbd9eb4b11') {
    throw Error('Review new Windows icon before packaging');
  }
  const exe = serviceArtifact(run('cargo', ['build', '--bin', 'tellurion-service', '--locked', '--offline',
    '--release', '--message-format=json-render-diagnostics'], service, true, releaseEnv(process.env, project)));
  const serviceHash = resourceHash(exe, extra);
  run(process.execPath, [require.resolve('typescript/bin/tsc'), '--noEmit', '-p', 'tsconfig.json'], app);
  run(process.execPath, [path.join(app, 'node_modules/electron-vite/bin/electron-vite.js'), 'build'], app);
  fs.mkdirSync(dist, { recursive: true });
  const stage = fs.mkdtempSync(path.join(dist, '.stage-'));
  const output = fs.mkdtempSync(path.join(dist, 'Tellurion-' + pkg.version + '-win-x64-'));
  try {
    const source = path.join(stage, 'app');
    fs.mkdirSync(source);
    const { name, version: appVersion, main, description } = pkg;
    fs.writeFileSync(path.join(source, 'package.json'), JSON.stringify({ name, version: appVersion, main, description }));
    const out = path.join(app, 'out');
    const expected = new Set(['package.json']);
    for (const f of fs.readdirSync(out, { recursive: true })) {
      const file = path.join(out, f);
      const stat = fs.lstatSync(file);
      if (stat.isDirectory()) continue;
      const rel = 'out/' + f.replaceAll('\\', '/');
      if (!stat.isFile() || !buildFile(rel)) {
        throw Error('Unreviewed build file: ' + rel);
      }
      const bytes = fs.readFileSync(file);
      checkText(bytes, rel);
      const dest = path.join(source, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, bytes);
      expected.add(rel);
    }
    const chunks = requiredChunks(expected);
    const licenses = generate(path.join(stage, 'THIRD_PARTY_LICENSES.txt'));
    process.env.CSC_IDENTITY_AUTO_DISCOVERY = 'false';
    const config = packaging.builderConfig({ output, licenses });
    const binary = config.extraResources.find(item => item.to === extra);
    if (!binary) throw Error('Missing service mapping');
    binary.from = exe;
    const hashes = snapshotResources(config.extraResources, chunks, serviceHash);
    await build({
      projectDir: source, targets: Platform.WINDOWS.createTarget('dir', Arch.x64), publish: 'never',
      config: { ...config, electronVersion: version, electronDist: zip },
    });
    const folder = path.join(output, 'win-unpacked');
    const resources = path.join(folder, 'resources');
    // A custom Electron zip retains the upstream example app.
    fs.rmSync(path.join(resources, 'default_app.asar'), { force: true });
    if (!fs.existsSync(path.join(folder, 'Tellurion.exe'))) throw Error('Missing Tellurion.exe');

    verifyResources(resources, hashes, chunks);

    embedIcon(path.join(folder, 'Tellurion.exe'));
    const unpackedDir = path.join(resources, 'app.asar.unpacked');
    const unpacked = new Map(listFiles(unpackedDir).map(rel => [rel, path.join(unpackedDir, rel)]));
    for (const rel of unpacked.keys()) {
      if (!chunkFile.test(rel) || !chunks.includes(rel)) throw Error('Unexpected unpacked file: ' + rel);
      if (digest(unpacked.get(rel)) !== digest(path.join(source, rel))) throw Error('Unpacked mismatch: ' + rel);
    }
    for (const rel of chunks) if (!unpacked.has(rel)) throw Error('Missing unpacked chunk: ' + rel);

    const archive = path.join(resources, 'app.asar');
    for (const item of asar.listPackage(archive)) {
      const rel = item.replaceAll('\\', '/').replace(/^\/+/, '');
      const entry = path.normalize(rel);
      const stat = asar.statFile(archive, entry);
      if (stat.files) continue;
      if (!expected.delete(rel)) throw Error('Unexpected file in ASAR: ' + rel);
      const bytes = asar.extractFile(archive, entry);
      checkText(bytes, rel);
      if (rel !== 'package.json' && !bytes.equals(fs.readFileSync(path.join(source, rel)))) throw Error('Build mismatch: ' + rel);
      if (chunkFile.test(rel) !== !!stat.unpacked) throw Error('Wrong asarUnpack state: ' + rel);
    }
    if (expected.size) throw Error('Missing ASAR entries: ' + [...expected].join(', '));
    const guide = fs.readFileSync(path.join(project, 'docs', '使用说明.md'));
    checkText(guide, '使用说明.md');
    fs.writeFileSync(path.join(folder, '使用说明.md'), guide, { flag: 'wx' });
    console.log('Verified: ' + path.join(folder, 'Tellurion.exe'));
  } finally {
    if (path.dirname(stage) === dist && path.basename(stage).startsWith('.stage-')) fs.rmSync(stage, { recursive: true, force: true });
  }
}
pack().catch(err => { console.error(err.message); process.exit(1); });
