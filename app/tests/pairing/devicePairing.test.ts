// @vitest-environment node
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  DEVICE_NAME_MAX_BYTES,
  exportPublicKeyHex,
  fingerprint,
  fingerprintGroups,
  generateDeviceKey,
  PAIR_PREFIX,
  PAIRING_PLATFORMS,
  pairMessage,
  parseInvitePayload,
  PROVE_PREFIX,
  proveMessage,
  sign,
  validateDeviceName,
  type InvitePayload,
  type PairingPlatform,
} from '../../src/shared/pairing/devicePairing';

/** Self-chosen fixed P-256 private key (JWK) so the public key, fingerprint and messages are stable. */
const FIXED_PRIVATE_JWK: JsonWebKey = {
  key_ops: ['sign'],
  ext: true,
  kty: 'EC',
  x: 'byBuqwgkgjn-uL1PGBlu_rSG6q51CQiv-o8MdzpO2o4',
  y: 's6YKfM6_enm954NPp4V5UQ5C78n4ZNtN38N0EJRp7do',
  crv: 'P-256',
  d: 'ws74f5Dp0hhINydmCzkKhepoD4hTwuwPBRcn_-tJnzM',
};
const FIXED_PUBLIC_JWK: JsonWebKey = {
  key_ops: ['verify'],
  ext: true,
  kty: 'EC',
  x: FIXED_PRIVATE_JWK.x,
  y: FIXED_PRIVATE_JWK.y,
  crv: 'P-256',
};

const FIXED_PUBLIC_HEX =
  '046f206eab08248239feb8bd4f18196efeb486eaae750908affa8f0c773a4eda8eb3a60a7ccebf7a79bde7834fa78579510e42efc9f864db4ddfc374109469edda';
const FIXED_FINGERPRINT = '7beac0cd342711433b75832a7a5027b3506fcbd57a51c9d712600089db1bde1c';

const FIXED_INVITE_ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const FIXED_NAME = '小鲸鱼的手机'; // 与 protocol/fixtures/device-pairing-v1.json 的固定值一致（protocol 不在 S472 范围，先保留）
const FIXED_DEVICE_ID = `device-${FIXED_INVITE_ID}`;
const FIXED_GENERATION = 3;
const FIXED_NONCE = '7a3c9e1b5d2f4068a1c3e5d7f9024b6c8e0a2c4e6f8b1d3f5a7c9e0b2d4f6a8c';

const FIXED_PAIR_MESSAGE = [
  'Tellurion/pair/v1',
  FIXED_INVITE_ID,
  FIXED_PUBLIC_HEX,
  'android',
  FIXED_NAME,
].join('\n');
const FIXED_PROVE_MESSAGE = [
  'Tellurion/prove/v1',
  FIXED_DEVICE_ID,
  String(FIXED_GENERATION),
  FIXED_NONCE,
].join('\n');

type PairingFixture = {
  version: number;
  publicKey: string;
  fingerprint: string;
  pair: {
    inviteId: string;
    platform: PairingPlatform;
    name: string;
    message: string;
    signature: string;
  };
  prove: {
    deviceId: string;
    generation: number;
    nonce: string;
    message: string;
    signature: string;
  };
};

const fixture = JSON.parse(
  readFileSync(new URL('../../../protocol/fixtures/device-pairing-v1.json', import.meta.url), 'utf8'),
) as PairingFixture;

const hexToBytes = (hex: string): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(new ArrayBuffer(hex.length / 2));
  for (let i = 0; i < out.length; i += 1) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
};

const importFixedPrivate = (): Promise<CryptoKey> =>
  crypto.subtle.importKey('jwk', FIXED_PRIVATE_JWK, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);

const importFixedPublic = (): Promise<CryptoKey> =>
  crypto.subtle.importKey('jwk', FIXED_PUBLIC_JWK, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['verify']);

const verify = async (publicKeyHex: string, message: string, signatureHex: string): Promise<boolean> => {
  const key = await crypto.subtle.importKey(
    'raw',
    hexToBytes(publicKeyHex),
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['verify'],
  );
  return crypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' },
    key,
    hexToBytes(signatureHex),
    new TextEncoder().encode(message),
  );
};

