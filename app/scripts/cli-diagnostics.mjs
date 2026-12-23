// Diagnostics retain only known switches and test values. Never persist process
// arguments, MCP environment values, or a fallback excerpt of malformed config.
import { basename } from 'node:path';

const flags = new Set([
  'exec', '-', '-c', '-p', '--json', '--ephemeral', '--skip-git-repo-check',
  '--ignore-user-config', '--ignore-rules', '--sandbox', '--tools', '--strict-mcp-config',
  '--disable-slash-commands', '--setting-sources', '--mcp-config', '--allowedTools',
  '--plugin-dir', '--no-session-persistence', '--output-format', '--input-format',
  '--permission-prompt-tool', '--model', '--verbose', '--job-runner', '--',
]);
const safeValues = new Set([
  '', 'read-only', 'project', 'project,local', 'mcp__tellurion_knowledge__*',
  'approval_policy="never"', 'json', 'stream-json', 'stdio',
  'mcp_servers.tellurion_knowledge.env.ELECTRON_RUN_AS_NODE="1"',
]);
const names = new Set(['real-cli-check-stub.mjs', 'tellurion-mcp.json', 'plugin']);

export function diagnosticArgs(args) {
  return args.map(value => {
    if (typeof value !== 'string') return '<omitted>';
    if (flags.has(value) || safeValues.has(value)) return value;
    const name = basename(value);
    if (names.has(name)) return name;
    const key = /^mcp_servers\.tellurion_knowledge\.(command|args)=/.exec(value);
    return key ? key[0] + '<omitted>' : '<omitted>';
  });
}

export function knowledgeSummary(config) {
  const server = config?.mcpServers?.tellurion_knowledge;
  if (!server) return null;
  const known = ['ELECTRON_RUN_AS_NODE', 'TELLURION_KNOWLEDGE_ROOTS', 'TELLURION_USERDATA'];
  return {
    command: basename(server.command ?? '') === basename(process.execPath) ? basename(process.execPath) : '<omitted>',
    entry: basename(server.args?.[0] ?? '') === 'knowledgeMcp.js' ? 'knowledgeMcp.js' : '<omitted>',
    envKeys: known.filter(key => Object.hasOwn(server.env ?? {}, key)),
  };
}
