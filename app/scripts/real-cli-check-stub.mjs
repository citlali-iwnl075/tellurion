#!/usr/bin/env node
// S92 fake CLI for app/scripts/real-cli-check.mjs.
// It NEVER calls a real CLI or the network. It only emits the minimal stdout
// shape that protocol/providers.mjs parseReply() accepts for `claude -p
// --output-format json` and `codex exec --json --ephemeral ... -`, so the
// verification script can exercise the full spawn -> collect -> parse -> judge
// -> cleanup flow offline.
//
// Optional behavior flags (passed through env by the checker; the provider
// env scrub only removes TELLURION_*, DEEPSEEK_API_KEY, NODE_OPTIONS and
// ELECTRON_RUN_AS_NODE, so REAL_CLI_CHECK_STUB_* survives):
//   REAL_CLI_CHECK_STUB_CAPTURE      write a JSON capture of safe flags/stdin/cwd files
//   REAL_CLI_CHECK_STUB_SLEEP_MS     sleep before replying (also spawns a
//                                    sleeper grandchild) to test timeouts/job cleanup
//   REAL_CLI_CHECK_STUB_SECRET=1     emit fake key/token strings in stdout+stderr
//   REAL_CLI_CHECK_STUB_LEAK_GLOBAL=1    change a CLI settings file
//                                    (~/.claude/settings.json) — simulates a
//                                    settings leak (guard alarm, exit 1)
//   REAL_CLI_CHECK_STUB_RECORD_GLOBAL=1  write execution records like a real
//                                    CLI run does (~/.claude/projects, todos,
//                                    statsig, shell-snapshots; ~/.claude.json
//                                    counters + projects[<cwd>]; ~/.codex
//                                    sessions, log, history.jsonl) — no alarm,
//                                    only recorded in results.json info
//                                    (both are only used by tests that point
//                                    USERPROFILE/APPDATA at a fake home)

import { diagnosticArgs, knowledgeSummary } from './cli-diagnostics.mjs';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const REPLY = process.env.REAL_CLI_CHECK_STUB_REPLY ?? '1 alpha.md';
const sleepMs = Number(process.env.REAL_CLI_CHECK_STUB_SLEEP_MS ?? '0') || 0;
const emitSecret = process.env.REAL_CLI_CHECK_STUB_SECRET === '1';
const leakGlobal = process.env.REAL_CLI_CHECK_STUB_LEAK_GLOBAL === '1';
const recordGlobal = process.env.REAL_CLI_CHECK_STUB_RECORD_GLOBAL === '1';
const capturePath = process.env.REAL_CLI_CHECK_STUB_CAPTURE ?? '';

const argv = process.argv.slice(2);
const provider = argv[0] === 'exec' ? 'codex' : 'claude';

// Fake secrets, assembled at runtime so this source never contains a complete
// key-shaped literal (keeps secret scanners quiet). Every one must be masked
// in results.json.
const FAKE = {
  anthropic: 'sk' + '-ant-api03-' + 'STUBFAKEANT0123456789abcdef',
  openai: 'sk' + '-proj-' + 'STUBFAKEPROJ0123456789abcdef',
  bearer: ['stub', 'bearer', 'token', 'STUBFAKE0123456789'].join('.'),
  github: 'gh' + 'p_' + 'STUBFAKEGHP0123456789abcdefghijklmnop',
  jwt: ['eyJ' + 'hbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJzdHViLWNoZWNrIn0', 'STUBFAKESIG0123456789abcdef'].join('.'),
  hex: '0123456789abcdef'.repeat(2) + '01234567',
};

function listFiles(dir, base = dir, out = [], depth = 0) {
  if (depth > 4 || out.length >= 80) return out;
  let entries = [];
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const ent of entries) {
    const full = join(dir, ent.name);
    const rel = base === dir ? ent.name : full.slice(base.length + 1).replaceAll('\\', '/');
    if (ent.isDirectory()) { out.push(rel + '/'); listFiles(full, base, out, depth + 1); }
    else out.push(rel);
  }
  return out;
}

let stdin = '';
process.stdin.setEncoding('utf8');
try {
  for await (const chunk of process.stdin) stdin += chunk;
} catch { /* ignore broken pipe */ }

let child = null;
if (sleepMs > 0) {
  child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
}

if (capturePath) {
  const cwd = process.cwd();
  const mcpConfigPath = join(cwd, 'tellurion-mcp.json');
  const mcpConfigPresent = existsSync(mcpConfigPath);
  let mcpServer = null;
  if (mcpConfigPresent) {
    try { mcpServer = knowledgeSummary(JSON.parse(readFileSync(mcpConfigPath, 'utf8'))); } catch { /* no raw fallback */ }
  }
  const evidence = {
    provider,
    pid: process.pid,
    childPid: child?.pid ?? null,
    flags: diagnosticArgs(argv),
    cwd,
    stdin,
    startedAt: new Date().toISOString(),
    mcpConfigPresent,
    mcpServer,
    claudeSkills: listFiles(join(cwd, '.claude', 'skills')),
    codexSkills: listFiles(join(cwd, '.agents', 'skills')),
    cwdTopLevel: listFiles(cwd).filter((p) => !p.includes('/')),
  };
  try {
    mkdirSync(dirname(capturePath), { recursive: true });
    writeFileSync(capturePath, JSON.stringify(evidence, null, 2), 'utf8');
  } catch { /* evidence is best-effort */ }
}

