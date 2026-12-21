import { createDecipheriv, createHmac, randomBytes } from 'crypto';
import { decryptValue, encryptValue, isEncrypted } from './envelope';
import { blindIndex } from './blind-index';
import { FieldEncryptionError } from './errors';

function setPart(envelope: string, index: number, value: string): string {
  const parts = envelope.split(':');
  parts[index] = value;
  return parts.join(':');
}

function expectError(fn: () => unknown, text: string): FieldEncryptionError {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(FieldEncryptionError);
  expect((caught as Error).message).toContain(text);
  return caught as FieldEncryptionError;
}

const badVersions = [0, 1.5, NaN, Infinity, 9007199254740992];

describe('envelope', () => {
  it('[100.1] decrypts a value encrypted with the same data key', () => {
    const key = randomBytes(32);
    const env = encryptValue('123-45-6789', key, 3);
    const parts = env.split(':');
    expect(parts).toHaveLength(5);
    expect(parts[0]).toBe('v1');
    expect(parts[1]).toBe('3');
    expect(env).not.toContain('123-45-6789');
    expect(decryptValue(env, key)).toBe('123-45-6789');
  });

  it('[100.2] uses a new IV for each encryption of the same value', () => {
    const key = randomBytes(32);
    const a = encryptValue('123-45-6789', key, 1);
    const b = encryptValue('123-45-6789', key, 1);
    expect(a).not.toBe(b);
    for (const env of [a, b]) {
      const parts = env.split(':');
      expect(Buffer.from(parts[2], 'base64url')).toHaveLength(12);
      expect(Buffer.from(parts[4], 'base64url')).toHaveLength(16);
    }
  });

  it('[100.5] tells an encrypted envelope from a plaintext string', () => {
    const key = randomBytes(32);
    const e = encryptValue('Jane', key, 1);
    expect(isEncrypted(e)).toBe(true);
    expect(isEncrypted('Jane')).toBe(false);
    expect(isEncrypted('a:b:c:d:e')).toBe(false);
    expect(isEncrypted('v2:1:AAAAAAAAAAAAAAAA:AA:AAAAAAAAAAAAAAAAAAAAAA')).toBe(false);
    expect(isEncrypted('')).toBe(false);
    expect(isEncrypted(null)).toBe(false);
    expect(isEncrypted(setPart(e, 1, '01'))).toBe(false);
    const tag = Buffer.from(e.split(':')[4], 'base64url');
    const padded = tag.toString('base64');
    expect(padded.endsWith('=')).toBe(true);
    expect(isEncrypted(setPart(e, 4, padded))).toBe(false);
  });

  it('[100.6] rejects a ciphertext whose auth tag was changed', () => {
    const key = randomBytes(32);
    const e = encryptValue('Jane', key, 1);
    const tag = Buffer.from(e.split(':')[4], 'base64url');
    tag[0] ^= 0xff;
    const changed = setPart(e, 4, tag.toString('base64url'));
    const err = expectError(() => decryptValue(changed, key), 'authentication failed');
    expect(err.message).not.toContain('Jane');
  });

  it('[100.7] rejects an envelope whose key version was changed', () => {
    const key = randomBytes(32);
    const e = encryptValue('Jane', key, 1);
    expectError(() => decryptValue(setPart(e, 1, '2'), key), 'authentication failed');
  });

  it('[100.8] rejects an envelope with an unknown format prefix', () => {
    const key = randomBytes(32);
    const e = encryptValue('Jane', key, 1);
    expectError(() => decryptValue(setPart(e, 0, 'v2'), key), 'unknown envelope format');
    expectError(() => decryptValue('Jane', key), 'unknown envelope format');
  });

  it('[100.9] fails to decrypt the ciphertext of one tenant with the data key of another tenant', () => {
    const keyA = randomBytes(32);
    let keyB = randomBytes(32);
    while (keyB.equals(keyA)) keyB = randomBytes(32);
    const e = encryptValue('123-45-6789', keyA, 1);
    const err = expectError(() => decryptValue(e, keyB), 'authentication failed');
    expect(err.message).not.toContain('123-45-6789');
  });

  it('[100.10] rejects a data key that is not 32 bytes and a key version that is not a positive integer', () => {
    expectError(() => encryptValue('Jane', randomBytes(16), 1), 'data key must be 32 bytes');
    expectError(() => blindIndex('Jane', randomBytes(16), 1), 'index key must be 32 bytes');
    for (const v of badVersions) {
      expectError(() => encryptValue('Jane', randomBytes(32), v), 'key version must be a positive integer');
    }
    const stringKey = 'a'.repeat(32) as unknown as Buffer;
    expectError(() => encryptValue('Jane', stringKey, 1), 'data key must be 32 bytes');
  });

  it('[100.11] encrypts an empty string and reads it back', () => {
    const key = randomBytes(32);
    const e = encryptValue('', key, 1);
    expect(e.split(':')[3]).toBe('');
    expect(isEncrypted(e)).toBe(true);
    expect(decryptValue(e, key)).toBe('');
  });

  it('[100.16] rejects an envelope with a truncated auth tag', () => {
    const key = randomBytes(32);
    const e = encryptValue('Jane', key, 1);
    const tag = Buffer.from(e.split(':')[4], 'base64url');
    const changed = setPart(e, 4, tag.subarray(0, 12).toString('base64url'));
    expectError(() => decryptValue(changed, key), 'malformed envelope');
  });

  it('[100.17] rejects an envelope with a malformed part and a data key of the wrong length', () => {
    const key = randomBytes(32);
    const e = encryptValue('Jane', key, 1);
    for (const v of ['01', '+1', 'x']) {
      expectError(() => decryptValue(setPart(e, 1, v), key), 'malformed envelope');
    }
    const iv = e.split(':')[2];
    for (const ch of ['+', '/', '=']) {
      const changed = setPart(e, 2, ch + iv.slice(1));
      expectError(() => decryptValue(changed, key), 'malformed envelope');
    }
    expectError(() => decryptValue(e, randomBytes(16)), 'data key must be 32 bytes');
  });

  it('[100.18] matches an independent AES-256-GCM decrypt with the version header as AAD', () => {
    const key = randomBytes(32);
    const e = encryptValue('Zoë 東京', key, 7);
    const [, , iv, ct, tag] = e.split(':');
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'), { authTagLength: 16 });
    decipher.setAAD(Buffer.from('v1:7', 'utf8'));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    const out = Buffer.concat([decipher.update(Buffer.from(ct, 'base64url')), decipher.final()]).toString('utf8');
    expect(out).toBe('Zoë 東京');
  });
});

