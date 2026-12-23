import { execFile } from 'node:child_process';
import { createPrivateKey, randomBytes, X509Certificate } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// macOS ships LibreSSL. Never add to Keychain trust or put a password in argv.
// Only an encrypted, ephemeral key may touch the private temporary directory.
export async function macIdentity(openssl = '/usr/bin/openssl') {
  const dir = await mkdtemp(join(tmpdir(), 'tellurion-cert-'));
  const file = join(dir, 'encrypted.pem');
  const passphrase = randomBytes(32).toString('hex');
  try {
    const pem = await new Promise<string>((resolve, reject) => {
      const child = execFile(openssl, [
        'req', '-new', '-x509', '-newkey', 'rsa:2048', '-sha256', '-days', '1095',
        '-subj', '/CN=Tellurion', '-passout', 'stdin', '-keyout', file,
      ], { shell: false, windowsHide: true, timeout: 15000, maxBuffer: 65536,
        env: { HOME: dir, PATH: '/usr/bin:/bin' }, encoding: 'utf8' },
      (err, stdout) => err ? reject(Error('IDENTITY_UNAVAILABLE')) : resolve(stdout));
      child.stdin?.on('error', reject).end(passphrase + '\n');
    });
    const cert = new X509Certificate(pem);
    const key = createPrivateKey({ key: await readFile(file), passphrase });
    if (!cert.checkPrivateKey(key)) throw Error('IDENTITY_UNAVAILABLE');
    return { cert: cert.raw.toString('base64'), pemKey: key.export({ format: 'pem', type: 'pkcs8' }).toString() };
  } catch {
    throw Error('IDENTITY_UNAVAILABLE');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
