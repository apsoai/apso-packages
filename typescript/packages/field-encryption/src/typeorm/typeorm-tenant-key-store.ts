import type { DataSource } from 'typeorm';
import { TenantKeyKind, TenantKeyRecord, TenantKeyStore } from '../tenant-key-store';
import {
  DATA_KEY_UNIQUE_INDEX,
  INDEX_KEY_UNIQUE_INDEX,
  OrganizationDataKey,
  OrganizationIndexKey,
} from './organization-key.entities';

const UNIQUE_VIOLATION = '23505';

type KeyEntity = OrganizationDataKey | OrganizationIndexKey;

function toRecord(row: KeyEntity | null | undefined): TenantKeyRecord | undefined {
  if (!row) return undefined;
  return { tenantId: row.tenantId, keyVersion: row.keyVersion, wrappedKey: row.wrappedKey, createdAt: row.createdAt };
}

function isUniqueViolationOf(err: unknown, constraint: string): boolean {
  const candidates = [err, (err as { driverError?: unknown } | null | undefined)?.driverError];
  return candidates.some((c) => {
    if (!c || typeof c !== 'object') return false;
    const e = c as { code?: unknown; constraint?: unknown };
    return e.code === UNIQUE_VIOLATION && e.constraint === constraint;
  });
}

/** A TenantKeyStore on the organization_data_keys and organization_index_keys tables. */
export class TypeOrmTenantKeyStore implements TenantKeyStore {
  constructor(private readonly dataSource: DataSource) {}

  async findLatest(kind: TenantKeyKind, tenantId: string): Promise<TenantKeyRecord | undefined> {
    const row = await this.repository(kind).findOne({ where: { tenantId }, order: { keyVersion: 'DESC' } });
    return toRecord(row);
  }

  async findVersion(kind: TenantKeyKind, tenantId: string, keyVersion: number): Promise<TenantKeyRecord | undefined> {
    const row = await this.repository(kind).findOne({ where: { tenantId, keyVersion } });
    return toRecord(row);
  }

  async insert(
    kind: TenantKeyKind,
    row: { tenantId: string; keyVersion: number; wrappedKey: string },
  ): Promise<'inserted' | 'conflict'> {
    try {
      await this.repository(kind).insert({ tenantId: row.tenantId, keyVersion: row.keyVersion, wrappedKey: row.wrappedKey });
      return 'inserted';
    } catch (err) {
      if (isUniqueViolationOf(err, kind === 'data' ? DATA_KEY_UNIQUE_INDEX : INDEX_KEY_UNIQUE_INDEX)) return 'conflict';
      throw err;
    }
  }

  private repository(kind: TenantKeyKind) {
    return kind === 'data'
      ? this.dataSource.getRepository(OrganizationDataKey)
      : this.dataSource.getRepository(OrganizationIndexKey);
  }
}