describe('blindIndex', () => {
  it('[100.3] produces the same blind index for the same value and index key', () => {
    const key = randomBytes(32);
    const a = blindIndex('123-45-6789', key, 2);
    const b = blindIndex('123-45-6789', key, 2);
    expect(a).toBe(b);
    expect(a).toMatch(/^b1:2:[0-9a-f]{64}$/);
    const expected = createHmac('sha256', key).update('123-45-6789', 'utf8').digest('hex');
    expect(a).toBe('b1:2:' + expected);
  });

  it("[100.4] produces a different blind index for the same value with another tenant's index key", () => {
    const keyA = randomBytes(32);
    let keyB = randomBytes(32);
    while (keyB.equals(keyA)) keyB = randomBytes(32);
    expect(blindIndex('123-45-6789', keyA, 1)).not.toBe(blindIndex('123-45-6789', keyB, 1));
  });

  it('[100.19] makes a blind index from the exact value and rejects a bad index key or key version', () => {
    const key = randomBytes(32);
    const results = ['Jane', 'jane', ' Jane'].map((v) => blindIndex(v, key, 1));
    expect(new Set(results).size).toBe(3);
    for (const v of [0, 1.5, NaN, 9007199254740992]) {
      expectError(() => blindIndex('Jane', key, v), 'key version must be a positive integer');
    }
    const stringKey = 'a'.repeat(32) as unknown as Buffer;
    expectError(() => blindIndex('Jane', stringKey, 1), 'index key must be 32 bytes');
  });
});

const nonStrings: unknown[] = [
  123456789,
  null,
  undefined,
  true,
  {},
  new String('Jane'),
  Buffer.from('Jane'),
  new Uint8Array([74, 97, 110, 101]),
];

describe('string input check', () => {
  it('[123.1] encrypts and blind indexes a string after the type check is added', () => {
    const dataKey = randomBytes(32);
    const indexKey = randomBytes(32);
    const e = encryptValue('123-45-6789', dataKey, 1);
    expect(decryptValue(e, dataKey)).toBe('123-45-6789');
    expect(blindIndex('', indexKey, 1)).toMatch(/^b1:1:[0-9a-f]{64}$/);
  });

  it('[123.2] rejects a plaintext that is not a string in encryptValue', () => {
    const dataKey = randomBytes(32);
    for (const v of nonStrings) {
      const err = expectError(() => encryptValue(v as unknown as string, dataKey, 1), 'plaintext must be a string');
      expect(err.message).toBe('plaintext must be a string');
    }
  });

  it('[123.3] keeps a non-string plaintext and Node error text out of the encryptValue error', () => {
    const dataKey = randomBytes(32);
    const err = expectError(
      () => encryptValue(123456789 as unknown as string, dataKey, 1),
      'plaintext must be a string',
    );
    expect(err.message).not.toContain('123456789');
    expect(err.message).not.toContain('ERR_INVALID_ARG_TYPE');
    expect(err.message).not.toContain('Received');
  });

  it('[123.4] rejects a value that is not a string in blindIndex', () => {
    const indexKey = randomBytes(32);
    for (const v of nonStrings) {
      const err = expectError(() => blindIndex(v as unknown as string, indexKey, 1), 'value must be a string');
      expect(err.message).toBe('value must be a string');
    }
  });

  it('[123.5] keeps a non-string value and Node error text out of the blindIndex error', () => {
    const indexKey = randomBytes(32);
    const err = expectError(() => blindIndex(123456789 as unknown as string, indexKey, 1), 'value must be a string');
    expect(err).not.toBeInstanceOf(TypeError);
    expect(err.message).not.toContain('123456789');
    expect(err.message).not.toContain('ERR_INVALID_ARG_TYPE');
    expect(err.message).not.toContain('Received');
  });
});
