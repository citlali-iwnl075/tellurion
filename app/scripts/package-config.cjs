'use strict';
// S90: package-win.cjs and electron-builder.yml used to carry two copies of the packaging
// config, and they drifted when S41 added the knowledgeMcp entry. electron-builder.yml is now
// the single source of truth for `files`, `asarUnpack` and `extraResources`; package-win.cjs
// translates them into the inline config it passes to electron-builder (the only difference is
// that `from` paths are resolved against the app dir, because package-win.cjs builds from a
// stage directory, and the generated licenses can be staged separately).
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');

const app = path.resolve(__dirname, '..');

function loadBuilderYml() {
  if (!fs.existsSync(path.join(app, 'electron-builder.yml'))) throw Error('Missing electron-builder.yml');
  const fromBuilder = createRequire(require.resolve('electron-builder', { paths: [app] }));
  return fromBuilder('js-yaml').load(fs.readFileSync(path.join(app, 'electron-builder.yml'), 'utf8'));
}

function resolveFrom(from, appDir = app) {
  if (typeof from !== 'string' || !from) throw Error('Invalid extraResources.from in electron-builder.yml');
  return path.isAbsolute(from) ? from : path.resolve(appDir, from.replaceAll('/', path.sep));
}

function builderConfig({ output, licenses }) {
  const yml = loadBuilderYml();
  if (!Array.isArray(yml.files) || !Array.isArray(yml.extraResources)) throw Error('electron-builder.yml is missing files/extraResources');
  const extraResources = yml.extraResources.map(item => ({ ...item, from: resolveFrom(item.from) }));
  for (const name of ['LICENSE', 'THIRD_PARTY_NOTICES.md', 'THIRD_PARTY_LICENSES.txt']) {
    const resource = extraResources.find(item => item.to === name);
    if (!resource) throw Error('Missing license mapping: ' + name);
    if (licenses && name === 'THIRD_PARTY_LICENSES.txt') resource.from = licenses;
  }
  return {
    appId: yml.appId,
    executableName: yml.productName,
    directories: { output },
    npmRebuild: yml.npmRebuild === true,
    asar: yml.asar !== false,
    files: [...yml.files],
    asarUnpack: [...(yml.asarUnpack || [])],
    win: { signAndEditExecutable: yml.win?.signAndEditExecutable === true },
    extraResources,
  };
}

const { runtimeNotices } = require('./third-party-licenses.cjs');

// Build only through package-mac.cjs, with native Cargo output and the same MCP list.
function macConfig({ output, licenses, binary }) {
  const config = builderConfig({ output, licenses });
  delete config.win;
  config.productName = config.executableName;
  config.publish = null;
  config.mac = { identity: '-', hardenedRuntime: false, notarize: false,
    signIgnore: ['/Contents/Resources/tellurion-service$'], icon: resolveFrom('resources/brand/app.icns') };
  config.extraResources = config.extraResources.filter(r => !r.to.startsWith('src/main/stt/') && r.to !== 'app-update.yml')
    .map(r => {
      if (r.to === 'tellurion-service.exe') return { from: binary, to: 'tellurion-service' };
      if (r.to === 'app.ico') return { from: resolveFrom('resources/brand/app.png'), to: 'app.png' };
      return r;
    });
  return config;
}

module.exports = { macConfig, app, loadBuilderYml, builderConfig, runtimeNotices };
