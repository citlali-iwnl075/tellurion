/**
 * Device pairing v1, phone side (protocol/device-pairing.md).
 *
 * Pure browser TS: only WebCrypto (`crypto.subtle`), no Node APIs and no packages, so the same
 * file runs in the app renderer and in the Capacitor build. Nothing here logs anything; the
 * pairing code from a scanned QR must never be written to a log.
 */

export const PAIR_PREFIX = 'Tellurion/pair/v1';
export const PROVE_PREFIX = 'Tellurion/prove/v1';
export const DEVICE_NAME_MAX_BYTES = 96;

export const PAIRING_PLATFORMS = ['android', 'ios', 'ipados'] as const;
export type PairingPlatform = (typeof PAIRING_PLATFORMS)[number];

export type PairMessageInput = {
  inviteId: string;
  publicKey: string;
  platform: PairingPlatform;
  name: string;
};

export type ProveMessageInput = {
  deviceId: string;
  generation: number;
  nonce: string;
};

/** The content of a pairing QR: compact JSON `{"v":1,"inviteId":"…","code":"…","expiresAt":0}`. */
export type InvitePayload = {
  v: 1;
  inviteId: string;
  code: string;
  expiresAt: number;
};

const UNCOMPRESSED_P256_RE = /^04[0-9a-f]{128}$/;
const STRICT_HEX_RE = /^[0-9a-f]+$/;
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CODE_RE = /^[0-9]{8}$/;
const INVITE_KEYS = ['code', 'expiresAt', 'inviteId', 'v'];

const encoder = new TextEncoder();

const bytesToHex = (bytes: Uint8Array): string => {
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
};

const hexToBytes = (hex: string): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(new ArrayBuffer(hex.length / 2));
  for (let i = 0; i < out.length; i += 1) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
};

/** New per-device P-256 ECDSA key. The private key is not extractable and only usable for signing. */
export async function generateDeviceKey(): Promise<CryptoKeyPair> {
  return crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
}

/** SEC1 uncompressed public key: 65 bytes starting with 04, lowercase hex. */
export async function exportPublicKeyHex(publicKey: CryptoKey): Promise<string> {
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', publicKey));
  if (raw.byteLength !== 65 || raw[0] !== 0x04) {
    throw new Error('expected an uncompressed P-256 public key');
  }
  return bytesToHex(raw);
}

/** SHA-256 of the raw public key bytes, lowercase hex. */
export async function fingerprint(publicKeyHex: string): Promise<string> {
  if (typeof publicKeyHex !== 'string' || !UNCOMPRESSED_P256_RE.test(publicKeyHex)) {
    throw new TypeError('publicKeyHex must be a 65-byte uncompressed P-256 key in lowercase hex');
  }
  const digest = await crypto.subtle.digest('SHA-256', hexToBytes(publicKeyHex));
  return bytesToHex(new Uint8Array(digest));
}

/** First 16 hex characters of a fingerprint, four groups of four, for the two sides to compare by eye. */
export function fingerprintGroups(fingerprintHex: string): string[] {
  if (
    typeof fingerprintHex !== 'string' ||
    fingerprintHex.length < 16 ||
    !STRICT_HEX_RE.test(fingerprintHex)
  ) {
    throw new TypeError('fingerprintHex must be lowercase hex');
  }
  const head = fingerprintHex.slice(0, 16);
  return [head.slice(0, 4), head.slice(4, 8), head.slice(8, 12), head.slice(12, 16)];
}

function assertSingleLine(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || value.length === 0 || /[\r\n]/.test(value)) {
    throw new TypeError(`${label} must be a non-empty single-line string`);
  }
}

/**
 * `Tellurion/pair/v1\n{inviteId}\n{publicKey}\n{platform}\n{name}` (UTF-8, no trailing LF).
 * The short code is deliberately absent: it is checked separately, never signed.
 */