const validInvite = (overrides: Record<string, unknown> = {}): string =>
  JSON.stringify({
    v: 1,
    inviteId: '550e8400-e29b-41d4-a716-446655440000',
    code: '00012345',
    expiresAt: 1893456000000,
    ...overrides,
  });

describe('generateDeviceKey / exportPublicKeyHex', () => {
  it('generates a P-256 ECDSA key whose private half cannot be extracted', async () => {
    const pair = await generateDeviceKey();
    expect(pair.privateKey.type).toBe('private');
    expect(pair.privateKey.algorithm).toMatchObject({ name: 'ECDSA', namedCurve: 'P-256' });
    expect(pair.privateKey.extractable).toBe(false);
    expect(pair.privateKey.usages).toEqual(['sign']);
    expect(pair.publicKey.extractable).toBe(true);
    expect(pair.publicKey.usages).toEqual(['verify']);
    await expect(crypto.subtle.exportKey('raw', pair.privateKey)).rejects.toThrow();
  });

  it('exports the public key as 65-byte SEC1 uncompressed lowercase hex starting with 04', async () => {
    const a = await generateDeviceKey();
    const b = await generateDeviceKey();
    const hexA = await exportPublicKeyHex(a.publicKey);
    const hexB = await exportPublicKeyHex(b.publicKey);
    expect(hexA).toMatch(/^04[0-9a-f]{128}$/);
    expect(hexA).toHaveLength(130);
    expect(hexA.startsWith('04')).toBe(true);
    expect(hexB).toMatch(/^04[0-9a-f]{128}$/);
    expect(hexA).not.toBe(hexB);
  });

  it('fixed JWK yields the expected public key', async () => {
    const publicKey = await importFixedPublic();
    expect(await exportPublicKeyHex(publicKey)).toBe(FIXED_PUBLIC_HEX);
  });
});

describe('fingerprint / fingerprintGroups', () => {
  it('is SHA-256 of the raw public key bytes, lowercase hex', async () => {
    const fp = await fingerprint(FIXED_PUBLIC_HEX);
    expect(fp).toBe(FIXED_FINGERPRINT);
    expect(fp).toMatch(/^[0-9a-f]{64}$/);
    const independent = createHash('sha256').update(Buffer.from(hexToBytes(FIXED_PUBLIC_HEX))).digest('hex');
    expect(fp).toBe(independent);
  });

  it('changes when the key bytes change', async () => {
    const last = FIXED_PUBLIC_HEX.slice(-1) === '0' ? '1' : '0';
    const other = `${FIXED_PUBLIC_HEX.slice(0, -1)}${last}`;
    expect(await fingerprint(other)).not.toBe(FIXED_FINGERPRINT);
  });

  it('rejects anything that is not a 65-byte uncompressed P-256 key in lowercase hex', async () => {
    for (const bad of [
      '',
      FIXED_PUBLIC_HEX.slice(2),
      `${FIXED_PUBLIC_HEX}00`,
      `02${FIXED_PUBLIC_HEX.slice(2)}`,
      FIXED_PUBLIC_HEX.toUpperCase(),
      FIXED_PUBLIC_HEX.replace('f', 'g'),
      null as unknown as string,
      123 as unknown as string,
    ]) {
      await expect(fingerprint(bad)).rejects.toThrow(TypeError);
    }
  });

  it('groups the first 16 hex characters into four groups of four', () => {
    expect(fingerprintGroups(FIXED_FINGERPRINT)).toEqual(['7bea', 'c0cd', '3427', '1143']);
    expect(fingerprintGroups(FIXED_FINGERPRINT).join(' ')).toBe('7bea c0cd 3427 1143');
    // Only the first 16 characters matter.
    expect(fingerprintGroups('0123456789abcdef0123456789abcdef')).toEqual(['0123', '4567', '89ab', 'cdef']);
  });

  it('rejects fingerprints that are too short or not lowercase hex', () => {
    for (const bad of ['', '0123456789abcde', '0123456789ABCDEF', '0123456789abcdeg', null as unknown as string]) {
      expect(() => fingerprintGroups(bad)).toThrow(TypeError);
    }
  });
});

