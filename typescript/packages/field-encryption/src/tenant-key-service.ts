import { randomBytes } from 'crypto';
import { FieldEncryptionError } from './errors';
import { KmsProvider } from './kms-provider';
import { TenantKeyKind, TenantKeyStore } from './tenant-key-store';
import { assertKey, assertKeyVersion } from './validation';

const KEY_LENGTH = 32;
const FIRST_VERSION = 1;
const DEFAULT_CACHE_TTL_MS = 300_000;

/** An unwrapped tenant key and its version. */
export interface TenantKey {
  key: Buffer;
  keyVersion: number;
}

/** The current key versions created or accepted by rotateTenantKey. */
export interface RotatedTenantKeys {
  dataKeyVersion: number;
  indexKeyVersion: number;
}

export interface TenantKeyServiceOptions {
  kms: KmsProvider;
  store: TenantKeyStore;
  /** How long an unwrapped key stays in the cache. 0 turns off the cache. Default 300000. */
  cacheTtlMs?: number;
  /** The clock in milliseconds. Default Date.now. */
  now?: () => number;
}

interface CachedKey {
  key: Buffer;
  expiresAt: number;
}

interface CachedCurrent {
  keyVersion: number;
  expiresAt: number;
}

type Nested<V> = Map<TenantKeyKind, Map<string, V>>;

function getNested<V>(map: Nested<V>, kind: TenantKeyKind, tenantId: string): V | undefined {
  return map.get(kind)?.get(tenantId);
}

function setNested<V>(map: Nested<V>, kind: TenantKeyKind, tenantId: string, value: V): void {
  let byTenant = map.get(kind);
  if (!byTenant) {
    byTenant = new Map();
    map.set(kind, byTenant);
  }
  byTenant.set(tenantId, value);
}

function deleteNested<V>(map: Nested<V>, kind: TenantKeyKind, tenantId: string): void {
  const byTenant = map.get(kind);
  if (!byTenant) return;
  byTenant.delete(tenantId);
  if (byTenant.size === 0) map.delete(kind);
}

function labelOf(kind: TenantKeyKind): 'data key' | 'index key' {
  return kind === 'data' ? 'data key' : 'index key';
}

function assertTenantId(tenantId: unknown): asserts tenantId is string {
  if (typeof tenantId !== 'string' || tenantId.length === 0) {
    throw new FieldEncryptionError('tenant id must be a non-empty string');
  }
}

/**
 * Gives each tenant its own data key and index key. Keys are stored wrapped by
 * the KmsProvider and kept unwrapped in an in-memory cache with a TTL. Each
 * caller gets its own copy of a key. The service never logs.
 */
export class TenantKeyService {
  private readonly kms: KmsProvider;
  private readonly store: TenantKeyStore;
  private readonly cacheTtlMs: number;
  private readonly now: () => number;

  /** kind, then tenant id, then key version. */
  private readonly keys: Nested<Map<number, CachedKey>> = new Map();
  /** kind, then tenant id: the current key version. */
  private readonly current: Nested<CachedCurrent> = new Map();
  /** kind, then tenant id: highest current key version observed, kept across cache expiry. */
  private readonly currentVersion: Nested<number> = new Map();
  /** kind, then tenant id: incremented when current advances to a higher key version. */
  private readonly currentEpoch: Nested<number> = new Map();
  private readonly pendingKeys: Nested<Map<number, Promise<Buffer>>> = new Map();
  private readonly pendingCurrent: Nested<Promise<TenantKey>> = new Map();

  constructor(options: TenantKeyServiceOptions) {
    const ttl = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    if (typeof ttl !== 'number' || !Number.isSafeInteger(ttl) || ttl < 0) {
      throw new FieldEncryptionError('cache TTL must be a non-negative integer');
    }
    this.kms = options.kms;
    this.store = options.store;
    this.cacheTtlMs = ttl;
    this.now = options.now ?? Date.now;
  }

  getCurrentDataKey(tenantId: string): Promise<TenantKey> {
    return this.getCurrent('data', tenantId);
  }

  getCurrentIndexKey(tenantId: string): Promise<TenantKey> {
    return this.getCurrent('index', tenantId);
  }

  getDataKey(tenantId: string, keyVersion: number): Promise<Buffer> {
    return this.getVersion('data', tenantId, keyVersion);
  }

  getIndexKey(tenantId: string, keyVersion: number): Promise<Buffer> {
    return this.getVersion('index', tenantId, keyVersion);
  }

  /** Reads the latest stored data key version without the cache or KMS. */
  getLatestDataKeyVersion(tenantId: string): Promise<number | undefined> {
    return this.getLatestVersion('data', tenantId);
  }

