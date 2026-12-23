// This deliberately recognises a small grammar, not a list of bad substrings.
// Risk reduction, NOT isolation: even npm test may run arbitrary project scripts.
// Executable aliases, hooks and what a program does internally are not observable.
export type CommandRisk = { ask: true } | { ask: false; path?: string };

const ask = { ask: true } as const;
const simple = { ask: false } as const;
const noArgs = /^(?:pwd|get-location|ls|dir|get-childitem|git (?:status(?: --short| -s)?|diff(?: --stat| --name-only)?|log --oneline(?: -[1-9]\d?)?|branch --show-current)|(?:node|npm|cargo|rustc|python|git) --version|npm (?:test|run (?:test|lint|typecheck|build))|cargo (?:test|check|build) --offline)$/i;
const read = /^(?:cat|type|get-content|gc|head|tail) (.+)$/i;
export const sensitivePath = /(?:password|passwd|secret|credential|token|private|auth|login|session|cookie|keystore|keychain|id_rsa|id_ed25519|id_ecdsa|known_hosts|config\.json|(?:^|[._/-])(?:env|key|pem|pfx|p12|kdbx|netrc|npmrc|ssh|aws)(?:$|[._/-]))/i;

/** A non-primary cwd (including an extra root) and every unparsed construct must ask.
 * Do not unwrap nested shells or try to sanitise operators, substitutions or escapes.
 * The caller must additionally check any literal path against the filesystem. */
export function commandRisk(command: unknown, cwd: unknown, root: string): CommandRisk {
  if (!root || cwd !== root || typeof command !== 'string' || !command || command.length > 2048 ||
      /[^a-z0-9_."/ '-]/i.test(command)) return ask;
  const text = command.trim();
  if (noArgs.test(text)) return simple;
  const match = read.exec(text);
  if (!match) return ask;
  const arg = match[1];
  // One literal operand. No options, drive names, hidden files, tilde, Windows
  // device names, relative parents or shell-specific path expansion.
  const quoted = /^"([^"]+)"$/.exec(arg);
  if (!quoted && arg.includes(' ')) return ask;
  const path = quoted?.[1] ?? arg;
  if (sensitivePath.test(path) || !/\.(?:md|rs|tsx?|jsx?|mjs|css|html|py|go|java|c|cpp|h|vue|svelte)$/i.test(path) ||
      path.split('/').some(s => !/^[a-z0-9_][a-z0-9._ -]*$/i.test(s) || /[. ]$/.test(s) ||
        /^(?:aux|con|nul|prn|com\d|lpt\d)(?:\.|$)/i.test(s))) return ask;
  return { ask: false, path };
}
