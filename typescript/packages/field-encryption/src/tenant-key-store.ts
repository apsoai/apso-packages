/** The kind of a tenant key: a data key encrypts values, an index key makes blind indexes. */
export type TenantKeyKind = 'data' | 'index';

/** One stored key of a tenant. The key is always wrapped by the KmsProvider. */
export interface TenantKeyRecord {
  tenantId: string;
  keyVersion: number;
  wrappedKey: string;
  createdAt: Date;
}

/**
 * The storage port of TenantKeyService. The store keeps only wrapped keys.
 * insert returns 'conflict' when a row with the same tenant id and key
 * version exists. After a committed insert, findVersion must find the row.
 */
export interface TenantKeyStore {
  findLatest(kind: TenantKeyKind, tenantId: string): Promise<TenantKeyRecord | undefined>;
  findVersion(kind: TenantKeyKind, tenantId: string, keyVersion: number): Promise<TenantKeyRecord | undefined>;
  insert(
    kind: TenantKeyKind,
    row: { tenantId: string; keyVersion: number; wrappedKey: string },
  ): Promise<'inserted' | 'conflict'>;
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

  /** Returns copies of the stored rows of a kind, for one tenant or for all tenants. */
  list(kind: TenantKeyKind, tenantId?: string): TenantKeyRecord[] {
    return this.rows[kind].filter((r) => tenantId === undefined || r.tenantId === tenantId).map(copy);
  }
}