describe('pairMessage / proveMessage', () => {
  it('builds the exact pair message from the protocol: LF-joined, UTF-8, no trailing LF', () => {
    const message = pairMessage({
      inviteId: FIXED_INVITE_ID,
      publicKey: FIXED_PUBLIC_HEX,
      platform: 'android',
      name: FIXED_NAME,
    });
    expect(message).toBe(FIXED_PAIR_MESSAGE);
    expect(message).toBe(
      `Tellurion/pair/v1\n${FIXED_INVITE_ID}\n${FIXED_PUBLIC_HEX}\nandroid\n${FIXED_NAME}`,
    );
    expect(PAIR_PREFIX).toBe('Tellurion/pair/v1');
    expect(message.endsWith('\n')).toBe(false);
    expect(message.split('\n')).toEqual([
      'Tellurion/pair/v1',
      FIXED_INVITE_ID,
      FIXED_PUBLIC_HEX,
      'android',
      FIXED_NAME,
    ]);
  });

  it('builds the exact prove message with a plain decimal generation', () => {
    const message = proveMessage({
      deviceId: FIXED_DEVICE_ID,
      generation: FIXED_GENERATION,
      nonce: FIXED_NONCE,
    });
    expect(message).toBe(FIXED_PROVE_MESSAGE);
    expect(PROVE_PREFIX).toBe('Tellurion/prove/v1');
    expect(message.endsWith('\n')).toBe(false);
    expect(message.split('\n')).toEqual([
      'Tellurion/prove/v1',
      FIXED_DEVICE_ID,
      '3',
      FIXED_NONCE,
    ]);
    expect(proveMessage({ deviceId: 'd', generation: 0, nonce: 'n' })).toBe('Tellurion/prove/v1\nd\n0\nn');
    expect(proveMessage({ deviceId: 'd', generation: 1234567890, nonce: 'n' })).toContain('\n1234567890\n');
  });

  it('supports each platform label', () => {
    for (const platform of PAIRING_PLATFORMS) {
      const message = pairMessage({
        inviteId: FIXED_INVITE_ID,
        publicKey: FIXED_PUBLIC_HEX,
        platform,
        name: 'Phone',
      });
      expect(message.split('\n')[3]).toBe(platform);
    }
  });

  it('rejects bad pair inputs instead of signing a malformed message', () => {
    const good = {
      inviteId: FIXED_INVITE_ID,
      publicKey: FIXED_PUBLIC_HEX,
      platform: 'android' as PairingPlatform,
      name: 'Phone',
    };
    expect(() => pairMessage({ ...good, inviteId: '' })).toThrow(TypeError);
    expect(() => pairMessage({ ...good, inviteId: 'a\nb' })).toThrow(TypeError);
    expect(() => pairMessage({ ...good, publicKey: '04ab' })).toThrow(TypeError);
    expect(() => pairMessage({ ...good, publicKey: FIXED_PUBLIC_HEX.toUpperCase() })).toThrow(TypeError);
    expect(() => pairMessage({ ...good, platform: 'windows' as PairingPlatform })).toThrow(TypeError);
    expect(() => pairMessage({ ...good, name: ' leading' })).toThrow(TypeError);
    expect(() => pairMessage({ ...good, name: 'two\nlines' })).toThrow(TypeError);
    expect(() => pairMessage({ ...good, name: '' })).toThrow(TypeError);
  });

  it('rejects bad prove inputs', () => {
    const good = { deviceId: 'device-1', generation: 1, nonce: 'ab'.repeat(32) };
    expect(() => proveMessage({ ...good, deviceId: '' })).toThrow(TypeError);
    expect(() => proveMessage({ ...good, deviceId: 'a\nb' })).toThrow(TypeError);
    expect(() => proveMessage({ ...good, nonce: '' })).toThrow(TypeError);
    expect(() => proveMessage({ ...good, nonce: 'a\rb' })).toThrow(TypeError);
    expect(() => proveMessage({ ...good, generation: -1 })).toThrow(TypeError);
    expect(() => proveMessage({ ...good, generation: 1.5 })).toThrow(TypeError);
    expect(() => proveMessage({ ...good, generation: Number.NaN })).toThrow(TypeError);
    expect(() => proveMessage({ ...good, generation: Number.MAX_SAFE_INTEGER + 1 })).toThrow(TypeError);
    expect(() => proveMessage({ ...good, generation: '1' as unknown as number })).toThrow(TypeError);
  });
});