if (sleepMs > 0) {
  await new Promise((resolve) => setTimeout(resolve, sleepMs));
  try { child?.kill(); } catch { /* ignore */ }
}

if (leakGlobal) {
  // Simulate touching a global SETTINGS file (guard must alarm).
  const home = process.env.USERPROFILE || process.env.HOME;
  if (home) {
    const p = join(home, '.claude', 'settings.json');
    let cfg = {};
    if (existsSync(p)) {
      try { cfg = JSON.parse(readFileSync(p, 'utf8')) || {}; } catch { cfg = {}; }
    }
    if (typeof cfg !== 'object' || Array.isArray(cfg)) cfg = {};
    cfg._stubLeak = Date.now();
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
  }
}

if (recordGlobal) {
  // Simulate what a real CLI writes on every run: execution records only
  // (guard must NOT alarm, but must list them in results.json).
  const home = process.env.USERPROFILE || process.env.HOME;
  if (home) {
    const cwd = process.cwd();
    const slug = cwd.replace(/[^A-Za-z0-9]/g, '-');
    const writes = [
      [join(home, '.claude', 'projects', slug, 'session.jsonl'), '{"type":"stub-session"}\n'],
      [join(home, '.claude', 'todos', 'stub-todo.json'), '[]\n'],
      [join(home, '.claude', 'statsig', 'statsig.json'), '{"stub":true}\n'],
      [join(home, '.claude', 'shell-snapshots', 'snapshot-stub.json'), '{"stub":true}\n'],
      [join(home, '.codex', 'sessions', 'stub-session.jsonl'), '{"type":"stub-session"}\n'],
      [join(home, '.codex', 'log', 'codex.log'), 'stub log\n'],
      [join(home, '.codex', 'history.jsonl'), '{"text":"stub"}\n'],
    ];
    for (const [p, text] of writes) {
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, text, 'utf8');
    }
    const claudeJsonPath = join(home, '.claude.json');
    let cfg = {};
    if (existsSync(claudeJsonPath)) {
      try { cfg = JSON.parse(readFileSync(claudeJsonPath, 'utf8')) || {}; } catch { cfg = {}; }
    }
    if (typeof cfg !== 'object' || Array.isArray(cfg)) cfg = {};
    cfg.numStartups = (Number(cfg.numStartups) || 0) + 1;
    if (!cfg.projects || typeof cfg.projects !== 'object' || Array.isArray(cfg.projects)) cfg.projects = {};
    const prev = cfg.projects[cwd] && typeof cfg.projects[cwd] === 'object' ? cfg.projects[cwd] : {};
    cfg.projects[cwd] = { ...prev, lastCost: 0.01 };
    writeFileSync(claudeJsonPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
  }
}

let stdout = '';
let stderr = '';
if (provider === 'codex') {
  const rows = [
    { type: 'thread.started', thread_id: 'stub-thread' },
    { type: 'turn.started' },
  ];
  if (emitSecret) {
    rows.push({ type: 'debug', note: 'OPENAI_API_KEY=' + FAKE.openai, auth: 'Authorization: Bearer ' + FAKE.bearer });
  }
  rows.push({ type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text: REPLY } });
  rows.push({ type: 'turn.completed', model: 'stub-model', usage: { input_tokens: 3, cached_input_tokens: 0, output_tokens: 2 } });
  stdout = rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
  if (emitSecret) {
    stderr = 'stub stderr: x-api-key: ' + FAKE.anthropic + '\n'
      + 'Authorization: Bearer ' + FAKE.bearer + '\n'
      + 'github ' + FAKE.github + ' jwt ' + FAKE.jwt + ' hex ' + FAKE.hex + '\n';
  }
} else {
  const obj = {
    type: 'result', subtype: 'success', is_error: false, duration_ms: 12, num_turns: 1,
    result: REPLY, session_id: 'stub-session-0001', total_cost_usd: 0,
    usage: { input_tokens: 3, output_tokens: 2 },
  };
  if (emitSecret) {
    obj.debug = {
      key: 'ANTHROPIC_API_KEY=' + FAKE.anthropic,
      header: 'Authorization: Bearer ' + FAKE.bearer,
      github: FAKE.github, jwt: FAKE.jwt, hex: FAKE.hex,
    };
  }
  stdout = JSON.stringify(obj) + '\n';
  if (emitSecret) {
    stderr = 'stub stderr: ANTHROPIC_API_KEY=' + FAKE.anthropic + '\n'
      + 'Authorization: Bearer ' + FAKE.bearer + '\n'
      + 'token ' + FAKE.github + ' ' + FAKE.jwt + ' ' + FAKE.hex + '\n';
  }
}

process.stdout.write(stdout, () => {
  process.stderr.write(stderr, () => process.exit(0));
});
