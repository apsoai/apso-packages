import { randomBytes } from 'crypto';
import { LocalDevKmsProvider } from './local-dev-kms-provider';
import { FieldEncryptionError } from './errors';

function devEnv(masterKey: string | null = randomBytes(32).toString('base64')): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { NODE_ENV: 'development' };
  if (masterKey !== null) env.FIELD_ENCRYPTION_LOCAL_KEY = masterKey;
  return env;
}

function expectThrow(fn: () => unknown, text: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(FieldEncryptionError);
  expect((caught as Error).message).toContain(text);
}

async function expectReject(p: Promise<unknown>, text: string): Promise<void> {
  let caught: unknown;
  try {
    await p;
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(FieldEncryptionError);
  expect((caught as Error).message).toContain(text);
}

describe('LocalDevKmsProvider', () => {
  it('[100.12] wraps and unwraps a data key with the local dev provider', async () => {
    const provider = new LocalDevKmsProvider({ env: devEnv() });
    const dataKey = randomBytes(32);
    const wrapped = await provider.wrapKey(dataKey);
    expect(typeof wrapped).toBe('string');
    expect(wrapped).not.toContain(dataKey.toString('base64'));
    expect(wrapped).not.toContain(dataKey.toString('base64url'));
    const unwrapped = await provider.unwrapKey(wrapped);
    expect(Buffer.isBuffer(unwrapped)).toBe(true);
    expect(unwrapped.equals(dataKey)).toBe(true);
  });

  it('[100.13] refuses to start the local dev provider in production', () => {
    const env: NodeJS.ProcessEnv = {
      NODE_ENV: 'production',
      FIELD_ENCRYPTION_LOCAL_KEY: randomBytes(32).toString('base64'),
    };
    expectThrow(() => new LocalDevKmsProvider({ env }), 'LocalDevKmsProvider must not run in production');
  });

  it('[100.14] refuses to start the local dev provider without a valid master key', () => {
    expectThrow(() => new LocalDevKmsProvider({ env: devEnv(null) }), 'FIELD_ENCRYPTION_LOCAL_KEY');
    expectThrow(
      () => new LocalDevKmsProvider({ env: devEnv(randomBytes(16).toString('base64')) }),
      'FIELD_ENCRYPTION_LOCAL_KEY',
    );
    expectThrow(
      () => new LocalDevKmsProvider({ env: devEnv(randomBytes(32).toString('base64') + '!') }),
      'FIELD_ENCRYPTION_LOCAL_KEY',
    );
  });

  it('[100.20] rejects a changed wrapped key and a wrong master key in the local dev provider', async () => {
    const provider = new LocalDevKmsProvider({ env: devEnv() });
    const dataKey = randomBytes(32);
    const a = await provider.wrapKey(dataKey);
    const b = await provider.wrapKey(dataKey);
    expect(a).not.toBe(b);
    expect(a.startsWith('ldk1:')).toBe(true);
    expect(b.startsWith('ldk1:')).toBe(true);

    const parts = a.split(':');
    const tag = Buffer.from(parts[3], 'base64url');
    tag[0] ^= 0xff;
    parts[3] = tag.toString('base64url');
    await expectReject(provider.unwrapKey(parts.join(':')), 'authentication failed');

    const other = new LocalDevKmsProvider({ env: devEnv() });
    await expectReject(other.unwrapKey(a), 'authentication failed');

    await expectReject(provider.unwrapKey('kms1:AAAA:AAAA:AAAA'), 'unknown wrapped key format');
  });
});
