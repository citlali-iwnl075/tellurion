'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const entries = require('./mcp-entries.json').map(name => name + 'Mcp.js');
const chunkFile = /^out\/main\/chunks\/[A-Za-z][A-Za-z0-9_]*-[A-Za-z0-9_-]{8}\.js$/;
const mainFiles = ['out/main/index.js', 'out/preload/index.js', 'out/renderer/index.html',
  ...entries.map(file => 'out/main/' + file)];

function buildFile(rel) {
  return mainFiles.includes(rel) || chunkFile.test(rel) || /^out\/renderer\/assets\/[\w-]+\.(?:css|js)$/.test(rel);
}

function requiredChunks(files) {
  for (const rel of mainFiles) if (!files.has(rel)) throw Error('Missing ' + rel);
  const chunks = [...files].filter(f => chunkFile.test(f)).sort();
  if (!chunks.some(f => f.startsWith('out/main/chunks/index-'))) throw Error('Missing shared index chunk');
  return chunks;
}

function verifyMcp(files, chunks) {
  const expected = new Set([...entries.map(file => 'mcp/' + file),
    ...chunks.map(file => file.replace(/^out\/main\//, 'mcp/'))]);
  for (const rel of files) {
    if (rel.startsWith('mcp/') && !expected.delete(rel)) throw Error('Unexpected MCP resource: ' + rel);
  }
  if (expected.size) throw Error('Missing MCP resource: ' + [...expected].join(', '));
}

// Only the packaging build uses these flags. Keep existing flags, including paths with spaces.
function releaseEnv(env, project) {
  const flags = env.CARGO_ENCODED_RUSTFLAGS !== undefined
    ? env.CARGO_ENCODED_RUSTFLAGS.split('\x1f').filter(Boolean)
    : (env.RUSTFLAGS || '').split(/\s+/).filter(Boolean);
  const home = env.CARGO_HOME || (env.USERPROFILE && path.join(env.USERPROFILE, '.cargo'));
  for (const [dir, target] of [[project, '/src'], [home, '/cargo']]) {
    if (dir && path.isAbsolute(dir)) flags.push('--remap-path-prefix=' + dir + '=' + target);
  }
  return { ...env, CARGO_ENCODED_RUSTFLAGS: flags.join('\x1f') };
}

function checkText(bytes, file) {
  const pattern = /(?:sk-|ghp_|github_pat_)[\w-]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|data:[^,]{1,80};base64,[A-Za-z0-9+/]{80}|[A-Z]:[\\/]+(?:Users|AI-Data|AI-Projects|dev-cache)[\\/]/i;
  if (bytes.includes('\u5c0f\u831c') || bytes.includes('\u5c0f\u831c', 0, 'utf16le') ||
      /\\u5c0f\\u831c|\x78iaoqian@localhost/i.test(bytes.toString('latin1')) || pattern.test(bytes.toString('latin1')) ||
      (bytes.includes(0) && (pattern.test(bytes.toString('utf16le')) || pattern.test(bytes.toString('utf16le', 1))))) {
    throw Error('Review content of ' + file);
  }
}

function resourceHash(file, label) {
  if (!fs.lstatSync(file).isFile()) throw Error('Expected regular resource: ' + label);
  const bytes = fs.readFileSync(file);
  checkText(bytes, label);
  return createHash('sha256').update(bytes).digest('hex');
}

// Use the artifact reported by this Cargo invocation, even with a custom target directory.
function serviceArtifact(messages, mac = false) {
  const artifacts = messages.trim().split(/\r?\n/).map(line => JSON.parse(line))
    .filter(m => m.reason === 'compiler-artifact' && m.target.name === 'tellurion-service' &&
      m.target.kind.includes('bin') && m.executable);
  if (artifacts.length !== 1 || !path.isAbsolute(artifacts[0].executable) ||
      path.basename(artifacts[0].executable) !== (mac ? 'tellurion-service' : 'tellurion-service.exe')) throw Error('Missing or ambiguous service artifact');
  return artifacts[0].executable;
}

function listFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const f of fs.readdirSync(dir, { recursive: true })) {
    const stat = fs.lstatSync(path.join(dir, f));
    if (stat.isDirectory()) continue;
    if (!stat.isFile()) throw Error('Unexpected non-file resource');
    out.push(f.replaceAll('\\', '/'));
  }
  return out;
}

// Take a snapshot before builder runs. Never compare two files read only after copying.
function snapshotResources(items, chunks, serviceHash, mac = false) {
  const hashes = new Map();
  function add(rel, file) {
    if (hashes.has(rel) || !rel || rel.includes(':') || rel.split('/').some(s => !s || s === '.' || s === '..')) {
      throw Error('Invalid resource destination');
    }
    hashes.set(rel, resourceHash(file, rel));
  }
  for (const { from, to, filter } of items) {
    const rel = to.replaceAll('\\', '/');
    if (fs.lstatSync(from).isDirectory()) {
      const files = listFiles(from).filter(file =>
        !filter || filter.some(pattern => path.posix.matchesGlob(file, pattern)));
      if (!files.length) throw Error('Empty resource dir: ' + rel);
      for (const file of files) add(rel + '/' + file, path.join(from, file));
    } else add(rel, from);
  }
  if (hashes.get(mac ? 'tellurion-service' : 'tellurion-service.exe') !== serviceHash) throw Error('Service changed before packaging');
  verifyMcp(hashes.keys(), chunks);
  return hashes;
}

function verifyResources(dir, hashes, chunks) {
  const files = listFiles(dir);
  verifyMcp(files, chunks);
  for (const rel of files) {
    if (rel === 'app.asar' || rel.startsWith('app.asar.unpacked/')) continue;
    if (!hashes.has(rel) || resourceHash(path.join(dir, rel), rel) !== hashes.get(rel)) {
      throw Error('Resource mismatch: ' + rel);
    }
  }
  for (const rel of hashes.keys()) if (!files.includes(rel)) throw Error('Missing resource: ' + rel);
}

module.exports = { releaseEnv, buildFile, chunkFile, requiredChunks, verifyMcp, checkText, resourceHash, serviceArtifact,
  listFiles, snapshotResources, verifyResources };
