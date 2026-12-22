import { randomBytes } from 'crypto';
import { decryptValue, encryptValue } from './envelope';
import { FieldEncryptionError } from './errors';
import { KmsProvider } from './kms-provider';
import { LocalDevKmsProvider } from './local-dev-kms-provider';
import { InMemoryTenantKeyStore, TenantKeyKind, TenantKeyRecord, TenantKeyStore } from './tenant-key-store';
import { TenantKeyService, TenantKeyServiceOptions } from './tenant-key-service';

function devEnv(): NodeJS.ProcessEnv {
  return { NODE_ENV: 'test', FIELD_ENCRYPTION_LOCAL_KEY: randomBytes(32).toString('base64') };
}

/** Wraps LocalDevKmsProvider and records each call. */
class KmsSpy implements KmsProvider {
  readonly inner = new LocalDevKmsProvider({ env: devEnv() });
  wrapCalls = 0;
  unwrapCalls: string[] = [];
  private nextUnwrapError: Error | undefined;
  unwrapOverride: ((wrappedKey: string, key: Buffer) => Buffer) | undefined;

  rejectNextUnwrap(err: Error): void {
    this.nextUnwrapError = err;
  }

  async wrapKey(dataKey: Buffer): Promise<string> {
    this.wrapCalls += 1;
    return this.inner.wrapKey(dataKey);
  }

  async unwrapKey(wrappedKey: string): Promise<Buffer> {
    this.unwrapCalls.push(wrappedKey);
    if (this.nextUnwrapError) {
      const err = this.nextUnwrapError;
      this.nextUnwrapError = undefined;
      throw err;
    }
    const key = await this.inner.unwrapKey(wrappedKey);
    return this.unwrapOverride ? this.unwrapOverride(wrappedKey, key) : key;
  }
}

class Clock {
  t = 1_000_000;
  now = (): number => this.t;
}

function setup(options: Partial<TenantKeyServiceOptions> = {}) {
  const kms = new KmsSpy();
  const store = new InMemoryTenantKeyStore();
  const clock = new Clock();
  const service = new TenantKeyService({ kms, store, now: clock.now, ...options });
  return { kms, store, clock, service };
}

async function seed(kms: KmsProvider, store: TenantKeyStore, kind: TenantKeyKind, tenantId: string, keyVersion: number): Promise<Buffer> {
  const key = randomBytes(32);
  const result = await store.insert(kind, { tenantId, keyVersion, wrappedKey: await kms.wrapKey(key) });
  expect(result).toBe('inserted');
  return key;
}

async function caught(p: Promise<unknown>): Promise<Error> {
  try {
    await p;
  } catch (err) {
    return err as Error;
  }
  throw new Error('expected a rejection');
}

async function expectReject(p: Promise<unknown>, text: string): Promise<Error> {
  const err = await caught(p);
  expect(err).toBeInstanceOf(FieldEncryptionError);
  expect(err.message).toContain(text);
  return err;
}

function encodings(key: Buffer): string[] {
  return [key.toString('base64'), key.toString('base64url'), key.toString('hex')];
}

