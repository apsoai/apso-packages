import { randomBytes } from 'crypto';
import { decryptValue, encryptValue } from './envelope';
import { FieldEncryptionError } from './errors';
import { KmsProvider } from './kms-provider';
import { LocalDevKmsProvider } from './local-dev-kms-provider';
import {
  InMemoryTenantKeyStore,
  TenantKeyKind,
  TenantKeyPairInsert,
  TenantKeyRecord,
  TenantKeyStore,
} from './tenant-key-store';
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
  private wrapRejections = new Map<number, Error>();
  unwrapOverride: ((wrappedKey: string, key: Buffer) => Buffer) | undefined;

  rejectNextUnwrap(err: Error): void {
    this.nextUnwrapError = err;
  }

  rejectWrapCall(callNumber: number, err: Error): void {
    this.wrapRejections.set(callNumber, err);
  }

  async wrapKey(dataKey: Buffer): Promise<string> {
    this.wrapCalls += 1;
    const err = this.wrapRejections.get(this.wrapCalls);
    if (err) {
      this.wrapRejections.delete(this.wrapCalls);
      throw err;
    }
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

  it('[167.3] keeps another tenant on its current key version after rotation', async () => {
    const { service, store } = setup({ cacheTtlMs: 60000 });
    await service.getCurrentDataKey('tenant-a');
    await service.getCurrentIndexKey('tenant-a');
    const tenantBDataBefore = await service.getCurrentDataKey('tenant-b');
    const tenantBIndexBefore = await service.getCurrentIndexKey('tenant-b');

    const rotated = await service.rotateTenantKey('tenant-a');
    expect(rotated).toEqual({ dataKeyVersion: 2, indexKeyVersion: 2 });

    expect((await service.getCurrentDataKey('tenant-a')).keyVersion).toBe(2);
    expect((await service.getCurrentIndexKey('tenant-a')).keyVersion).toBe(2);

    const tenantBDataAfter = await service.getCurrentDataKey('tenant-b');
    const tenantBIndexAfter = await service.getCurrentIndexKey('tenant-b');
    expect(tenantBDataAfter.keyVersion).toBe(1);
    expect(tenantBIndexAfter.keyVersion).toBe(1);
    expect(tenantBDataAfter.key.equals(tenantBDataBefore.key)).toBe(true);
    expect(tenantBIndexAfter.key.equals(tenantBIndexBefore.key)).toBe(true);
    expect(store.list('data', 'tenant-b').map((r) => r.keyVersion)).toEqual([1]);
    expect(store.list('index', 'tenant-b').map((r) => r.keyVersion)).toEqual([1]);
  });

  it('[167.5] rejects rotation when the KMS cannot wrap the new key', async () => {
    const { kms, store, service } = setup({ cacheTtlMs: 60000 });
    await service.getCurrentDataKey('tenant-a');
    await service.getCurrentIndexKey('tenant-a');

    // Fail wrapKey call 1 of the first rotation (data key).
    kms.rejectWrapCall(kms.wrapCalls + 1, new FieldEncryptionError('wrap failed'));
    await expectReject(service.rotateTenantKey('tenant-a'), 'wrap failed');
    expect(store.list('data', 'tenant-a').map((r) => r.keyVersion)).toEqual([1]);
    expect(store.list('index', 'tenant-a').map((r) => r.keyVersion)).toEqual([1]);
    expect((await service.getCurrentDataKey('tenant-a')).keyVersion).toBe(1);
    expect((await service.getCurrentIndexKey('tenant-a')).keyVersion).toBe(1);

    // Fail wrapKey call 2 of the second rotation (index key).
    kms.rejectWrapCall(kms.wrapCalls + 2, new FieldEncryptionError('wrap failed'));
    await expectReject(service.rotateTenantKey('tenant-a'), 'wrap failed');
    expect(store.list('data', 'tenant-a').map((r) => r.keyVersion)).toEqual([1]);
    expect(store.list('index', 'tenant-a').map((r) => r.keyVersion)).toEqual([1]);
    expect((await service.getCurrentDataKey('tenant-a')).keyVersion).toBe(1);
    expect((await service.getCurrentIndexKey('tenant-a')).keyVersion).toBe(1);

    // Retry without failure.
    const rotated = await service.rotateTenantKey('tenant-a');
    expect(rotated).toEqual({ dataKeyVersion: 2, indexKeyVersion: 2 });
  });

  it('[167.6] rejects an old key version requested through a different tenant', async () => {
    const { kms, store, service } = setup({ cacheTtlMs: 60000 });
    const tenantADataV1 = await seed(kms, store, 'data', 'tenant-a', 1);
    await seed(kms, store, 'index', 'tenant-a', 1);
    await seed(kms, store, 'data', 'tenant-a', 2);
    await seed(kms, store, 'index', 'tenant-a', 2);
    await seed(kms, store, 'data', 'tenant-b', 2);
    await seed(kms, store, 'index', 'tenant-b', 2);
    const tenantBWrapped = new Set([
      ...store.list('data', 'tenant-b').map((r) => r.wrappedKey),
      ...store.list('index', 'tenant-b').map((r) => r.wrappedKey),
    ]);

    expect((await service.getDataKey('tenant-a', 1)).equals(tenantADataV1)).toBe(true);
    await service.getIndexKey('tenant-a', 1);

    await expectReject(service.getDataKey('tenant-b', 1), 'key version not found');
    await expectReject(service.getIndexKey('tenant-b', 1), 'key version not found');
    expect(kms.unwrapCalls.filter((w) => tenantBWrapped.has(w))).toHaveLength(0);

    await seed(kms, store, 'data', 'tenant-c', 1);
    const envelope = encryptValue('secret value', tenantADataV1, 1);
    const tenantCDataV1 = await service.getDataKey('tenant-c', 1);
    const err = await caught(Promise.resolve().then(() => decryptValue(envelope, tenantCDataV1)));
    expect(err).toBeInstanceOf(FieldEncryptionError);
    expect(err.message).toContain('authentication failed');
    expect(err.message).not.toContain('secret value');
  });

  it('[167.7] creates version 1 keys when rotating a tenant with no existing keys', async () => {
    const { store, service } = setup();
    const rotated = await service.rotateTenantKey('new-tenant');
    expect(rotated).toEqual({ dataKeyVersion: 1, indexKeyVersion: 1 });
    expect(store.list('data', 'new-tenant').map((r) => r.keyVersion)).toEqual([1]);
    expect(store.list('index', 'new-tenant').map((r) => r.keyVersion)).toEqual([1]);
    expect((await service.getCurrentDataKey('new-tenant')).keyVersion).toBe(1);
    expect((await service.getCurrentIndexKey('new-tenant')).keyVersion).toBe(1);
  });

  it('[167.9] keeps version 2 consistent when two rotations conflict on the same tenant', async () => {
    const { kms, store, service } = setup({ cacheTtlMs: 60000 });
    await seed(kms, store, 'data', 'tenant-a', 1);
    await seed(kms, store, 'index', 'tenant-a', 1);

    let dataReads = 0;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    const synchronizedStore: TenantKeyStore = {
      findLatest: async (kind, tenantId) => {
        const row = await store.findLatest(kind, tenantId);
        if (tenantId === 'tenant-a' && kind === 'data') {
          dataReads += 1;
          if (dataReads === 2) releaseBarrier();
          await barrier;
        }
        return row;
      },
      findVersion: (kind, tenantId, keyVersion) => store.findVersion(kind, tenantId, keyVersion),
      insert: (kind, row) => store.insert(kind, row),
      findPrevious: (kind, tenantId, beforeVersion) => store.findPrevious(kind, tenantId, beforeVersion),
      insertPair: (pair: TenantKeyPairInsert) => store.insertPair(pair),
    };
    const racingService = new TenantKeyService({ kms, store: synchronizedStore, cacheTtlMs: 60000 });

    const [first, second] = await Promise.all([
      racingService.rotateTenantKey('tenant-a'),
      racingService.rotateTenantKey('tenant-a'),
    ]);
    expect(first).toEqual({ dataKeyVersion: 2, indexKeyVersion: 2 });
    expect(second).toEqual({ dataKeyVersion: 2, indexKeyVersion: 2 });
    expect(store.list('data', 'tenant-a').map((r) => r.keyVersion).sort((a, b) => a - b)).toEqual([1, 2]);
    expect(store.list('index', 'tenant-a').map((r) => r.keyVersion).sort((a, b) => a - b)).toEqual([1, 2]);

    const storedDataV2 = await store.findVersion('data', 'tenant-a', 2);
    const storedIndexV2 = await store.findVersion('index', 'tenant-a', 2);
    const expectedDataV2 = await kms.inner.unwrapKey(storedDataV2!.wrappedKey);
    const expectedIndexV2 = await kms.inner.unwrapKey(storedIndexV2!.wrappedKey);
    expect((await racingService.getCurrentDataKey('tenant-a')).key.equals(expectedDataV2)).toBe(true);
    expect((await racingService.getCurrentIndexKey('tenant-a')).key.equals(expectedIndexV2)).toBe(true);

    // Incomplete conflict on version 1 caused by concurrent first-use index key insert.
    let injected = false;
    const incompleteConflictStore: TenantKeyStore = {
      findLatest: (kind, tenantId) => store.findLatest(kind, tenantId),
      findVersion: (kind, tenantId, keyVersion) => store.findVersion(kind, tenantId, keyVersion),
      insert: (kind, row) => store.insert(kind, row),
      findPrevious: (kind, tenantId, beforeVersion) => store.findPrevious(kind, tenantId, beforeVersion),
      insertPair: async (pair) => {
        if (!injected && pair.data.tenantId === 'tenant-d') {
          injected = true;
          await seed(kms, store, 'index', 'tenant-d', 1);
        }
        return store.insertPair(pair);
      },
    };
    const retryService = new TenantKeyService({ kms, store: incompleteConflictStore, cacheTtlMs: 60000 });
    const retried = await retryService.rotateTenantKey('tenant-d');
    expect(retried).toEqual({ dataKeyVersion: 1, indexKeyVersion: 2 });

    // Persistent incomplete conflict throws after the single retry.
    const alwaysConflictStore: TenantKeyStore = {
      findLatest: async () => undefined,
      findVersion: async () => undefined,
      insert: async () => 'conflict',
      findPrevious: async () => undefined,
      insertPair: async () => 'conflict',
    };
    const stuckService = new TenantKeyService({ kms, store: alwaysConflictStore });
    await expectReject(stuckService.rotateTenantKey('tenant-e'), 'key rotation conflict');

    // Original service can still read cleanly without affecting tenant-a.
    expect((await service.getCurrentDataKey('tenant-a')).keyVersion).toBe(2);
  });

  it('[167.10] rejects rotation and lookup for an invalid tenant id', async () => {
    const { service } = setup();
    await expectReject(service.rotateTenantKey(''), 'tenant id must be a non-empty string');
    await expectReject(service.rotateTenantKey(42 as unknown as string), 'tenant id must be a non-empty string');
    await expectReject(service.getLookupIndexKeys(''), 'tenant id must be a non-empty string');
    await expectReject(service.getLookupIndexKeys(null as unknown as string), 'tenant id must be a non-empty string');
  });

  it('[167.11] keeps the rotated current key version when a paused earlier load finishes after TTL expiry', async () => {
    const { kms, store, clock } = setup({ cacheTtlMs: 60000 });
    await seed(kms, store, 'data', 'tenant-a', 1);
    await seed(kms, store, 'index', 'tenant-a', 1);

    let pauseNextDataRead = true;
    let signalPaused!: () => void;
    const paused = new Promise<void>((resolve) => {
      signalPaused = resolve;
    });
    let releaseRead!: () => void;
    const released = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });

    const controlledStore: TenantKeyStore = {
      findLatest: async (kind, tenantId) => {
        const row = await store.findLatest(kind, tenantId);
        if (pauseNextDataRead && kind === 'data' && tenantId === 'tenant-a') {
          pauseNextDataRead = false;
          signalPaused();
          await released;
        }
        return row;
      },
      findVersion: (kind, tenantId, keyVersion) => store.findVersion(kind, tenantId, keyVersion),
      insert: (kind, row) => store.insert(kind, row),
      findPrevious: (kind, tenantId, beforeVersion) => store.findPrevious(kind, tenantId, beforeVersion),
      insertPair: (pair) => store.insertPair(pair),
    };
    const service = new TenantKeyService({ kms, store: controlledStore, cacheTtlMs: 60000, now: clock.now });

    const staleLoad = service.getCurrentDataKey('tenant-a');
    await paused;

    const rotated = await service.rotateTenantKey('tenant-a');
    expect(rotated).toEqual({ dataKeyVersion: 2, indexKeyVersion: 2 });

    clock.t += 60000;
    releaseRead();
    expect((await staleLoad).keyVersion).toBe(1);

    expect((await service.getCurrentDataKey('tenant-a')).keyVersion).toBe(2);
  });

  it('[167.12] finds the nearest lower index key version when versions have a gap', async () => {
    const { kms, store, service } = setup({ cacheTtlMs: 60000 });
    const v1 = await seed(kms, store, 'index', 'tenant-a', 1);
    const v3 = await seed(kms, store, 'index', 'tenant-a', 3);

    const tenantAKeys = await service.getLookupIndexKeys('tenant-a');
    expect(tenantAKeys.map((k) => k.keyVersion)).toEqual([3, 1]);
    expect(tenantAKeys[0].key.equals(v3)).toBe(true);
    expect(tenantAKeys[1].key.equals(v1)).toBe(true);

    const v2 = await seed(kms, store, 'index', 'tenant-b', 2);
    const tenantBKeys = await service.getLookupIndexKeys('tenant-b');
    expect(tenantBKeys.map((k) => k.keyVersion)).toEqual([2]);
    expect(tenantBKeys[0].key.equals(v2)).toBe(true);
  });

  it('[167.13] rejects rotation and lookup when a custom store lacks required optional methods', async () => {
    const { kms, store } = setup();
    const minimalStore: TenantKeyStore = {
      findLatest: (kind, tenantId) => store.findLatest(kind, tenantId),
      findVersion: (kind, tenantId, keyVersion) => store.findVersion(kind, tenantId, keyVersion),
      insert: (kind, row) => store.insert(kind, row),
    };
    const service = new TenantKeyService({ kms, store: minimalStore });

    await expectReject(service.rotateTenantKey('tenant-a'), 'tenant key store does not support atomic rotation');
    expect(kms.wrapCalls).toBe(0);
    await expectReject(service.getLookupIndexKeys('tenant-a'), 'tenant key store does not support previous key lookup');
  });

  it('keeps cached current versions on a second instance until TTL expires', async () => {
    const { kms, store, clock, service: instance1 } = setup({ cacheTtlMs: 60000 });
    const instance2 = new TenantKeyService({ kms, store, cacheTtlMs: 60000, now: clock.now });

    await instance1.getCurrentDataKey('tenant-a');
    await instance1.getCurrentIndexKey('tenant-a');
    expect((await instance2.getLookupIndexKeys('tenant-a')).map((k) => k.keyVersion)).toEqual([1]);

    await instance1.rotateTenantKey('tenant-a');
    expect((await instance2.getLookupIndexKeys('tenant-a')).map((k) => k.keyVersion)).toEqual([1]);

    clock.t += 60000;
    expect((await instance2.getLookupIndexKeys('tenant-a')).map((k) => k.keyVersion)).toEqual([2, 1]);
  });

  it('keeps version 3 current when a delayed conflict on version 2 finishes after TTL expiry', async () => {
    const { kms, store, clock } = setup({ cacheTtlMs: 60000 });
    await seed(kms, store, 'data', 'tenant-a', 1);
    await seed(kms, store, 'index', 'tenant-a', 1);

    let dataReads = 0;
    let releaseReadBarrier!: () => void;
    const readBarrier = new Promise<void>((resolve) => {
      releaseReadBarrier = resolve;
    });
    let conflictInjected = false;
    let signalPaused!: () => void;
    const unwrapPaused = new Promise<void>((resolve) => {
      signalPaused = resolve;
    });
    let releaseUnwrap!: () => void;
    const unwrapReleased = new Promise<void>((resolve) => {
      releaseUnwrap = resolve;
    });
    let pauseNextUnwrap = false;

    const controlledStore: TenantKeyStore = {
      findLatest: async (kind, tenantId) => {
        const row = await store.findLatest(kind, tenantId);
        if (kind === 'data' && tenantId === 'tenant-a' && dataReads < 2) {
          dataReads += 1;
          if (dataReads === 2) releaseReadBarrier();
          await readBarrier;
        }
        return row;
      },
      findVersion: (kind, tenantId, keyVersion) => store.findVersion(kind, tenantId, keyVersion),
      insert: (kind, row) => store.insert(kind, row),
      findPrevious: (kind, tenantId, beforeVersion) => store.findPrevious(kind, tenantId, beforeVersion),
      insertPair: async (pair) => {
        const outcome = await store.insertPair(pair);
        if (outcome === 'conflict' && !conflictInjected) {
          conflictInjected = true;
          pauseNextUnwrap = true;
        }
        return outcome;
      },
    };
    const controlledKms: KmsProvider = {
      wrapKey: (dataKey) => kms.wrapKey(dataKey),
      unwrapKey: async (wrappedKey) => {
        if (pauseNextUnwrap) {
          pauseNextUnwrap = false;
          signalPaused();
          await unwrapReleased;
        }
        return kms.unwrapKey(wrappedKey);
      },
    };
    const service = new TenantKeyService({ kms: controlledKms, store: controlledStore, cacheTtlMs: 60000, now: clock.now });

    const r1 = service.rotateTenantKey('tenant-a');
    const r2 = service.rotateTenantKey('tenant-a');
    await unwrapPaused;
    // Wait until the winning rotation finishes; whichever started second may have lost insertPair.
    const firstDone = await Promise.race([r1, r2]);
    expect(firstDone).toEqual({ dataKeyVersion: 2, indexKeyVersion: 2 });

    expect(await service.rotateTenantKey('tenant-a')).toEqual({ dataKeyVersion: 3, indexKeyVersion: 3 });

    clock.t += 60000;
    releaseUnwrap();
    expect(await Promise.all([r1, r2])).toEqual([
      { dataKeyVersion: 2, indexKeyVersion: 2 },
      { dataKeyVersion: 2, indexKeyVersion: 2 },
    ]);

    expect((await service.getCurrentDataKey('tenant-a')).keyVersion).toBe(3);
    expect((await service.getCurrentIndexKey('tenant-a')).keyVersion).toBe(3);
    expect((await service.getLookupIndexKeys('tenant-a')).map((k) => k.keyVersion)).toEqual([3, 2]);
  });

  it('does not downgrade or block an in-flight v3 reload when a delayed v2 conflict finishes after eviction', async () => {
    const { kms, store, clock } = setup({ cacheTtlMs: 60000 });
    await seed(kms, store, 'data', 'tenant-a', 1);
    await seed(kms, store, 'index', 'tenant-a', 1);

    let initialDataReads = 0;
    let releaseReadBarrier!: () => void;
    const readBarrier = new Promise<void>((resolve) => {
      releaseReadBarrier = resolve;
    });
    let conflictInjected = false;
    let pauseNextUnwrap = false;
    let signalUnwrapPaused!: () => void;
    const unwrapPaused = new Promise<void>((resolve) => {
      signalUnwrapPaused = resolve;
    });
    let releaseUnwrap!: () => void;
    const unwrapReleased = new Promise<void>((resolve) => {
      releaseUnwrap = resolve;
    });
    let pauseReload = false;
    let pausedReloads = 0;
    let signalReloadPaused!: () => void;
    const reloadPaused = new Promise<void>((resolve) => {
      signalReloadPaused = resolve;
    });
    let releaseReload!: () => void;
    const reloadReleased = new Promise<void>((resolve) => {
      releaseReload = resolve;
    });
    let findLatestCalls = 0;

    const controlledStore: TenantKeyStore = {
      findLatest: async (kind, tenantId) => {
        findLatestCalls += 1;
        const row = await store.findLatest(kind, tenantId);
        if (kind === 'data' && tenantId === 'tenant-a' && initialDataReads < 2) {
          initialDataReads += 1;
          if (initialDataReads === 2) releaseReadBarrier();
          await readBarrier;
        } else if (pauseReload && tenantId === 'tenant-a') {
          pausedReloads += 1;
          if (pausedReloads === 2) {
            pauseReload = false;
            signalReloadPaused();
          }
          await reloadReleased;
        }
        return row;
      },
      findVersion: (kind, tenantId, keyVersion) => store.findVersion(kind, tenantId, keyVersion),
      insert: (kind, row) => store.insert(kind, row),
      findPrevious: (kind, tenantId, beforeVersion) => store.findPrevious(kind, tenantId, beforeVersion),
      insertPair: async (pair) => {
        const outcome = await store.insertPair(pair);
        if (outcome === 'conflict' && !conflictInjected) {
          conflictInjected = true;
          pauseNextUnwrap = true;
        }
        return outcome;
      },
    };
    const controlledKms: KmsProvider = {
      wrapKey: (dataKey) => kms.wrapKey(dataKey),
      unwrapKey: async (wrappedKey) => {
        if (pauseNextUnwrap) {
          pauseNextUnwrap = false;
          signalUnwrapPaused();
          await unwrapReleased;
        }
        return kms.unwrapKey(wrappedKey);
      },
    };
    const service = new TenantKeyService({ kms: controlledKms, store: controlledStore, cacheTtlMs: 60000, now: clock.now });

    const r1 = service.rotateTenantKey('tenant-a');
    const r2 = service.rotateTenantKey('tenant-a');
    await unwrapPaused;
    expect(await Promise.race([r1, r2])).toEqual({ dataKeyVersion: 2, indexKeyVersion: 2 });
    expect(await service.rotateTenantKey('tenant-a')).toEqual({ dataKeyVersion: 3, indexKeyVersion: 3 });

    clock.t += 60000;
    pauseReload = true;
    // Evicts expired v3 entries and starts in-flight loadCurrent calls for v3.
    const reloadData = service.getCurrentDataKey('tenant-a');
    const reloadIndex = service.getCurrentIndexKey('tenant-a');
    await reloadPaused;

    releaseUnwrap();
    expect(await Promise.all([r1, r2])).toEqual([
      { dataKeyVersion: 2, indexKeyVersion: 2 },
      { dataKeyVersion: 2, indexKeyVersion: 2 },
    ]);

    releaseReload();
    expect((await reloadData).keyVersion).toBe(3);
    expect((await reloadIndex).keyVersion).toBe(3);

    const findLatestAfterReload = findLatestCalls;
    const unwrapAfterReload = kms.unwrapCalls.length;
    expect((await service.getCurrentDataKey('tenant-a')).keyVersion).toBe(3);
    expect((await service.getCurrentIndexKey('tenant-a')).keyVersion).toBe(3);
    expect(findLatestCalls).toBe(findLatestAfterReload);
    expect(kms.unwrapCalls).toHaveLength(unwrapAfterReload);
    expect((await service.getLookupIndexKeys('tenant-a')).map((k) => k.keyVersion)).toEqual([3, 2]);
  });

  it.each([
    ['a cold cache', false],
    ['only version 1 previously observed', true],
  ])('keeps version 3 current when an in-flight v3 load finishes after a delayed v2 conflict on %s', async (_label, warmV1) => {
    const { kms, store, clock } = setup({ cacheTtlMs: 60000 });
    await seed(kms, store, 'data', 'tenant-a', 1);
    await seed(kms, store, 'index', 'tenant-a', 1);
    const other = new TenantKeyService({ kms, store, cacheTtlMs: 60000, now: clock.now });

    let injectConflict = true;
    let dataV2Wrapped: string | undefined;
    let dataV3Wrapped: string | undefined;
    let indexV3Wrapped: string | undefined;
    let findLatestCalls = 0;

    let signalConflictPaused!: () => void;
    const conflictPaused = new Promise<void>((resolve) => {
      signalConflictPaused = resolve;
    });
    let releaseConflict!: () => void;
    const conflictReleased = new Promise<void>((resolve) => {
      releaseConflict = resolve;
    });

    let pausedV3Unwraps = 0;
    let signalV3Paused!: () => void;
    const v3Paused = new Promise<void>((resolve) => {
      signalV3Paused = resolve;
    });
    let releaseV3!: () => void;
    const v3Released = new Promise<void>((resolve) => {
      releaseV3 = resolve;
    });

    const controlledStore: TenantKeyStore = {
      findLatest: async (kind, tenantId) => {
        findLatestCalls += 1;
        return store.findLatest(kind, tenantId);
      },
      findVersion: (kind, tenantId, keyVersion) => store.findVersion(kind, tenantId, keyVersion),
      insert: (kind, row) => store.insert(kind, row),
      findPrevious: (kind, tenantId, beforeVersion) => store.findPrevious(kind, tenantId, beforeVersion),
      insertPair: async (pair) => {
        if (injectConflict) {
          injectConflict = false;
          expect(await other.rotateTenantKey('tenant-a')).toEqual({ dataKeyVersion: 2, indexKeyVersion: 2 });
          dataV2Wrapped = (await store.findVersion('data', 'tenant-a', 2))!.wrappedKey;
        }
        return store.insertPair(pair);
      },
    };
    const controlledKms: KmsProvider = {
      wrapKey: (dataKey) => kms.wrapKey(dataKey),
      unwrapKey: async (wrappedKey) => {
        if (wrappedKey === dataV2Wrapped) {
          dataV2Wrapped = undefined;
          signalConflictPaused();
          await conflictReleased;
        } else if (wrappedKey === dataV3Wrapped || wrappedKey === indexV3Wrapped) {
          pausedV3Unwraps += 1;
          if (pausedV3Unwraps === 2) signalV3Paused();
          await v3Released;
        }
        return kms.unwrapKey(wrappedKey);
      },
    };
    const service = new TenantKeyService({ kms: controlledKms, store: controlledStore, cacheTtlMs: 60000, now: clock.now });

    if (warmV1) {
      expect((await service.getCurrentDataKey('tenant-a')).keyVersion).toBe(1);
      expect((await service.getCurrentIndexKey('tenant-a')).keyVersion).toBe(1);
    }

    const r1 = service.rotateTenantKey('tenant-a');
    await conflictPaused;

    expect(await other.rotateTenantKey('tenant-a')).toEqual({ dataKeyVersion: 3, indexKeyVersion: 3 });
    dataV3Wrapped = (await store.findVersion('data', 'tenant-a', 3))!.wrappedKey;
    indexV3Wrapped = (await store.findVersion('index', 'tenant-a', 3))!.wrappedKey;
    if (warmV1) clock.t += 60000;

    const loadData = service.getCurrentDataKey('tenant-a');
    const loadIndex = service.getCurrentIndexKey('tenant-a');
    await v3Paused;

    releaseConflict();
    expect(await r1).toEqual({ dataKeyVersion: 2, indexKeyVersion: 2 });

    releaseV3();
    expect((await loadData).keyVersion).toBe(3);
    expect((await loadIndex).keyVersion).toBe(3);

    const findLatestAfterLoad = findLatestCalls;
    const unwrapAfterLoad = kms.unwrapCalls.length;
    expect((await service.getCurrentDataKey('tenant-a')).keyVersion).toBe(3);
    expect((await service.getCurrentIndexKey('tenant-a')).keyVersion).toBe(3);
    expect(findLatestCalls).toBe(findLatestAfterLoad);
    expect(kms.unwrapCalls).toHaveLength(unwrapAfterLoad);
    expect((await service.getLookupIndexKeys('tenant-a')).map((k) => k.keyVersion)).toEqual([3, 2]);
  });

  it.each([60000, 0])(
    'does not downgrade version 3 when a lagging v2 load finishes after the older v3 load promoted it (cacheTtlMs=%i)',
    async (cacheTtlMs) => {
      const { kms, store, clock } = setup({ cacheTtlMs });
      await seed(kms, store, 'data', 'tenant-a', 1);
      await seed(kms, store, 'index', 'tenant-a', 1);
      const other = new TenantKeyService({ kms, store, cacheTtlMs: 60000, now: clock.now });

      let injectConflict = true;
      let dataV2Wrapped: string | undefined;
      let dataV3Wrapped: string | undefined;
      let pauseLaggingV2 = false;
      let returnLaggingV2 = false;
      let findLatestCalls = 0;

      let signalConflictPaused!: () => void;
      const conflictPaused = new Promise<void>((resolve) => {
        signalConflictPaused = resolve;
      });
      let releaseConflict!: () => void;
      const conflictReleased = new Promise<void>((resolve) => {
        releaseConflict = resolve;
      });

      let signalV3Paused!: () => void;
      const v3Paused = new Promise<void>((resolve) => {
        signalV3Paused = resolve;
      });
      let releaseV3!: () => void;
      const v3Released = new Promise<void>((resolve) => {
        releaseV3 = resolve;
      });

      let signalLaggingPaused!: () => void;
      const laggingPaused = new Promise<void>((resolve) => {
        signalLaggingPaused = resolve;
      });
      let releaseLagging!: () => void;
      const laggingReleased = new Promise<void>((resolve) => {
        releaseLagging = resolve;
      });

      const controlledStore: TenantKeyStore = {
        findLatest: async (kind, tenantId) => {
          findLatestCalls += 1;
          if (returnLaggingV2 && kind === 'data' && tenantId === 'tenant-a') {
            returnLaggingV2 = false;
            return store.findVersion(kind, tenantId, 2);
          }
          return store.findLatest(kind, tenantId);
        },
        findVersion: (kind, tenantId, keyVersion) => store.findVersion(kind, tenantId, keyVersion),
        insert: (kind, row) => store.insert(kind, row),
        findPrevious: (kind, tenantId, beforeVersion) => store.findPrevious(kind, tenantId, beforeVersion),
        insertPair: async (pair) => {
          if (injectConflict) {
            injectConflict = false;
            expect(await other.rotateTenantKey('tenant-a')).toEqual({ dataKeyVersion: 2, indexKeyVersion: 2 });
            dataV2Wrapped = (await store.findVersion('data', 'tenant-a', 2))!.wrappedKey;
          }
          return store.insertPair(pair);
        },
      };
      const controlledKms: KmsProvider = {
        wrapKey: (dataKey) => kms.wrapKey(dataKey),
        unwrapKey: async (wrappedKey) => {
          if (wrappedKey === dataV2Wrapped) {
            dataV2Wrapped = undefined;
            signalConflictPaused();
            await conflictReleased;
          } else if (wrappedKey === dataV3Wrapped) {
            dataV3Wrapped = undefined;
            signalV3Paused();
            await v3Released;
          } else if (pauseLaggingV2) {
            pauseLaggingV2 = false;
            signalLaggingPaused();
            await laggingReleased;
          }
          return kms.unwrapKey(wrappedKey);
        },
      };
      const service = new TenantKeyService({ kms: controlledKms, store: controlledStore, cacheTtlMs, now: clock.now });

      const r1 = service.rotateTenantKey('tenant-a');
      await conflictPaused;

      expect(await other.rotateTenantKey('tenant-a')).toEqual({ dataKeyVersion: 3, indexKeyVersion: 3 });
      dataV3Wrapped = (await store.findVersion('data', 'tenant-a', 3))!.wrappedKey;
      const v3Load = service.getCurrentDataKey('tenant-a');
      await v3Paused;

      // R1 commits v2, bumping currentEpoch to 1 and deleting pendingCurrent.
      releaseConflict();
      expect(await r1).toEqual({ dataKeyVersion: 2, indexKeyVersion: 2 });

      if (cacheTtlMs > 0) clock.t += cacheTtlMs;
      // Start a lagging load at epoch 1 that sees v2 and stalls inside unwrap.
      returnLaggingV2 = true;
      pauseLaggingV2 = true;
      const laggingLoad = service.getCurrentDataKey('tenant-a');
      await laggingPaused;

      // v3Load finishes first, promoting v3 to currentVersion=3 and clearing pendingCurrent.
      releaseV3();
      expect((await v3Load).keyVersion).toBe(3);

      if (cacheTtlMs === 0) {
        // A new caller while laggingLoad is still paused must not coalesce onto laggingLoad.
        expect((await service.getCurrentDataKey('tenant-a')).keyVersion).toBe(3);
      }

      releaseLagging();
      expect((await laggingLoad).keyVersion).toBe(2);

      const findLatestAfter = findLatestCalls;
      const unwrapAfter = kms.unwrapCalls.length;
      expect((await service.getCurrentDataKey('tenant-a')).keyVersion).toBe(3);
      if (cacheTtlMs > 0) {
        expect(findLatestCalls).toBe(findLatestAfter);
        expect(kms.unwrapCalls).toHaveLength(unwrapAfter);
      }
    },
  );

  function createDeferred() {
    let resolve!: () => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function flushMicrotasksAndTurn(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve));
  }

  it('[159.1] reuses a cached key version in loadCurrent', async () => {
    const { kms, store, clock, service } = setup({ cacheTtlMs: 60000 });
    const v1 = await seed(kms, store, 'data', 'tenantA', 1);

    const fromGet = await service.getDataKey('tenantA', 1);
    clock.t += 59999;
    const firstCurrent = await service.getCurrentDataKey('tenantA');
    expect(firstCurrent.keyVersion).toBe(1);
    expect(firstCurrent.key.equals(fromGet)).toBe(true);
    expect(firstCurrent.key).not.toBe(fromGet);
    expect(kms.unwrapCalls).toHaveLength(1);
    firstCurrent.key[0] ^= 0xff;
    expect(fromGet.equals(v1)).toBe(true);

    clock.t += 1;
    const secondCurrent = await service.getCurrentDataKey('tenantA');
    expect(secondCurrent.keyVersion).toBe(1);
    expect(kms.unwrapCalls).toHaveLength(2);

    clock.t += 60000;
    const secondGet = await service.getDataKey('tenantA', 1);
    clock.t += 59999;
    const thirdCurrent = await service.getCurrentDataKey('tenantA');
    expect(thirdCurrent.keyVersion).toBe(1);
    expect(thirdCurrent.key.equals(secondGet)).toBe(true);
    expect(thirdCurrent.key).not.toBe(secondGet);
    expect(kms.unwrapCalls).toHaveLength(3);

    clock.t += 1;
    const fourthCurrent = await service.getCurrentDataKey('tenantA');
    expect(fourthCurrent.keyVersion).toBe(1);
    expect(kms.unwrapCalls).toHaveLength(4);
  });

  it('[159.2] coalesces loadCurrent onto an in-flight explicit version load', async () => {
    const { kms, store, clock } = setup({ cacheTtlMs: 60000 });
    const v1 = await seed(kms, store, 'data', 'tenantA', 1);
    const entered = createDeferred();
    const release = createDeferred();
    let pauseNext = true;

    const controlledKms: KmsProvider = {
      wrapKey: (dataKey) => kms.wrapKey(dataKey),
      unwrapKey: async (wrappedKey) => {
        if (pauseNext) {
          pauseNext = false;
          entered.resolve();
          await release.promise;
        }
        return kms.unwrapKey(wrappedKey);
      },
    };
    const service = new TenantKeyService({ kms: controlledKms, store, cacheTtlMs: 60000, now: clock.now });

    const versionPromise = service.getDataKey('tenantA', 1);
    await entered.promise;
    const currentPromise = service.getCurrentDataKey('tenantA');
    await flushMicrotasksAndTurn();

    release.resolve();
    const [versionKey, current] = await Promise.all([versionPromise, currentPromise]);
    expect(current.keyVersion).toBe(1);
    expect(current.key.equals(versionKey)).toBe(true);
    expect(current.key).not.toBe(versionKey);
    expect(kms.unwrapCalls).toHaveLength(1);
    current.key[0] ^= 0xff;
    expect(versionKey.equals(v1)).toBe(true);

    const again = await service.getCurrentDataKey('tenantA');
    expect(again.keyVersion).toBe(1);
    expect(again.key.equals(v1)).toBe(true);
    expect(kms.unwrapCalls).toHaveLength(1);
  });

  it('[159.3] coalesces an explicit version request onto an in-flight loadCurrent unwrap', async () => {
    const { kms, store, clock } = setup({ cacheTtlMs: 60000 });
    const v1 = await seed(kms, store, 'data', 'tenantA', 1);
    const entered = createDeferred();
    const release = createDeferred();
    let pauseNext = true;

    const controlledKms: KmsProvider = {
      wrapKey: (dataKey) => kms.wrapKey(dataKey),
      unwrapKey: async (wrappedKey) => {
        if (pauseNext) {
          pauseNext = false;
          entered.resolve();
          await release.promise;
        }
        return kms.unwrapKey(wrappedKey);
      },
    };
    const service = new TenantKeyService({ kms: controlledKms, store, cacheTtlMs: 60000, now: clock.now });

    const currentPromise = service.getCurrentDataKey('tenantA');
    await entered.promise;
    const versionPromise = service.getDataKey('tenantA', 1);
    await flushMicrotasksAndTurn();

    release.resolve();
    const [current, versionKey] = await Promise.all([currentPromise, versionPromise]);
    expect(current.keyVersion).toBe(1);
    expect(current.key.equals(versionKey)).toBe(true);
    expect(current.key).not.toBe(versionKey);
    expect(kms.unwrapCalls).toHaveLength(1);
    versionKey[0] ^= 0xff;
    expect(current.key.equals(v1)).toBe(true);

    const again = await service.getDataKey('tenantA', 1);
    expect(again.equals(v1)).toBe(true);
    expect(kms.unwrapCalls).toHaveLength(1);
  });

  it('[159.4] rejects both callers and skips the cache when a shared KMS unwrap fails', async () => {
    const { kms, store, clock } = setup({ cacheTtlMs: 60000 });
    const v1 = await seed(kms, store, 'data', 'tenantA', 1);

    let entered = createDeferred();
    let release = createDeferred();
    let pauseNext = true;
    let rejection: Error | undefined;
    let shortKey = false;

    const controlledKms: KmsProvider = {
      wrapKey: (dataKey) => kms.wrapKey(dataKey),
      unwrapKey: async (wrappedKey) => {
        if (pauseNext) {
          pauseNext = false;
          entered.resolve();
          await release.promise;
          if (rejection) {
            const err = rejection;
            rejection = undefined;
            kms.unwrapCalls.push(wrappedKey);
            throw err;
          }
          if (shortKey) {
            shortKey = false;
            const key = await kms.unwrapKey(wrappedKey);
            return key.subarray(0, 16);
          }
        }
        return kms.unwrapKey(wrappedKey);
      },
    };
    const service = new TenantKeyService({ kms: controlledKms, store, cacheTtlMs: 60000, now: clock.now });

    // 1. loadCurrent starts first, getDataKey joins, unwrapKey rejects.
    const authErr1 = new FieldEncryptionError('authentication failed');
    rejection = authErr1;
    const current1 = service.getCurrentDataKey('tenantA');
    await entered.promise;
    const version1 = service.getDataKey('tenantA', 1);
    await flushMicrotasksAndTurn();
    release.resolve();
    const [errCurrent1, errVersion1] = await Promise.all([caught(current1), caught(version1)]);
    expect(errCurrent1).toBe(authErr1);
    expect(errVersion1).toBe(authErr1);
    expect(errCurrent1).toBeInstanceOf(FieldEncryptionError);
    expect(errCurrent1.message).toContain('authentication failed');
    expect(kms.unwrapCalls).toHaveLength(1);

    // 2. getDataKey starts first, loadCurrent joins, unwrapKey rejects.
    entered = createDeferred();
    release = createDeferred();
    pauseNext = true;
    const authErr2 = new FieldEncryptionError('authentication failed');
    rejection = authErr2;
    const version2 = service.getDataKey('tenantA', 1);
    await entered.promise;
    const current2 = service.getCurrentDataKey('tenantA');
    await flushMicrotasksAndTurn();
    release.resolve();
    const [errVersion2, errCurrent2] = await Promise.all([caught(version2), caught(current2)]);
    expect(errVersion2).toBe(authErr2);
    expect(errCurrent2).toBe(authErr2);
    expect(errVersion2).toBeInstanceOf(FieldEncryptionError);
    expect(errVersion2.message).toContain('authentication failed');
    expect(kms.unwrapCalls).toHaveLength(2);

    // 3. loadCurrent starts first, getDataKey joins, unwrapKey resolves to 16 bytes.
    entered = createDeferred();
    release = createDeferred();
    pauseNext = true;
    shortKey = true;
    const current3 = service.getCurrentDataKey('tenantA');
    await entered.promise;
    const version3 = service.getDataKey('tenantA', 1);
    await flushMicrotasksAndTurn();
    release.resolve();
    const [errCurrent3, errVersion3] = await Promise.all([caught(current3), caught(version3)]);
    expect(errCurrent3).toBeInstanceOf(FieldEncryptionError);
    expect(errCurrent3.message).toContain('data key must be 32 bytes');
    expect(errCurrent3).toBe(errVersion3);
    expect(kms.unwrapCalls).toHaveLength(3);

    // 4. Subsequent call retries KMS and succeeds.
    const recovered = await service.getCurrentDataKey('tenantA');
    expect(kms.unwrapCalls).toHaveLength(4);
    expect(recovered.keyVersion).toBe(1);
    expect(recovered.key.equals(v1)).toBe(true);
  });

  it('[159.5] calls the KMS on sequential loadCurrent when cacheTtlMs is zero', async () => {
    const { kms, store, service } = setup({ cacheTtlMs: 0 });
    const v1 = await seed(kms, store, 'data', 'tenantA', 1);

    const first = await service.getCurrentDataKey('tenantA');
    const second = await service.getCurrentDataKey('tenantA');
    expect(first.keyVersion).toBe(1);
    expect(second.keyVersion).toBe(1);
    expect(first.key.equals(v1)).toBe(true);
    expect(second.key.equals(v1)).toBe(true);
    expect(kms.unwrapCalls).toHaveLength(2);

    const fromGet = await service.getDataKey('tenantA', 1);
    const third = await service.getCurrentDataKey('tenantA');
    expect(fromGet.equals(v1)).toBe(true);
    expect(third.keyVersion).toBe(1);
    expect(third.key.equals(v1)).toBe(true);
    expect(kms.unwrapCalls).toHaveLength(4);
  });

  it('[159.6] reuses a cached or in-flight version 1 key after an insert conflict', async () => {
    const { kms, store, clock } = setup({ cacheTtlMs: 60000 });
    const tenantAKey = randomBytes(32);
    const tenantAWrapped = await kms.wrapKey(tenantAKey);
    const tenantBKey = randomBytes(32);
    const tenantBWrapped = await kms.wrapKey(tenantBKey);
    const winnerWrapped = new Map<string, string>([
      ['tenantA', tenantAWrapped],
      ['tenantB', tenantBWrapped],
    ]);

    const pauseOnFindVersion = new Map<string, { entered: ReturnType<typeof createDeferred>; release: ReturnType<typeof createDeferred> }>();
    const armedConflicts = new Set<string>(['tenantA', 'tenantB']);
    const pendingFindVersionPause = new Set<string>();
    const unwrapEntered = createDeferred();
    const unwrapRelease = createDeferred();
    let pauseUnwrapTenantB = false;

    const racingStore: TenantKeyStore = {
      findLatest: (kind, tenantId) => store.findLatest(kind, tenantId),
      findVersion: async (kind, tenantId, keyVersion) => {
        if (pendingFindVersionPause.has(tenantId)) {
          pendingFindVersionPause.delete(tenantId);
          const gate = pauseOnFindVersion.get(tenantId)!;
          gate.entered.resolve();
          await gate.release.promise;
        }
        return store.findVersion(kind, tenantId, keyVersion);
      },
      insert: async (kind, row) => {
        if (armedConflicts.has(row.tenantId)) {
          armedConflicts.delete(row.tenantId);
          await store.insert(kind, {
            tenantId: row.tenantId,
            keyVersion: 1,
            wrappedKey: winnerWrapped.get(row.tenantId)!,
          });
          pendingFindVersionPause.add(row.tenantId);
        }
        return store.insert(kind, row);
      },
    };
    const controlledKms: KmsProvider = {
      wrapKey: (dataKey) => kms.wrapKey(dataKey),
      unwrapKey: async (wrappedKey) => {
        if (pauseUnwrapTenantB && wrappedKey === tenantBWrapped) {
          pauseUnwrapTenantB = false;
          unwrapEntered.resolve();
          await unwrapRelease.promise;
        }
        return kms.unwrapKey(wrappedKey);
      },
    };
    const service = new TenantKeyService({ kms: controlledKms, store: racingStore, cacheTtlMs: 60000, now: clock.now });

    // tenantA: cached version 1 key reused after conflict.
    const gateA = { entered: createDeferred(), release: createDeferred() };
    pauseOnFindVersion.set('tenantA', gateA);
    const currentAPromise = service.getCurrentDataKey('tenantA');
    await gateA.entered.promise;
    const getA = await service.getDataKey('tenantA', 1);
    gateA.release.resolve();
    const currentA = await currentAPromise;
    expect(currentA.keyVersion).toBe(1);
    expect(currentA.key.equals(getA)).toBe(true);
    expect(currentA.key.equals(tenantAKey)).toBe(true);
    expect(kms.unwrapCalls.filter((w) => w === tenantAWrapped)).toHaveLength(1);

    // tenantB: in-flight version 1 key coalesced after conflict.
    const gateB = { entered: createDeferred(), release: createDeferred() };
    pauseOnFindVersion.set('tenantB', gateB);
    const currentBPromise = service.getCurrentDataKey('tenantB');
    await gateB.entered.promise;
    pauseUnwrapTenantB = true;
    const getBPromise = service.getDataKey('tenantB', 1);
    await unwrapEntered.promise;
    gateB.release.resolve();
    await flushMicrotasksAndTurn();
    unwrapRelease.resolve();
    const [currentB, getB] = await Promise.all([currentBPromise, getBPromise]);
    expect(currentB.keyVersion).toBe(1);
    expect(currentB.key.equals(getB)).toBe(true);
    expect(currentB.key.equals(tenantBKey)).toBe(true);
    expect(kms.unwrapCalls.filter((w) => w === tenantBWrapped)).toHaveLength(1);
  });

  it('[159.7] isolates cached and pending keys across tenants and key kinds', async () => {
    const { kms, store, clock } = setup({ cacheTtlMs: 60000 });
    const aDataV1 = await seed(kms, store, 'data', 'tenantA', 1);
    const aDataV2 = await seed(kms, store, 'data', 'tenantA', 2);
    const aIndexV1 = await seed(kms, store, 'index', 'tenantA', 1);
    const bDataV1 = await seed(kms, store, 'data', 'tenantB', 1);
    const bIndexV1 = await seed(kms, store, 'index', 'tenantB', 1);
    const cDataV1 = await seed(kms, store, 'data', 'tenantC', 1);
    const cDataV2 = await seed(kms, store, 'data', 'tenantC', 2);
    const uniqueKeys = new Set([aDataV1, aDataV2, aIndexV1, bDataV1, bIndexV1, cDataV1, cDataV2].map((k) => k.toString('hex')));
    expect(uniqueKeys.size).toBe(7);

    const aDataV1Wrapped = (await store.findVersion('data', 'tenantA', 1))!.wrappedKey;
    const aV1Entered = createDeferred();
    const aV1Release = createDeferred();
    let pauseAV1 = true;

    const controlledKms: KmsProvider = {
      wrapKey: (dataKey) => kms.wrapKey(dataKey),
      unwrapKey: async (wrappedKey) => {
        if (pauseAV1 && wrappedKey === aDataV1Wrapped) {
          pauseAV1 = false;
          aV1Entered.resolve();
          await aV1Release.promise;
        }
        return kms.unwrapKey(wrappedKey);
      },
    };
    const service = new TenantKeyService({ kms: controlledKms, store, cacheTtlMs: 60000, now: clock.now });

    const aV1Promise = service.getDataKey('tenantA', 1);
    await aV1Entered.promise;

    const aCurrentData = await service.getCurrentDataKey('tenantA');
    expect(aCurrentData.keyVersion).toBe(2);
    expect(aCurrentData.key.equals(aDataV2)).toBe(true);

    const bCurrentData = await service.getCurrentDataKey('tenantB');
    expect(bCurrentData.key.equals(bDataV1)).toBe(true);

    const aCurrentIndex = await service.getCurrentIndexKey('tenantA');
    expect(aCurrentIndex.key.equals(aIndexV1)).toBe(true);

    aV1Release.resolve();
    const aV1 = await aV1Promise;
    expect(aV1.equals(aDataV1)).toBe(true);

    const bCurrentIndex = await service.getCurrentIndexKey('tenantB');
    expect(bCurrentIndex.key.equals(bIndexV1)).toBe(true);

    const cV1 = await service.getDataKey('tenantC', 1);
    expect(cV1.equals(cDataV1)).toBe(true);
    const cCurrentData = await service.getCurrentDataKey('tenantC');
    expect(cCurrentData.keyVersion).toBe(2);
    expect(cCurrentData.key.equals(cDataV2)).toBe(true);

    expect(kms.unwrapCalls).toHaveLength(7);
  });

  it('[159.8] keeps the newer current key version when a stale loadCurrent reuses an older cached key', async () => {
    const { kms, store, clock } = setup({ cacheTtlMs: 60000 });
    await seed(kms, store, 'data', 'tenantA', 1);
    await seed(kms, store, 'index', 'tenantA', 1);
    const dataV1Wrapped = (await store.findVersion('data', 'tenantA', 1))!.wrappedKey;

    let pauseNextDataRead = true;
    const paused = createDeferred();
    const released = createDeferred();

    const controlledStore: TenantKeyStore = {
      findLatest: async (kind, tenantId) => {
        const row = await store.findLatest(kind, tenantId);
        if (pauseNextDataRead && kind === 'data' && tenantId === 'tenantA') {
          pauseNextDataRead = false;
          paused.resolve();
          await released.promise;
        }
        return row;
      },
      findVersion: (kind, tenantId, keyVersion) => store.findVersion(kind, tenantId, keyVersion),
      insert: (kind, row) => store.insert(kind, row),
      findPrevious: (kind, tenantId, beforeVersion) => store.findPrevious(kind, tenantId, beforeVersion),
      insertPair: (pair) => store.insertPair(pair),
    };
    const service = new TenantKeyService({ kms, store: controlledStore, cacheTtlMs: 60000, now: clock.now });

    const staleLoad = service.getCurrentDataKey('tenantA');
    await paused.promise;

    const rotated = await service.rotateTenantKey('tenantA');
    expect(rotated).toEqual({ dataKeyVersion: 2, indexKeyVersion: 2 });

    clock.t += 60000;
    await service.getDataKey('tenantA', 1);

    released.resolve();
    expect((await staleLoad).keyVersion).toBe(1);
    expect(kms.unwrapCalls.filter((w) => w === dataV1Wrapped)).toHaveLength(1);
    expect((await service.getCurrentDataKey('tenantA')).keyVersion).toBe(2);
  });

  it('reads latest key versions and fresh current keys without cache or unnecessary KMS calls', async () => {
    const { kms, store, service } = setup({ cacheTtlMs: 60000 });
    expect(await service.getLatestDataKeyVersion('tenant-empty')).toBeUndefined();
    expect(await service.getLatestIndexKeyVersion('tenant-empty')).toBeUndefined();
    expect(store.list('data', 'tenant-empty')).toHaveLength(0);
    expect(store.list('index', 'tenant-empty')).toHaveLength(0);
    expect(kms.wrapCalls).toBe(0);
    expect(kms.unwrapCalls).toHaveLength(0);

    await service.getCurrentDataKey('tenant-a');
    await service.getCurrentIndexKey('tenant-a');
    const wrapCallsBefore = kms.wrapCalls;

    // A separate instance rotates tenant-a while service still holds cached version 1.
    const other = new TenantKeyService({ kms, store, cacheTtlMs: 60000 });
    await other.rotateTenantKey('tenant-a');
    expect((await service.getCurrentDataKey('tenant-a')).keyVersion).toBe(1);

    const wrapAfterRotate = kms.wrapCalls;
    const unwrapAfterRotate = kms.unwrapCalls.length;
    expect(await service.getLatestDataKeyVersion('tenant-a')).toBe(2);
    expect(await service.getLatestIndexKeyVersion('tenant-a')).toBe(2);
    expect(kms.wrapCalls).toBe(wrapAfterRotate);
    expect(kms.unwrapCalls).toHaveLength(unwrapAfterRotate);
    expect(wrapAfterRotate).toBeGreaterThan(wrapCallsBefore);

    // Fresh current keys bypass readCurrent and load the latest version from the store.
    const freshData = await service.getFreshCurrentDataKey('tenant-a');
    const freshIndex = await service.getFreshCurrentIndexKey('tenant-a');
    expect(freshData.keyVersion).toBe(2);
    expect(freshIndex.keyVersion).toBe(2);
    freshData.key.fill(0);
    freshIndex.key.fill(0);
    // Caller buffer zeroing must not mutate cached keys.
    expect((await service.getCurrentDataKey('tenant-a')).key.some((byte) => byte !== 0)).toBe(true);
    expect((await service.getCurrentIndexKey('tenant-a')).key.some((byte) => byte !== 0)).toBe(true);

    // When store rows disappear while cached, fresh current keys create new version 1 rows.
    const savedRows = new InMemoryTenantKeyStore();
    let cleared = false;
    const deletableStore = {
      findLatest: (kind: 'data' | 'index', tenantId: string) =>
        cleared ? Promise.resolve(undefined) : savedRows.findLatest(kind, tenantId),
      findVersion: (kind: 'data' | 'index', tenantId: string, keyVersion: number) =>
        cleared ? Promise.resolve(undefined) : savedRows.findVersion(kind, tenantId, keyVersion),
      insert: (kind: 'data' | 'index', row: { tenantId: string; keyVersion: number; wrappedKey: string }) => {
        if (cleared) return Promise.resolve('inserted' as const);
        return savedRows.insert(kind, row);
      },
    };
    const cachedService = new TenantKeyService({ kms, store: deletableStore, cacheTtlMs: 60000 });
    const initialData = await cachedService.getCurrentDataKey('tenant-gone');
    const initialIndex = await cachedService.getCurrentIndexKey('tenant-gone');
    expect(initialData.keyVersion).toBe(1);
    expect(initialIndex.keyVersion).toBe(1);
    cleared = true;
    const recreatedData = await cachedService.getFreshCurrentDataKey('tenant-gone');
    const recreatedIndex = await cachedService.getFreshCurrentIndexKey('tenant-gone');
    expect(recreatedData.keyVersion).toBe(1);
    expect(recreatedIndex.keyVersion).toBe(1);
    expect(Buffer.compare(recreatedData.key, initialData.key)).not.toBe(0);
    expect(Buffer.compare(recreatedIndex.key, initialIndex.key)).not.toBe(0);

    await expectReject(service.getLatestDataKeyVersion(''), 'tenant id must be a non-empty string');
    await expectReject(service.getLatestDataKeyVersion(42 as unknown as string), 'tenant id must be a non-empty string');
    await expectReject(service.getLatestIndexKeyVersion(''), 'tenant id must be a non-empty string');
    await expectReject(service.getLatestIndexKeyVersion(null as unknown as string), 'tenant id must be a non-empty string');
    await expectReject(service.getFreshCurrentDataKey(''), 'tenant id must be a non-empty string');
    await expectReject(service.getFreshCurrentIndexKey(''), 'tenant id must be a non-empty string');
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

  it('supports findPrevious and atomic insertPair', async () => {
    const store = new InMemoryTenantKeyStore();
    expect(await store.insertPair({
      data: { tenantId: 't', keyVersion: 1, wrappedKey: 'd1' },
      index: { tenantId: 't', keyVersion: 1, wrappedKey: 'i1' },
    })).toBe('inserted');
    expect(await store.insertPair({
      data: { tenantId: 't', keyVersion: 3, wrappedKey: 'd3' },
      index: { tenantId: 't', keyVersion: 3, wrappedKey: 'i3' },
    })).toBe('inserted');
    expect((await store.findPrevious('index', 't', 3))?.keyVersion).toBe(1);
    expect(await store.findPrevious('index', 't', 1)).toBeUndefined();

    // Conflict on index leaves data untouched.
    expect(await store.insertPair({
      data: { tenantId: 't', keyVersion: 4, wrappedKey: 'd4' },
      index: { tenantId: 't', keyVersion: 3, wrappedKey: 'i3-dup' },
    })).toBe('conflict');
    expect(await store.findVersion('data', 't', 4)).toBeUndefined();
    expect((await store.findVersion('index', 't', 3))?.wrappedKey).toBe('i3');
  });
});