  /** Reads the latest stored index key version without the cache or KMS. */
  getLatestIndexKeyVersion(tenantId: string): Promise<number | undefined> {
    return this.getLatestVersion('index', tenantId);
  }

  /** Loads or creates the current data key directly from the store, bypassing the current-key cache. */
  getFreshCurrentDataKey(tenantId: string): Promise<TenantKey> {
    return this.getFreshCurrent('data', tenantId);
  }

  /** Loads or creates the current index key directly from the store, bypassing the current-key cache. */
  getFreshCurrentIndexKey(tenantId: string): Promise<TenantKey> {
    return this.getFreshCurrent('index', tenantId);
  }

  private async getLatestVersion(kind: TenantKeyKind, tenantId: string): Promise<number | undefined> {
    assertTenantId(tenantId);
    const latest = await this.store.findLatest(kind, tenantId);
    return latest?.keyVersion;
  }

  private async getFreshCurrent(kind: TenantKeyKind, tenantId: string): Promise<TenantKey> {
    assertTenantId(tenantId);
    const result = await this.loadCurrent(kind, tenantId);
    try {
      return { key: Buffer.from(result.key), keyVersion: result.keyVersion };
    } finally {
      result.key.fill(0);
    }
  }

  async getLookupIndexKeys(tenantId: string): Promise<TenantKey[]> {
    assertTenantId(tenantId);
    const findPrevious = this.store.findPrevious;
    if (typeof findPrevious !== 'function') {
      throw new FieldEncryptionError('tenant key store does not support previous key lookup');
    }
    const current = await this.getCurrentIndexKey(tenantId);
    if (current.keyVersion === FIRST_VERSION) return [current];
    const previous = await findPrevious.call(this.store, 'index', tenantId, current.keyVersion);
    if (!previous) return [current];
    const key = await this.getIndexKey(tenantId, previous.keyVersion);
    return [current, { key, keyVersion: previous.keyVersion }];
  }

  async rotateTenantKey(tenantId: string): Promise<RotatedTenantKeys> {
    assertTenantId(tenantId);
    const insertPair = this.store.insertPair;
    if (typeof insertPair !== 'function') {
      throw new FieldEncryptionError('tenant key store does not support atomic rotation');
    }

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const [latestData, latestIndex] = await Promise.all([
        this.store.findLatest('data', tenantId),
        this.store.findLatest('index', tenantId),
      ]);
      const dataKeyVersion = latestData ? latestData.keyVersion + 1 : FIRST_VERSION;
      const indexKeyVersion = latestIndex ? latestIndex.keyVersion + 1 : FIRST_VERSION;
      assertKeyVersion(dataKeyVersion);
      assertKeyVersion(indexKeyVersion);

      const dataKey = randomBytes(KEY_LENGTH);
      const indexKey = randomBytes(KEY_LENGTH);
      let winnerData: Buffer | undefined;
      let winnerIndex: Buffer | undefined;
      try {
        const wrappedData = await this.kms.wrapKey(dataKey);
        const wrappedIndex = await this.kms.wrapKey(indexKey);
        const outcome = await insertPair.call(this.store, {
          data: { tenantId, keyVersion: dataKeyVersion, wrappedKey: wrappedData },
          index: { tenantId, keyVersion: indexKeyVersion, wrappedKey: wrappedIndex },
        });
        if (outcome === 'inserted') {
          this.commitRotatedKeys(tenantId, dataKeyVersion, dataKey, indexKeyVersion, indexKey);
          return { dataKeyVersion, indexKeyVersion };
        }

        const [existingData, existingIndex] = await Promise.all([
          this.store.findVersion('data', tenantId, dataKeyVersion),
          this.store.findVersion('index', tenantId, indexKeyVersion),
        ]);
        if (!existingData || !existingIndex) continue;

        winnerData = await this.unwrap('data', existingData.wrappedKey);
        winnerIndex = await this.unwrap('index', existingIndex.wrappedKey);
        this.commitRotatedKeys(tenantId, dataKeyVersion, winnerData, indexKeyVersion, winnerIndex);
        return { dataKeyVersion, indexKeyVersion };
      } finally {
        dataKey.fill(0);
        indexKey.fill(0);
        winnerData?.fill(0);
        winnerIndex?.fill(0);
      }
    }

