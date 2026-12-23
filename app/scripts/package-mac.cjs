// Native macOS test build. No publishing, signing identities or notarization.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { createRequire } = require('node:module');
const { build, Platform, Arch } = require('electron-builder');
const fromBuilder = createRequire(require.resolve('electron-builder'));
const fromPackager = createRequire(fromBuilder.resolve('app-builder-lib'));
const asar = fromPackager('@electron/asar');
const app = path.resolve(__dirname, '..');
const project = path.dirname(app);
const service = path.join(project, 'service');
const pkg = require('../package.json');
const version = pkg.devDependencies.electron;
const digest = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const { generate } = require('./third-party-licenses.cjs');
const dist = path.join(project, 'dist');
const packaging = require('./package-config.cjs');
const { releaseEnv, buildFile, chunkFile, requiredChunks, checkText, resourceHash, serviceArtifact,
  listFiles, snapshotResources, verifyResources } = require('./package-verify.cjs');

function run(bin, args, cwd, capture = false, env = process.env) {
  return execFileSync(bin, args, {
    cwd, env, windowsHide: true, stdio: capture ? 'pipe' : 'inherit', encoding: 'utf8', timeout: 600000, maxBuffer: 32 << 20,
  });
}

async function pack() {
  if (process.platform !== 'darwin' || !['arm64', 'x64'].includes(process.arch)) throw Error('Native Mac required');
  const arm = process.arch === 'arm64';
  const target = (arm ? 'aarch64' : 'x86_64') + '-apple-darwin';
  const env = releaseEnv({ ...process.env, CARGO_HOME: process.env.CARGO_HOME || path.join(require('node:os').homedir(), '.cargo') }, project);
  const exe = serviceArtifact(run('cargo', ['build', '--bin', 'tellurion-service', '--locked', '--offline',
    '--release', '--message-format=json-render-diagnostics'], service, true, env), true);
  run(process.execPath, [require.resolve('typescript/bin/tsc'), '--noEmit', '-p', 'tsconfig.json'], app);
  run(process.execPath, [path.join(app, 'node_modules/electron-vite/bin/electron-vite.js'), 'build'], app);
  fs.mkdirSync(dist, { recursive: true });
  const stage = fs.mkdtempSync(path.join(dist, '.stage-'));
  const output = fs.mkdtempSync(path.join(dist, 'mac-build-'));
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
    const licenses = generate(path.join(stage, 'THIRD_PARTY_LICENSES.txt'), target);
    // Sign the staged copy before hashing. Builder must not re-sign this resource.
    const binary = path.join(stage, 'tellurion-service');
    fs.copyFileSync(exe, binary);
    run('/usr/bin/codesign', ['--force', '--sign', '-', '--timestamp=none', binary], stage);
    const serviceHash = resourceHash(binary, 'tellurion-service');
    const config = packaging.macConfig({ output, licenses, binary });
    const hashes = snapshotResources(config.extraResources, chunks, serviceHash, true);
    process.env.CSC_IDENTITY_AUTO_DISCOVERY = 'false';
    await build({ projectDir: source, targets: Platform.MAC.createTarget('dir', arm ? Arch.arm64 : Arch.x64),
      publish: 'never', config: { ...config, electronVersion: version } });
    const bundles = fs.readdirSync(output).map(dir => path.join(output, dir, 'Tellurion.app')).filter(f => fs.existsSync(f));
    if (bundles.length !== 1) throw Error('Expected one Tellurion.app');
    const folder = bundles[0];
    run('/usr/bin/codesign', ['--verify', '--deep', '--strict', folder], stage);
    run('/usr/bin/codesign', ['--verify', '--strict', path.join(folder, 'Contents/Resources/tellurion-service')], stage);
    const resources = path.join(folder, 'Contents', 'Resources');
    for (const name of ['LICENSE.electron.txt', 'LICENSES.chromium.html']) {
      const file = path.join(resources, name);
      if (!fs.statSync(file).size) throw Error('Missing Electron notice');
      hashes.set(name, digest(file));
    }
    // electron-builder places its generated icon alongside the staged files.
    for (const name of fs.readdirSync(resources).filter(f => /^(?:icon|app|electron|Tellurion)\.icns$/i.test(f))) {
      hashes.set(name, digest(path.join(resources, name)));
    }
    verifyResources(resources, hashes, chunks);
    const executable = path.join(folder, 'Contents', 'MacOS', 'Tellurion');
    fs.accessSync(executable, fs.constants.X_OK);
    fs.accessSync(path.join(resources, 'tellurion-service'), fs.constants.X_OK);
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
    const testProfile = fs.mkdtempSync(path.join(stage, 'smoke-'));
    const smoke = run(executable, ['--user-data-dir=' + testProfile], folder, true, {
      ...process.env, TELLURION_USERDATA: testProfile, TELLURION_SMOKE: 'package',
    });
    if (!smoke.includes('"rendererAndService":true')) throw Error('Packaged service smoke failed');
    const zip = path.join(dist, 'Tellurion-' + appVersion + '-macOS-' + process.arch + '-adhoc-beta.zip');
    if (fs.existsSync(zip)) throw Error('Refusing to replace existing ZIP');
    run('/usr/bin/ditto', ['-c', '-k', '--keepParent', folder, zip], output);
    console.log('Verified:', zip, digest(zip));
  } finally {
    if (path.dirname(stage) === dist && path.basename(stage).startsWith('.stage-')) fs.rmSync(stage, { recursive: true, force: true });
  }
}
pack().catch(err => { console.error(err.message); process.exit(1); });
