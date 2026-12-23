import { macIdentity } from './macIdentity';
import { execFile } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { readFile, writeFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

export type Vault = Pick<Electron.SafeStorage, 'encryptString' | 'decryptString' | 'isEncryptionAvailable'>;
export type Grant = { full?: true; peer: string; self: string; fingerprint: string; generation: number };
export type Grants = Record<string, Grant>;
type Identity = { cert: string } & ({ pfx: string; pemKey?: never } | { pemKey: string; pfx?: never });
const exec = promisify(execFile);

// Create a certificate in memory only. No system trust changes, no private key in argv.
export async function generateIdentity(): Promise<Identity> {
  if (process.platform === 'darwin') return macIdentity();
  if (process.platform !== 'win32') throw Error('UNSUPPORTED');
  const script = [
    "$ErrorActionPreference='Stop'",
    '$key=[System.Security.Cryptography.RSACng]::new(2048)',
    "$req=[System.Security.Cryptography.X509Certificates.CertificateRequest]::new('CN=Tellurion',$key,[System.Security.Cryptography.HashAlgorithmName]::SHA256,[System.Security.Cryptography.RSASignaturePadding]::Pkcs1)",
    '$cert=$req.CreateSelfSigned([DateTimeOffset]::UtcNow.AddMinutes(-5),[DateTimeOffset]::UtcNow.AddYears(3))',
    "$pfx=$cert.Export([System.Security.Cryptography.X509Certificates.X509ContentType]::Pfx,'')",
    '@{pfx=[Convert]::ToBase64String($pfx);cert=[Convert]::ToBase64String($cert.RawData)} | ConvertTo-Json -Compress',
  ].join(';');
  try {
    const { stdout } = await exec('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      ['-NoLogo','-NoProfile','-NonInteractive','-Command',script],
      { windowsHide: true, shell: false, timeout: 12000, encoding: 'utf8' });
    return JSON.parse(stdout);
  } catch { throw Error('IDENTITY_UNAVAILABLE'); }
}

type Saved = Identity & { grants: Grants; next?: Identity; repaired?: boolean };
const day = 86_400_000;
const pathFor = (dir: string) => join(dir, 'phone-link-v1.bin');

function details(key: Identity) {
  const cert = new X509Certificate(Buffer.from(key.cert, 'base64'));
  return { pin: cert.fingerprint256.replaceAll(':','').toLowerCase().slice(0,32),
    startsAt: Date.parse(cert.validFrom), expiresAt: Date.parse(cert.validTo) };
}

async function load(directory: string, vault: Vault): Promise<Saved | undefined> {
  if (!vault.isEncryptionAvailable()) throw Error('STORE_OFFLINE');
  let bytes: Buffer;
  try { bytes = await readFile(pathFor(directory)); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw Error('STORE_OFFLINE');
  }
  try {
    const value: Saved = JSON.parse(vault.decryptString(bytes));
    if (!value.grants || typeof value.grants !== 'object' || (!value.pfx && !value.pemKey)) throw Error();
    details(value);
    if (value.next) details(value.next);
    return value;
  } catch { throw Error('STORE_OFFLINE'); }
}

async function save(directory: string, vault: Vault, state: Saved, create = false) {
  const file = pathFor(directory);
  const bytes = vault.encryptString(JSON.stringify(state));
  if (create) return writeFile(file, bytes, { flag: 'wx', mode: 0o600 });
  await writeFile(file + '.tmp', bytes, { mode: 0o600 });
  await rename(file + '.tmp', file);
}

export async function phoneIdentityStatus(directory: string, vault: Vault) {
  const state = await load(directory, vault);
  if (!state) return { state: 'missing' as const };
  const { pin, startsAt, expiresAt } = details(state);
  const now = Date.now();
  const phase = now < startsAt ? 'clock_error' : now >= expiresAt ? 'expired'
    : state.next ? 'renewing' : 'valid';
  return { state: phase, pin, expiresAt, rePairRequired: !!state.repaired };
}

// The service closes the listener and drains its writes before manual replacement.
export async function rebuildPhoneIdentity(directory: string, vault: Vault, expectedPin: string) {
  const old = await load(directory, vault);
  if (!old || details(old).pin !== expectedPin) throw Error('REVISION_CONFLICT');
  await save(directory, vault, { ...await generateIdentity(), grants: {}, repaired: true });
  return phoneIdentityStatus(directory, vault);
}

export async function identity(directory: string, vault: Vault) {
  let saved = await load(directory, vault);
  if (!saved) {
    saved = { ...await generateIdentity(), grants: {} };
    await save(directory, vault, saved, true);
  }
  let state: Saved = saved;
  async function replace(next: Saved) {
    await save(directory, vault, next);
    state = next;
  }
  async function renew() {
    const { startsAt, expiresAt } = details(state);
    const now = Date.now();
    if (now < startsAt) throw Error('CLOCK_ERROR');
    if (state.next && expiresAt - now <= 7 * day) {
      const next = details(state.next);
      if (next.startsAt > now) throw Error('CLOCK_ERROR');
      if (next.expiresAt > now) {
        await replace({ ...state.next, grants: state.grants });
        return;
      }
    }
    if (expiresAt <= now) {
      // No pre-authorized successor. Never silently keep the former grants.
      await replace({ ...await generateIdentity(), grants: {}, repaired: true });
    } else if (!state.next && expiresAt - now <= 90 * day) {
      await replace({ ...state, next: await generateIdentity() });
    }
  }
  await renew();
  const current = details(state);
  const nextPin = state.next && details(state.next).pin;
  return {
    pin: current.pin,
    nextPin,
    get tls() {
      return state.pemKey !== undefined
        ? { key: state.pemKey, cert: new X509Certificate(Buffer.from(state.cert, 'base64')).toString() }
        : { pfx: Buffer.from(state.pfx, 'base64'), passphrase: '' };
    },
    get grants() { return state.grants; },
    valid() {
      const now = Date.now();
      return now >= current.startsAt && now < current.expiresAt;
    },
    renewalDue() {
      const remaining = current.expiresAt - Date.now();
      return remaining <= (state.next ? 7 : 90) * day;
    },
    save(grants: Grants) {
      return replace({ ...state, grants, repaired: state.repaired && !Object.keys(grants).length });
    },
  };
}