describe('TenantKeyService', () => {
  it('[102.1] creates and stores a wrapped data key on the first use of a tenant', async () => {
    const { kms, store, service } = setup();
    const result = await service.getCurrentDataKey('tenantA');
    expect(result.keyVersion).toBe(1);
    expect(Buffer.isBuffer(result.key)).toBe(true);
    expect(result.key.length).toBe(32);

    const rows = store.list('data', 'tenantA');
    expect(rows).toHaveLength(1);
    expect(rows[0].keyVersion).toBe(1);
    expect(rows[0].wrappedKey).not.toContain(result.key.toString('base64'));
    expect(rows[0].wrappedKey).not.toContain(result.key.toString('base64url'));
    const unwrapped = await kms.inner.unwrapKey(rows[0].wrappedKey);
    expect(unwrapped.equals(result.key)).toBe(true);
    expect(kms.unwrapCalls).toHaveLength(0);
  });

  it('[102.2] creates the index key apart from the data key', async () => {
    const { store, service } = setup();
    const data = await service.getCurrentDataKey('tenantA');
    const index = await service.getCurrentIndexKey('tenantA');
    expect(store.list('data', 'tenantA').map((r) => r.keyVersion)).toEqual([1]);
    expect(store.list('index', 'tenantA').map((r) => r.keyVersion)).toEqual([1]);
    expect(index.keyVersion).toBe(1);
    expect(index.key.equals(data.key)).toBe(false);
  });

  it('[102.3] serves a second request for the same tenant from the cache without calling the KMS', async () => {
    const { kms, clock, service } = setup({ cacheTtlMs: 60000 });
    const first = await service.getCurrentDataKey('tenantA');
    clock.t += 59999;
    const second = await service.getCurrentDataKey('tenantA');
    expect(second.keyVersion).toBe(first.keyVersion);
    expect(second.key.equals(first.key)).toBe(true);
    expect(kms.wrapCalls).toBe(1);
    expect(kms.unwrapCalls).toHaveLength(0);
  });

  it('[102.3] returns a new copy of the key to each caller', async () => {
    const { service } = setup({ cacheTtlMs: 60000 });
    const first = await service.getCurrentDataKey('tenantA');
    const expected = Buffer.from(first.key);
    first.key.fill(0);
    const second = await service.getCurrentDataKey('tenantA');
    expect(second.key.equals(expected)).toBe(true);
    expect(second.key).not.toBe(first.key);
  });

  it('[102.4] calls the KMS again after the cache TTL has passed', async () => {
    const { kms, clock, service } = setup({ cacheTtlMs: 60000 });
    const first = await service.getCurrentDataKey('tenantA');
    clock.t += 60000;
    const second = await service.getCurrentDataKey('tenantA');
    expect(kms.unwrapCalls).toHaveLength(1);
    expect(second.keyVersion).toBe(first.keyVersion);
    expect(second.key.equals(first.key)).toBe(true);
  });

  it('[102.5] fetches an older key version so that old ciphertext still decrypts', async () => {
    const { kms, store, service } = setup();
    const v1 = await seed(kms, store, 'data', 'tenantA', 1);
    await seed(kms, store, 'data', 'tenantA', 2);
    const envelope = encryptValue('123-45-6789', v1, 1);

    const current = await service.getCurrentDataKey('tenantA');
    expect(current.keyVersion).toBe(2);
    const old = await service.getDataKey('tenantA', 1);
    expect(decryptValue(envelope, old)).toBe('123-45-6789');
  });

  it('[102.6] returns different keys for two different tenants', async () => {
    const { service } = setup();
    const a = await service.getCurrentDataKey('tenantA');
    const b = await service.getCurrentDataKey('tenantB');
    expect(a.key.equals(b.key)).toBe(false);
    const envelope = encryptValue('123-45-6789', a.key, a.keyVersion);
    expect(() => decryptValue(envelope, b.key)).toThrow(FieldEncryptionError);
    expect(() => decryptValue(envelope, b.key)).toThrow('authentication failed');
  });

  it('[102.7] fails when the requested key version does not exist for the tenant', async () => {
    const { kms, store, service } = setup();
    await seed(kms, store, 'data', 'tenantA', 1);
    await expectReject(service.getDataKey('tenantA', 2), 'key version not found');
    expect(kms.unwrapCalls).toHaveLength(0);
    await expectReject(service.getDataKey('tenantA', 0), 'key version must be a positive integer');
  });

  it('[102.8] fails without caching when the KMS cannot unwrap the key', async () => {
    const { kms, store, service } = setup();
    await seed(kms, store, 'data', 'tenantA', 1);
    kms.rejectNextUnwrap(new FieldEncryptionError('authentication failed'));
    await expectReject(service.getCurrentDataKey('tenantA'), 'authentication failed');
    const result = await service.getCurrentDataKey('tenantA');
    expect(kms.unwrapCalls).toHaveLength(2);
    expect(result.keyVersion).toBe(1);
  });

  it('[102.9] creates one key when 2 first-use requests for a tenant run at the same time', async () => {
    const { kms, store, service } = setup();
    const [a, b] = await Promise.all([service.getCurrentDataKey('tenantA'), service.getCurrentDataKey('tenantA')]);
    expect(a.keyVersion).toBe(b.keyVersion);
    expect(a.key.equals(b.key)).toBe(true);
    expect(a.key).not.toBe(b.key);
    expect(store.list('data', 'tenantA')).toHaveLength(1);
    expect(kms.wrapCalls).toBe(1);

    // A new service has an empty cache. tenantB already has a stored row.
    await seed(kms, store, 'data', 'tenantB', 1);
    const tenantBWrapped = store.list('data', 'tenantB')[0].wrappedKey;
    const fresh = new TenantKeyService({ kms, store });
    await Promise.all([fresh.getCurrentDataKey('tenantB'), fresh.getCurrentDataKey('tenantB')]);
    expect(kms.unwrapCalls.filter((w) => w === tenantBWrapped)).toHaveLength(1);

    // Another process inserts key version 1 between findLatest and insert.
    const otherKey = randomBytes(32);
    const otherWrapped = await kms.wrapKey(otherKey);
    const racing: TenantKeyStore = {
      findLatest: (kind, tenantId) => store.findLatest(kind, tenantId),
      findVersion: (kind, tenantId, keyVersion) => store.findVersion(kind, tenantId, keyVersion),
      insert: async (kind, row) => {
        await store.insert(kind, { tenantId: row.tenantId, keyVersion: 1, wrappedKey: otherWrapped });
        return store.insert(kind, row);
      },
    };
    const racer = new TenantKeyService({ kms, store: racing });
    const c = await racer.getCurrentDataKey('tenantC');
    expect(c.keyVersion).toBe(1);
    expect(c.key.equals(otherKey)).toBe(true);

    // The store reports a conflict, but the winning row is not visible.
    const invisible: TenantKeyStore = {
      findLatest: async () => undefined,
      findVersion: async () => undefined,
      insert: async () => 'conflict',
    };
    const lost = new TenantKeyService({ kms, store: invisible });
    await expectReject(lost.getCurrentDataKey('tenantD'), 'key version not found');
  });

  it('[102.10] never writes an unwrapped key to the store or to a log', async () => {
    const methods = ['log', 'info', 'warn', 'error', 'debug'] as const;
    const spies = methods.map((m) => jest.spyOn(console, m).mockImplementation(() => undefined));
    try {
      const { kms, store, service } = setup();
      const data = await service.getCurrentDataKey('tenantA');
      const index = await service.getCurrentIndexKey('tenantA');
      const stored = JSON.stringify([...store.list('data'), ...store.list('index')]);
      for (const text of [...encodings(data.key), ...encodings(index.key)]) {
        expect(stored).not.toContain(text);
      }

      // The errors of [102.7] and [102.8].
      const notFound = await expectReject(service.getDataKey('tenantA', 2), 'key version not found');
      await seed(kms, store, 'data', 'tenantE', 1);
      kms.rejectNextUnwrap(new FieldEncryptionError('authentication failed'));
      const failed = await expectReject(service.getCurrentDataKey('tenantE'), 'authentication failed');
      for (const err of [notFound, failed]) {
        expect(err.message).not.toContain(data.key.toString('base64'));
        expect(err.message).not.toContain(index.key.toString('base64'));
        expect(err.message).not.toContain('tenantA');
        expect(err.message).not.toContain('tenantE');
      }

      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it('[102.13] rejects a bad tenant id, a bad cache TTL and an unwrapped key of the wrong length', async () => {
    const { kms, store, service } = setup();
    await expectReject(service.getCurrentDataKey(''), 'tenant id must be a non-empty string');
    await expectReject(service.getCurrentDataKey(42 as unknown as string), 'tenant id must be a non-empty string');
    await expectReject(service.getDataKey(undefined as unknown as string, 1), 'tenant id must be a non-empty string');

    for (const cacheTtlMs of [-1, 1.5, NaN]) {
      expect(() => new TenantKeyService({ kms, store, cacheTtlMs })).toThrow(FieldEncryptionError);
      expect(() => new TenantKeyService({ kms, store, cacheTtlMs })).toThrow('cache TTL must be a non-negative integer');
    }

    await seed(kms, store, 'index', 'tenantA', 1);
    kms.unwrapOverride = (_wrapped, key) => key.subarray(0, 16);
    await expectReject(service.getIndexKey('tenantA', 1), 'index key must be 32 bytes');
    expect(kms.unwrapCalls).toHaveLength(1);
    await expectReject(service.getIndexKey('tenantA', 1), 'index key must be 32 bytes');
    expect(kms.unwrapCalls).toHaveLength(2);
  });

  it('[102.14] calls the KMS on each read when cacheTtlMs is 0', async () => {
    const { kms, store, service } = setup({ cacheTtlMs: 0 });
    await seed(kms, store, 'data', 'tenantA', 1);
    await seed(kms, store, 'index', 'tenantA', 1);
    await service.getCurrentDataKey('tenantA');
    await service.getCurrentDataKey('tenantA');
    expect(kms.unwrapCalls).toHaveLength(2);
    const index = await service.getIndexKey('tenantA', 1);
    expect(Buffer.isBuffer(index)).toBe(true);
    expect(index.length).toBe(32);
  });
});

describe('InMemoryTenantKeyStore', () => {
  it('[102.9] reports a conflict for a second row with the same tenant and key version', async () => {
    const store = new InMemoryTenantKeyStore();
    expect(await store.insert('data', { tenantId: 't', keyVersion: 1, wrappedKey: 'a' })).toBe('inserted');
    expect(await store.insert('data', { tenantId: 't', keyVersion: 1, wrappedKey: 'b' })).toBe('conflict');
    expect(await store.insert('index', { tenantId: 't', keyVersion: 1, wrappedKey: 'c' })).toBe('inserted');
    const latest = (await store.findLatest('data', 't')) as TenantKeyRecord;
    expect(latest.wrappedKey).toBe('a');
  });
});