describe('sign', () => {
  it('produces a 64-byte fixed-width r‖s signature that verifies with the public key', async () => {
    const privateKey = await importFixedPrivate();
    const signature = await sign(privateKey, FIXED_PAIR_MESSAGE);
    expect(signature).toMatch(/^[0-9a-f]{128}$/);
    expect(signature).toHaveLength(128);
    expect(hexToBytes(signature)).toHaveLength(64);
    expect(await verify(FIXED_PUBLIC_HEX, FIXED_PAIR_MESSAGE, signature)).toBe(true);
  });

  it('signs the prove message too', async () => {
    const privateKey = await importFixedPrivate();
    const signature = await sign(privateKey, FIXED_PROVE_MESSAGE);
    expect(signature).toMatch(/^[0-9a-f]{128}$/);
    expect(await verify(FIXED_PUBLIC_HEX, FIXED_PROVE_MESSAGE, signature)).toBe(true);
  });

  it('fails verification when one character of the message changes', async () => {
    const privateKey = await importFixedPrivate();
    const signature = await sign(privateKey, FIXED_PAIR_MESSAGE);
    for (const tampered of [
      FIXED_PAIR_MESSAGE.replace('android', 'androiE'),
      FIXED_PAIR_MESSAGE.replace('小鲸鱼的手机', '小鲸鱼的电脑'),
      `${FIXED_PAIR_MESSAGE}\n`,
      FIXED_PAIR_MESSAGE.slice(0, -1),
    ]) {
      expect(tampered).not.toBe(FIXED_PAIR_MESSAGE);
      expect(await verify(FIXED_PUBLIC_HEX, tampered, signature)).toBe(false);
    }
  });

  it('fails verification when one hex digit of the signature changes', async () => {
    const privateKey = await importFixedPrivate();
    const signature = await sign(privateKey, FIXED_PROVE_MESSAGE);
    for (const index of [0, 63, 127]) {
      const flipped = signature[index] === '0' ? '1' : '0';
      const tampered = `${signature.slice(0, index)}${flipped}${signature.slice(index + 1)}`;
      expect(tampered).not.toBe(signature);
      expect(await verify(FIXED_PUBLIC_HEX, FIXED_PROVE_MESSAGE, tampered)).toBe(false);
    }
  });

  it('works end to end with a freshly generated non-extractable key', async () => {
    const pair = await generateDeviceKey();
    const publicKeyHex = await exportPublicKeyHex(pair.publicKey);
    const message = pairMessage({
      inviteId: FIXED_INVITE_ID,
      publicKey: publicKeyHex,
      platform: 'ios',
      name: 'My iPad',
    });
    const signature = await sign(pair.privateKey, message);
    expect(await verify(publicKeyHex, message, signature)).toBe(true);
  });

  it('signatures are randomized but both verify', async () => {
    const privateKey = await importFixedPrivate();
    const first = await sign(privateKey, FIXED_PROVE_MESSAGE);
    const second = await sign(privateKey, FIXED_PROVE_MESSAGE);
    expect(await verify(FIXED_PUBLIC_HEX, FIXED_PROVE_MESSAGE, first)).toBe(true);
    expect(await verify(FIXED_PUBLIC_HEX, FIXED_PROVE_MESSAGE, second)).toBe(true);
  });
});