    throw new FieldEncryptionError('key rotation conflict');
  }

  private async getCurrent(kind: TenantKeyKind, tenantId: string): Promise<TenantKey> {
    assertTenantId(tenantId);
    const cached = this.readCurrent(kind, tenantId);
    if (cached) return cached;

    let pending = getNested(this.pendingCurrent, kind, tenantId);
    if (!pending) {
      pending = this.loadCurrent(kind, tenantId);
      setNested(this.pendingCurrent, kind, tenantId, pending);
      const settled = pending;
      const clear = () => {
        if (getNested(this.pendingCurrent, kind, tenantId) === settled) deleteNested(this.pendingCurrent, kind, tenantId);
      };
      settled.then(clear, clear);
    }
    const result = await pending;
    return { key: Buffer.from(result.key), keyVersion: result.keyVersion };
  }

  private async getVersion(kind: TenantKeyKind, tenantId: string, keyVersion: number): Promise<Buffer> {
    assertTenantId(tenantId);
    assertKeyVersion(keyVersion);
    const cached = this.readKey(kind, tenantId, keyVersion);
    if (cached) return cached;

    const pending = this.trackPendingKey(kind, tenantId, keyVersion, () => this.loadVersion(kind, tenantId, keyVersion));
    return Buffer.from(await pending);
  }

  private async loadCurrent(kind: TenantKeyKind, tenantId: string): Promise<TenantKey> {
    const epoch = this.epochOf(kind, tenantId);
    const latest = await this.store.findLatest(kind, tenantId);
    if (latest) {
      const { key, expiresAt } = await this.unwrapVersion(kind, tenantId, latest.keyVersion, latest.wrappedKey);
      this.rememberLoadedCurrent(kind, tenantId, epoch, latest.keyVersion, key, expiresAt);
      return { key, keyVersion: latest.keyVersion };
    }

    const created = randomBytes(KEY_LENGTH);
    const wrappedKey = await this.kms.wrapKey(created);
    const outcome = await this.store.insert(kind, { tenantId, keyVersion: FIRST_VERSION, wrappedKey });
    if (outcome === 'inserted') {
      this.rememberLoadedCurrent(kind, tenantId, epoch, FIRST_VERSION, created);
      return { key: created, keyVersion: FIRST_VERSION };
    }

    // Another process stored key version 1 first. Use its key.
    created.fill(0);
    const winner = await this.store.findVersion(kind, tenantId, FIRST_VERSION);
    if (!winner) throw new FieldEncryptionError('key version not found');
    const { key, expiresAt } = await this.unwrapVersion(kind, tenantId, FIRST_VERSION, winner.wrappedKey);
    this.rememberLoadedCurrent(kind, tenantId, epoch, FIRST_VERSION, key, expiresAt);
    return { key, keyVersion: FIRST_VERSION };
  }

  private trackPendingKey(
    kind: TenantKeyKind,
    tenantId: string,
    keyVersion: number,
    create: () => Promise<Buffer>,
  ): Promise<Buffer> {
    let byVersion = getNested(this.pendingKeys, kind, tenantId);
    let pending = byVersion?.get(keyVersion);
    if (!pending) {
      pending = create();
      if (!byVersion) {
        byVersion = new Map();
        setNested(this.pendingKeys, kind, tenantId, byVersion);
      }
      byVersion.set(keyVersion, pending);
      const settled = pending;
      const clear = () => {
        const versions = getNested(this.pendingKeys, kind, tenantId);
        if (versions?.get(keyVersion) !== settled) return;
        versions.delete(keyVersion);
        if (versions.size === 0) deleteNested(this.pendingKeys, kind, tenantId);
      };
      settled.then(clear, clear);
    }
    return pending;
  }

  private async unwrapVersion(
    kind: TenantKeyKind,
    tenantId: string,
    keyVersion: number,
    wrappedKey: string,
  ): Promise<{ key: Buffer; expiresAt: number | null }> {
    const cached = this.readKeyEntry(kind, tenantId, keyVersion);
    if (cached) return cached;

    const pending = this.trackPendingKey(kind, tenantId, keyVersion, async () => {
      const key = await this.unwrap(kind, wrappedKey);
      this.remember(kind, tenantId, keyVersion, key, false);
      return key;
    });
    const key = Buffer.from(await pending);
    // Keep the stored TTL from the cache write. Do not set a new expiry.
    const expiresAt = this.readKeyEntry(kind, tenantId, keyVersion)?.expiresAt ?? null;
    return { key, expiresAt };
  }

  private epochOf(kind: TenantKeyKind, tenantId: string): number {
    return getNested(this.currentEpoch, kind, tenantId) ?? 0;
  }

  private commitRotatedKeys(
    tenantId: string,
    dataKeyVersion: number,
    dataKey: Buffer,
    indexKeyVersion: number,
    indexKey: Buffer,
  ): void {
    this.commitRotatedKind('data', tenantId, dataKeyVersion, dataKey);
    this.commitRotatedKind('index', tenantId, indexKeyVersion, indexKey);
  }

  private commitRotatedKind(kind: TenantKeyKind, tenantId: string, keyVersion: number, key: Buffer): void {
    const highest = getNested(this.currentVersion, kind, tenantId) ?? 0;
    if (keyVersion <= highest) {
      this.remember(kind, tenantId, keyVersion, key, false);
      return;
    }
    this.promoteCurrent(kind, tenantId, keyVersion, key);
  }

  private rememberLoadedCurrent(
    kind: TenantKeyKind,
    tenantId: string,
    epoch: number,
    keyVersion: number,
    key: Buffer,
    existingExpiresAt?: number | null,
  ): void {
    const highest = getNested(this.currentVersion, kind, tenantId) ?? 0;
    if (keyVersion > highest) {
      this.promoteCurrent(kind, tenantId, keyVersion, key, existingExpiresAt);
      return;
    }
    this.remember(
      kind,
      tenantId,
      keyVersion,
      key,
      keyVersion === highest && epoch === this.epochOf(kind, tenantId),
      existingExpiresAt,
    );
  }

  private promoteCurrent(
    kind: TenantKeyKind,
    tenantId: string,
    keyVersion: number,
    key: Buffer,
    existingExpiresAt?: number | null,
  ): void {
    setNested(this.currentEpoch, kind, tenantId, this.epochOf(kind, tenantId) + 1);
    deleteNested(this.pendingCurrent, kind, tenantId);
    this.remember(kind, tenantId, keyVersion, key, true, existingExpiresAt);
  }

  private async loadVersion(kind: TenantKeyKind, tenantId: string, keyVersion: number): Promise<Buffer> {
    const row = await this.store.findVersion(kind, tenantId, keyVersion);
    if (!row) throw new FieldEncryptionError('key version not found');
    const key = await this.unwrap(kind, row.wrappedKey);
    this.remember(kind, tenantId, keyVersion, key, false);
    return key;
  }

  private async unwrap(kind: TenantKeyKind, wrappedKey: string): Promise<Buffer> {
    const key = await this.kms.unwrapKey(wrappedKey);
    assertKey(key, labelOf(kind));
    return key;
  }

  /** Stores a private copy of the key when the cache is on and records the highest current version seen. */
  private remember(
    kind: TenantKeyKind,
    tenantId: string,
    keyVersion: number,
    key: Buffer,
    isCurrent: boolean,
    existingExpiresAt?: number | null,
  ): void {
    if (isCurrent) {
      const highest = getNested(this.currentVersion, kind, tenantId) ?? 0;
      if (keyVersion > highest) setNested(this.currentVersion, kind, tenantId, keyVersion);
    }
    if (this.cacheTtlMs === 0) return;
    if (existingExpiresAt === null) return;
    if (typeof existingExpiresAt === 'number') {
      if (isCurrent && this.now() < existingExpiresAt) {
        setNested(this.current, kind, tenantId, { keyVersion, expiresAt: existingExpiresAt });
      }
      return;
    }
    const expiresAt = this.now() + this.cacheTtlMs;
    let byVersion = getNested(this.keys, kind, tenantId);
    if (!byVersion) {
      byVersion = new Map();
      setNested(this.keys, kind, tenantId, byVersion);
    }
    byVersion.set(keyVersion, { key: Buffer.from(key), expiresAt });
    if (isCurrent) setNested(this.current, kind, tenantId, { keyVersion, expiresAt });
  }

  private readCurrent(kind: TenantKeyKind, tenantId: string): TenantKey | undefined {
    const entry = getNested(this.current, kind, tenantId);
    if (!entry) return undefined;
    if (this.now() >= entry.expiresAt) {
      deleteNested(this.current, kind, tenantId);
      return undefined;
    }
    const key = this.readKey(kind, tenantId, entry.keyVersion);
    return key ? { key, keyVersion: entry.keyVersion } : undefined;
  }

  /** Returns a copy of a cached key and its expiry, or undefined. Deletes an expired entry. */
  private readKeyEntry(
    kind: TenantKeyKind,
    tenantId: string,
    keyVersion: number,
  ): { key: Buffer; expiresAt: number } | undefined {
    const byVersion = getNested(this.keys, kind, tenantId);
    const entry = byVersion?.get(keyVersion);
    if (!byVersion || !entry) return undefined;
    if (this.now() >= entry.expiresAt) {
      entry.key.fill(0);
      byVersion.delete(keyVersion);
      if (byVersion.size === 0) deleteNested(this.keys, kind, tenantId);
      return undefined;
    }
    return { key: Buffer.from(entry.key), expiresAt: entry.expiresAt };
  }

  /** Returns a copy of a cached key, or undefined. Deletes an expired entry. */
  private readKey(kind: TenantKeyKind, tenantId: string, keyVersion: number): Buffer | undefined {
    return this.readKeyEntry(kind, tenantId, keyVersion)?.key;
  }
}
