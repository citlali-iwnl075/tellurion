import { randomUUID } from 'node:crypto';
import { lstat, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// Codex exec runs in a fresh, private provider directory. The workspace app-server
// receives an in-memory object instead. Never create token files in project folders.
export async function codexFileEnv(
  env: Readonly<Record<string, string>>,
  cwd: string,
  files: string[]
): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (!key.endsWith('_TOKEN')) {
      result[key] = value;
      continue;
    }
    const name = '.tellurion-' + randomUUID() + '.json';
    const file = join(cwd, name);
    await writeFile(file, JSON.stringify({ [key]: value }), { flag: 'wx', mode: 0o600 });
    files.push(file);
    result[key + '_FILE'] = name;
  }
  return result;
}

export async function brokerEnv(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
  cwd = process.cwd()
): Promise<Record<string, string | undefined>> {
  const name = env[key + '_FILE'];
  if (name === undefined) return env;
  try {
    if (env[key] !== undefined || !/^\.tellurion-[a-f0-9-]{36}\.json$/.test(name)) throw Error();
    const file = join(cwd, name);
    const stat = await lstat(file);
    if (!stat.isFile() || stat.size > 2048) throw Error();
    const data = JSON.parse(await readFile(file, 'utf8'));
    if (typeof data?.[key] !== 'string') throw Error();
    return { ...env, [key]: data[key] };
  } catch {
    throw Error('Invalid broker configuration');
  }
}