describe('cross-language fixture protocol/fixtures/device-pairing-v1.json', () => {
  it('matches the TS implementation: public key, fingerprint, both exact messages', async () => {
    expect(fixture.version).toBe(1);
    expect(fixture.publicKey).toBe(FIXED_PUBLIC_HEX);
    expect(fixture.fingerprint).toBe(FIXED_FINGERPRINT);
    expect(await fingerprint(fixture.publicKey)).toBe(fixture.fingerprint);
    expect(
      pairMessage({
        inviteId: fixture.pair.inviteId,
        publicKey: fixture.publicKey,
        platform: fixture.pair.platform,
        name: fixture.pair.name,
      }),
    ).toBe(fixture.pair.message);
    expect(fixture.pair.message).toBe(FIXED_PAIR_MESSAGE);
    expect(
      proveMessage({
        deviceId: fixture.prove.deviceId,
        generation: fixture.prove.generation,
        nonce: fixture.prove.nonce,
      }),
    ).toBe(fixture.prove.message);
    expect(fixture.prove.message).toBe(FIXED_PROVE_MESSAGE);
  });

  it('carries valid WebCrypto signatures for both messages', async () => {
    expect(fixture.pair.signature).toMatch(/^[0-9a-f]{128}$/);
    expect(fixture.prove.signature).toMatch(/^[0-9a-f]{128}$/);
    expect(await verify(fixture.publicKey, fixture.pair.message, fixture.pair.signature)).toBe(true);
    expect(await verify(fixture.publicKey, fixture.prove.message, fixture.prove.signature)).toBe(true);
    const oneChar = fixture.pair.message.replace('android', 'androiE');
    expect(await verify(fixture.publicKey, oneChar, fixture.pair.signature)).toBe(false);
  });

  it('does not contain the private key', () => {
    const raw = readFileSync(
      new URL('../../../protocol/fixtures/device-pairing-v1.json', import.meta.url),
      'utf8',
    );
    expect(raw).not.toContain(FIXED_PRIVATE_JWK.d as string);
    expect(raw).not.toContain('"d"');
  });
});

describe('parseInvitePayload', () => {
  it('parses a valid QR payload, keeping leading zeros in the code as a string', () => {
    const text = validInvite();
    expect(parseInvitePayload(text)).toEqual({
      v: 1,
      inviteId: '550e8400-e29b-41d4-a716-446655440000',
      code: '00012345',
      expiresAt: 1893456000000,
    });
    expect(parseInvitePayload(validInvite({ code: '00000000' }))?.code).toBe('00000000');
    expect(parseInvitePayload(validInvite({ expiresAt: 1 }))?.expiresAt).toBe(1);
    expect(parseInvitePayload(validInvite({ inviteId: FIXED_INVITE_ID }))?.inviteId).toBe(FIXED_INVITE_ID);
  });

  it('returns a fresh object holding only the four fields', () => {
    const parsed = parseInvitePayload(validInvite());
    expect(Object.keys(parsed as InvitePayload).sort()).toEqual(['code', 'expiresAt', 'inviteId', 'v']);
  });

  it('returns null for non-string and non-JSON input', () => {
    for (const bad of [null, undefined, 42, {}, [], '', 'not json', '{', 'null', '[]', '1', '"text"', 'true']) {
      expect(parseInvitePayload(bad as unknown as string)).toBeNull();
    }
  });

  it('returns null when any field is missing', () => {
    for (const field of ['v', 'inviteId', 'code', 'expiresAt']) {
      const payload: Record<string, unknown> = {
        v: 1,
        inviteId: '550e8400-e29b-41d4-a716-446655440000',
        code: '12345678',
        expiresAt: 1893456000000,
      };
      delete payload[field];
      expect(parseInvitePayload(JSON.stringify(payload))).toBeNull();
    }
  });

  it('returns null when extra fields are present', () => {
    for (const extra of [{ url: 'https://x' }, { name: 'Phone' }, { extra: null }]) {
      expect(parseInvitePayload(validInvite(extra))).toBeNull();
    }
    const rawExtraProto = '{"v":1,"inviteId":"550e8400-e29b-41d4-a716-446655440000","code":"12345678","expiresAt":1,"__proto__":{"a":1}}';
    expect(parseInvitePayload(rawExtraProto)).toBeNull();
  });

  it('returns null for a wrong version', () => {
    for (const v of [0, 2, '1', 1.5, true, null, [1]]) {
      expect(parseInvitePayload(validInvite({ v }))).toBeNull();
    }
  });

  it('returns null for an inviteId that is not a lowercase UUID v4', () => {
    for (const inviteId of [
      '550E8400-E29B-41D4-A716-446655440000',
      '550e8400-e29b-11d4-a716-446655440000',
      '550e8400-e29b-31d4-a716-446655440000',
      '550e8400-e29b-41d4-7716-446655440000',
      '550e8400-e29b-41d4-c716-446655440000',
      '550e8400e29b41d4a716446655440000',
      '550e8400-e29b-41d4-a716-44665544000',
      '550e8400-e29b-41d4-a716-4466554400000',
      '550e8400-e29b-41d4-a716-44665544000g',
      '',
      123,
      null,
    ]) {
      expect(parseInvitePayload(validInvite({ inviteId }))).toBeNull();
    }
  });

  it('returns null for a code that is not exactly 8 decimal digits', () => {
    for (const code of [
      '1234567',
      '123456789',
      '1234567a',
      '1234 678',
      ' 12345678',
      '12345678 ',
      '１２３４５６７８',
      '-1234567',
      12345678,
      0,
      '1234.678',
    ]) {
      expect(parseInvitePayload(validInvite({ code }))).toBeNull();
    }
  });

  it('returns null for an expiresAt that is not a positive safe integer', () => {
    for (const expiresAt of [0, -1, 1.5, '1893456000000', 1e100, Number.MAX_SAFE_INTEGER + 1, true, null, [1]]) {
      expect(parseInvitePayload(validInvite({ expiresAt }))).toBeNull();
    }
  });

  it('never logs anything, valid or invalid, so the code cannot leak into logs', () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((name) =>
      vi.spyOn(console, name).mockImplementation(() => {}),
    );
    try {
      parseInvitePayload(validInvite({ code: '31415926' }));
      parseInvitePayload(validInvite({ code: '31415927', extra: 1 }));
      parseInvitePayload('{"code":"31415928"}');
      expect(parseInvitePayload(validInvite())).not.toBeNull();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });
});