export function pairMessage(input: PairMessageInput): string {
  const { inviteId, publicKey, platform, name } = input;
  assertSingleLine(inviteId, 'inviteId');
  if (typeof publicKey !== 'string' || !UNCOMPRESSED_P256_RE.test(publicKey)) {
    throw new TypeError('publicKey must be a 65-byte uncompressed P-256 key in lowercase hex');
  }
  if (!PAIRING_PLATFORMS.includes(platform)) {
    throw new TypeError('platform must be android, ios or ipados');
  }
  if (!validateDeviceName(name)) {
    throw new TypeError('invalid device name');
  }
  return `${PAIR_PREFIX}\n${inviteId}\n${publicKey}\n${platform}\n${name}`;
}

/** `Tellurion/prove/v1\n{deviceId}\n{generation}\n{nonce}`; generation in plain decimal, no leading zeros. */
export function proveMessage(input: ProveMessageInput): string {
  const { deviceId, generation, nonce } = input;
  assertSingleLine(deviceId, 'deviceId');
  if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 0) {
    throw new TypeError('generation must be a non-negative safe integer');
  }
  assertSingleLine(nonce, 'nonce');
  return `${PROVE_PREFIX}\n${deviceId}\n${generation}\n${nonce}`;
}

/**
 * ECDSA P-256 / SHA-256 over the UTF-8 message. WebCrypto already returns the fixed-width
 * r‖s form (64 bytes), which is what ring's ECDSA_P256_SHA256_FIXED verifies.
 */
export async function sign(privateKey: CryptoKey, message: string): Promise<string> {
  const signature = new Uint8Array(
    await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, encoder.encode(message)),
  );
  if (signature.byteLength !== 64) {
    throw new Error(`unexpected ECDSA P-256 signature length: ${signature.byteLength}`);
  }
  return bytesToHex(signature);
}

/**
 * Parses the scanned pairing QR. Returns null for anything that is not exactly
 * `{"v":1,"inviteId":"<uuid v4>","code":"<8 digits>","expiresAt":<positive integer>}`
 * (extra or missing fields, wrong types, wrong version all fail).
 * The caller still has to check the invitation, the address and the deadline.
 */
export function parseInvitePayload(text: string): InvitePayload | null {
  if (typeof text !== 'string') return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (
    keys.length !== INVITE_KEYS.length ||
    !INVITE_KEYS.every((key) => Object.prototype.hasOwnProperty.call(record, key))
  ) {
    return null;
  }
  if (record.v !== 1) return null;
  if (typeof record.inviteId !== 'string' || !UUID_V4_RE.test(record.inviteId)) return null;
  if (typeof record.code !== 'string' || !CODE_RE.test(record.code)) return null;
  if (
    typeof record.expiresAt !== 'number' ||
    !Number.isSafeInteger(record.expiresAt) ||
    record.expiresAt <= 0
  ) {
    return null;
  }
  return { v: 1, inviteId: record.inviteId, code: record.code, expiresAt: record.expiresAt };
}

/** Unicode White_Space as Rust's `str::trim` sees it (JS `trim` also strips U+FEFF, which Rust keeps). */
const WHITESPACE_EDGE_RE =
  /^[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]|[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]$/;

/** Bidi embedding/isolate overrides plus the marks the service also rejects (U+061C, U+200E, U+200F). */
const BIDI_CONTROLS = new Set([
  0x061c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069,
]);
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/**
 * Same rules as the service's `valid_name`: 1..96 UTF-8 bytes, no leading/trailing whitespace,
 * no control characters, no bidi override characters.
 */
export function validateDeviceName(name: string): boolean {
  if (typeof name !== 'string') return false;
  const byteLength = encoder.encode(name).byteLength;
  if (byteLength < 1 || byteLength > DEVICE_NAME_MAX_BYTES) return false;
  if (LONE_SURROGATE_RE.test(name)) return false;
  if (WHITESPACE_EDGE_RE.test(name)) return false;
  for (const char of name) {
    const codePoint = char.codePointAt(0) as number;
    if (codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f)) return false;
    if (BIDI_CONTROLS.has(codePoint)) return false;
  }
  return true;
}
