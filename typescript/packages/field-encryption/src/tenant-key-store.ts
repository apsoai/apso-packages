/** The kind of a tenant key: a data key encrypts values, an index key makes blind indexes. */
export type TenantKeyKind = 'data' | 'index';

/** One stored key of a tenant. The key is always wrapped by the KmsProvider. */
export interface TenantKeyRecord {
  tenantId: string;
  keyVersion: number;
  wrappedKey: string;
  createdAt: Date;
}

/** One wrapped data key and one wrapped index key to insert atomically. */
export interface TenantKeyPairInsert {
  data: { tenantId: string; keyVersion: number; wrappedKey: string };
  index: { tenantId: string; keyVersion: number; wrappedKey: string };
}

/**
 * The storage port of TenantKeyService. The store keeps only wrapped keys.
 * insert returns 'conflict' when a row with the same tenant id and key
 * version exists. After a committed insert, findVersion must find the row.
 * findPrevious and insertPair are optional for backwards compatibility with
 * read/write callers, and are required by getLookupIndexKeys and rotateTenantKey.
 */
export interface TenantKeyStore {
  findLatest(kind: TenantKeyKind, tenantId: string): Promise<TenantKeyRecord | undefined>;
  findVersion(kind: TenantKeyKind, tenantId: string, keyVersion: number): Promise<TenantKeyRecord | undefined>;
  insert(
    kind: TenantKeyKind,
    row: { tenantId: string; keyVersion: number; wrappedKey: string },
  ): Promise<'inserted' | 'conflict'>;
  findPrevious?(
    kind: TenantKeyKind,
    tenantId: string,
    beforeVersion: number,
  ): Promise<TenantKeyRecord | undefined>;
  insertPair?(pair: TenantKeyPairInsert): Promise<'inserted' | 'conflict'>;
}

function copy(row: TenantKeyRecord): TenantKeyRecord {
  return { ...row, createdAt: new Date(row.createdAt.getTime()) };
}

/** A TenantKeyStore in process memory, for tests and local development. */
export class InMemoryTenantKeyStore implements TenantKeyStore {
  private readonly rows: Record<TenantKeyKind, TenantKeyRecord[]> = { data: [], index: [] };

  async findLatest(kind: TenantKeyKind, tenantId: string): Promise<TenantKeyRecord | undefined> {
    let latest: TenantKeyRecord | undefined;
    for (const row of this.rows[kind]) {
      if (row.tenantId === tenantId && (!latest || row.keyVersion > latest.keyVersion)) latest = row;
    }
    return latest ? copy(latest) : undefined;
  }

  async findVersion(kind: TenantKeyKind, tenantId: string, keyVersion: number): Promise<TenantKeyRecord | undefined> {
    const row = this.rows[kind].find((r) => r.tenantId === tenantId && r.keyVersion === keyVersion);
    return row ? copy(row) : undefined;
  }

  async findPrevious(
    kind: TenantKeyKind,
    tenantId: string,
    beforeVersion: number,
  ): Promise<TenantKeyRecord | undefined> {
    let previous: TenantKeyRecord | undefined;
    for (const row of this.rows[kind]) {
      if (row.tenantId === tenantId && row.keyVersion < beforeVersion && (!previous || row.keyVersion > previous.keyVersion)) {
        previous = row;
      }
    }
    return previous ? copy(previous) : undefined;
  }

  async insert(
    kind: TenantKeyKind,
    row: { tenantId: string; keyVersion: number; wrappedKey: string },
  ): Promise<'inserted' | 'conflict'> {
    if (this.rows[kind].some((r) => r.tenantId === row.tenantId && r.keyVersion === row.keyVersion)) {
      return 'conflict';
    }
    this.rows[kind].push({
      tenantId: row.tenantId,
      keyVersion: row.keyVersion,
      wrappedKey: row.wrappedKey,
      createdAt: new Date(),
    });
    return 'inserted';
  }

  async insertPair(pair: TenantKeyPairInsert): Promise<'inserted' | 'conflict'> {
    const hasData = this.rows.data.some(
      (r) => r.tenantId === pair.data.tenantId && r.keyVersion === pair.data.keyVersion,
    );
    const hasIndex = this.rows.index.some(
      (r) => r.tenantId === pair.index.tenantId && r.keyVersion === pair.index.keyVersion,
    );
    if (hasData || hasIndex) return 'conflict';
    const createdAt = new Date();
    this.rows.data.push({
      tenantId: pair.data.tenantId,
      keyVersion: pair.data.keyVersion,
      wrappedKey: pair.data.wrappedKey,
      createdAt,
    });
    this.rows.index.push({
      tenantId: pair.index.tenantId,
      keyVersion: pair.index.keyVersion,
      wrappedKey: pair.index.wrappedKey,
      createdAt: new Date(createdAt.getTime()),
    });
    return 'inserted';
  }

  /** Returns copies of the stored rows of a kind, for one tenant or for all tenants. */
  list(kind: TenantKeyKind, tenantId?: string): TenantKeyRecord[] {
    return this.rows[kind].filter((r) => tenantId === undefined || r.tenantId === tenantId).map(copy);
  }
}