describe('validateDeviceName', () => {
  it('accepts ordinary names and the exact 96-byte limit', () => {
    for (const name of [
      'a',
      '小鲸鱼',
      'My Phone',
      'two  spaces',
      'a'.repeat(DEVICE_NAME_MAX_BYTES),
      '小'.repeat(32), // 32 x 3 bytes = 96 bytes
      `a${'\u00a0'}b`, // non-breaking space inside is not trimmed and not a control
    ]) {
      expect(validateDeviceName(name), JSON.stringify(name)).toBe(true);
    }
  });

  it('rejects empty and over-long names (UTF-8 bytes, not characters)', () => {
    for (const name of [
      '',
      'a'.repeat(97),
      '小'.repeat(33), // 99 bytes
      `${'小'.repeat(32)}a`, // 97 bytes
      `${'a'.repeat(95)}é`, // 95 + 2 = 97 bytes
    ]) {
      expect(validateDeviceName(name), JSON.stringify(name)).toBe(false);
    }
  });

  it('rejects leading and trailing whitespace', () => {
    for (const name of [
      ' Phone',
      'Phone ',
      ' ',
      '\tPhone',
      'Phone\n',
      '\u3000Phone',
      'Phone\u3000',
      '\u00a0Phone',
      'Phone\u2003',
    ]) {
      expect(validateDeviceName(name), JSON.stringify(name)).toBe(false);
    }
  });

  it('rejects control characters anywhere', () => {
    for (const char of ['\u0000', '\u0001', '\t', '\n', '\r', '\u001f', '\u007f', '\u0080', '\u0085', '\u009f']) {
      expect(validateDeviceName(`Ph${char}one`), JSON.stringify(char)).toBe(false);
    }
  });

  it('rejects bidi overrides and the other bidi controls the service blocks', () => {
    const bidi = [
      0x061c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069,
    ];
    for (const codePoint of bidi) {
      const name = `Ph${String.fromCodePoint(codePoint)}one`;
      expect(validateDeviceName(name), codePoint.toString(16)).toBe(false);
    }
  });

  it('rejects non-strings and lone surrogates', () => {
    for (const bad of [null, undefined, 42, {}, ['a']]) {
      expect(validateDeviceName(bad as unknown as string)).toBe(false);
    }
    expect(validateDeviceName('a\uD800b')).toBe(false);
    expect(validateDeviceName('\uDC00')).toBe(false);
    expect(validateDeviceName('\uD800')).toBe(false);
  });
});
