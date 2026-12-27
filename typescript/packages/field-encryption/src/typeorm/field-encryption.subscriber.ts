import type {
  DataSource,
  EntityMetadata,
  EntitySubscriberInterface,
  InsertEvent,
  LoadEvent,
  ObjectLiteral,
  QueryRunner,
  TransactionRollbackEvent,
  UpdateEvent,
} from 'typeorm';
import { blindIndex } from '../blind-index';
import { decryptValue, encryptValue, isEncrypted } from '../envelope';
import { FieldEncryptionError } from '../errors';
import type { FieldEncryptionEntity, FieldEncryptionManifest } from '../manifest';
import type { RotatedTenantKeys, TenantKeyService } from '../tenant-key-service';
import { assertString } from '../validation';
import {
  BackfillOptions,
  BackfillProtectedEntity,
  BackfillProtectedField,
  BackfillResult,
  runBackfillEntity,
  runVerifyBackfill,
} from './backfill';

export type { BackfillOptions, BackfillResult } from './backfill';

type Column = EntityMetadata['columns'][number];
type ProtectedField = BackfillProtectedField;
type ProtectedEntity = BackfillProtectedEntity;

interface Change {
  column: Column;
  input: unknown;
  stored: string | null;
  restoreAfterWrite: boolean;
}

interface PendingWrite {
  runner: QueryRunner;
  changes: Change[];
}

function resolveEntity(metadata: EntityMetadata, config: FieldEncryptionEntity): ProtectedEntity {
  const used = new Set<Column>();

  function resolveColumn(name: string): Column {
    const column = metadata.findColumnWithPropertyName(name);
    if (!column || column.isVirtual || column.isVirtualProperty || used.has(column)) {
      throw new FieldEncryptionError(`Invalid field encryption column ${metadata.name}.${name}`);
    }
    used.add(column);
    return column;
  }

  function resolveWritableColumn(name: string): Column {
    const column = resolveColumn(name);
    if (!column.isInsert || !column.isUpdate || column.isPrimary || column.isGenerated ||
        column.relationMetadata || column.transformer ||
        (column.default !== undefined && column.default !== null)) {
      throw new FieldEncryptionError(`Field encryption requires a writable column without a default: ${metadata.name}.${name}`);
    }
    return column;
  }

  const tenant = resolveColumn(config.tenantColumn);
  const fields = config.fields.map(({ field, blindIndex: withIndex }) => ({
    column: resolveWritableColumn(field),
    index: withIndex ? resolveWritableColumn(`${field}_bidx`) : undefined,
  }));
  return { tenant, fields };
}

function requireTenant(entity: ObjectLiteral, tenant: Column): string {
  const value = tenant.getEntityValue(entity);
  if (typeof value !== 'string' || value.length === 0) {
    throw new FieldEncryptionError('Field encryption requires a tenant ID on the entity');
  }
  return value;
}

export class FieldEncryptionSubscriber implements EntitySubscriberInterface<ObjectLiteral> {
  private readonly entities = new Map<EntityMetadata, ProtectedEntity>();
  private readonly namedEntities = new Map<string, ProtectedEntity>();
  private readonly entityMetadata = new Map<string, EntityMetadata>();
  private readonly pending = new WeakMap<ObjectLiteral, PendingWrite>();
  private readonly transactions = new WeakMap<QueryRunner, Set<ObjectLiteral>>();

  constructor(
    private readonly dataSource: DataSource,
    manifest: FieldEncryptionManifest,
    private readonly keys: TenantKeyService,
  ) {
    if (!dataSource.isInitialized) {
      throw new FieldEncryptionError('Field encryption requires an initialized DataSource');
    }
    if (dataSource.subscribers.some(subscriber => subscriber instanceof FieldEncryptionSubscriber)) {
      throw new FieldEncryptionError('Field encryption already has a subscriber for this DataSource');
    }
    for (const [name, config] of Object.entries(manifest)) {
      const metadata = dataSource.getMetadata(name);
      if (this.entities.has(metadata)) {
        throw new FieldEncryptionError(`Duplicate field encryption entity ${name}`);
      }
      const entity = resolveEntity(metadata, config);
      this.entities.set(metadata, entity);
      this.namedEntities.set(name, entity);
      this.entityMetadata.set(name, metadata);
    }
    dataSource.subscribers.push(this);
  }

  async blindIndexFor(tenantId: string, entity: string, field: string, value: string): Promise<string> {
    this.resolveBlindIndexField(entity, field);
    const { key, keyVersion } = await this.keys.getCurrentIndexKey(tenantId);
    return blindIndex(value, key, keyVersion);
  }

  async blindIndexesFor(tenantId: string, entity: string, field: string, value: string): Promise<string[]> {
    this.resolveBlindIndexField(entity, field);
    assertString(value, 'value');
    const keys = await this.keys.getLookupIndexKeys(tenantId);
    try {
      return keys.map(({ key, keyVersion }) => blindIndex(value, key, keyVersion));
    } finally {
      for (const { key } of keys) key.fill(0);
    }
  }

  rotateTenantKey(tenantId: string): Promise<RotatedTenantKeys> {
    return this.keys.rotateTenantKey(tenantId);
  }

  async backfillEntity(entity: string, options: BackfillOptions): Promise<BackfillResult> {
    const target = this.resolveBackfillEntity(entity);
    return runBackfillEntity(this.dataSource, target.metadata, target.config, this.keys, options);
  }

  async verifyBackfill(entity: string): Promise<number> {
    const target = this.resolveBackfillEntity(entity);
    return runVerifyBackfill(this.dataSource, target.metadata, target.config, this.keys);
  }

  private resolveBackfillEntity(entity: string): { metadata: EntityMetadata; config: ProtectedEntity } {
    const config = this.namedEntities.get(entity);
    const metadata = this.entityMetadata.get(entity);
    if (!config || !metadata) {
      throw new FieldEncryptionError('Unknown field encryption entity');
    }
    return { metadata, config };
  }

  private resolveBlindIndexField(entity: string, field: string): ProtectedField {
    const config = this.namedEntities.get(entity)?.fields.find(entry => entry.column.propertyName === field);
    if (!config?.index) throw new FieldEncryptionError('The field has no configured blind index');
    return config;
  }

  async beforeInsert(event: InsertEvent<ObjectLiteral>): Promise<void> {
    const config = this.entities.get(event.metadata);
    if (!config) return;
    if (!event.entity) throw new FieldEncryptionError('Field encryption requires an entity on insert');
    this.finishWrite(event.entity, false);
    const tenantId = requireTenant(event.entity, config.tenant);
    await this.protect(event.entity, event.queryRunner, tenantId, config.fields, true);
  }

  async beforeUpdate(event: UpdateEvent<ObjectLiteral>): Promise<void> {
    const config = this.entities.get(event.metadata);
    if (!config) return;
    if (!event.entity || !event.databaseEntity) {
      throw new FieldEncryptionError('Use save to update an entity with field encryption');
    }
    this.finishWrite(event.entity, false);
    const tenantId = requireTenant(event.entity, config.tenant);
    if (tenantId !== requireTenant(event.databaseEntity, config.tenant)) {
      throw new FieldEncryptionError('Field encryption requires the existing tenant ID');
    }
    const columns = new Set(event.updatedColumns);
    const fields = config.fields.filter(({ column, index }) => {
      if (columns.has(column)) return true;
      if (index && columns.has(index)) {
        throw new FieldEncryptionError('Update the encrypted field to change its blind index');
      }
      return false;
    });
    await this.protect(event.entity, event.queryRunner, tenantId, fields, false);
  }

  afterInsert(event: InsertEvent<ObjectLiteral>): void {
    if (event.entity) this.finishWrite(event.entity, true);
  }

  afterUpdate(event: UpdateEvent<ObjectLiteral>): void {
    if (event.entity) this.finishWrite(event.entity, true);
  }

  afterTransactionRollback(event: TransactionRollbackEvent): void {
    for (const entity of this.transactions.get(event.queryRunner) ?? []) {
      this.finishWrite(entity, false);
    }
  }

  async afterLoad(entity: ObjectLiteral, event?: LoadEvent<ObjectLiteral>): Promise<void> {
    const config = event && this.entities.get(event.metadata);
    if (!config) return;
    const changes = await Promise.all(config.fields.map(async ({ column }) => {
      const value = column.getEntityValue(entity);
      if (typeof value !== 'string' || !isEncrypted(value)) return undefined;
      const tenantId = requireTenant(entity, config.tenant);
      const version = Number(value.split(':', 2)[1]);
      const key = await this.keys.getDataKey(tenantId, version);
      return { column, value: decryptValue(value, key) };
    }));
    for (const change of changes) {
      change?.column.setEntityValue(entity, change.value);
    }
  }

  onModuleDestroy(): void {
    const index = this.dataSource.subscribers.indexOf(this);
    if (index >= 0) this.dataSource.subscribers.splice(index, 1);
  }

  private async protect(
    entity: ObjectLiteral,
    runner: QueryRunner,
    tenantId: string,
    fields: ProtectedField[],
    insert: boolean,
  ): Promise<void> {
    const changes: Change[] = [];
    for (const { column, index } of fields) {
      const input = column.getEntityValue(entity);
      if (input === undefined && !insert) continue;
      if (input !== undefined && input !== null && typeof input !== 'string') {
        throw new FieldEncryptionError('An encrypted field must contain a string or null');
      }
      let stored: string | null = null;
      let indexValue: string | null = null;
      if (typeof input === 'string') {
        const { key, keyVersion } = await this.keys.getCurrentDataKey(tenantId);
        stored = encryptValue(input, key, keyVersion);
        if (index) {
          const indexKey = await this.keys.getCurrentIndexKey(tenantId);
          indexValue = blindIndex(input, indexKey.key, indexKey.keyVersion);
        }
      }
      changes.push({ column, input, stored, restoreAfterWrite: typeof input === 'string' });
      if (index) {
        changes.push({ column: index, input: index.getEntityValue(entity), stored: indexValue, restoreAfterWrite: false });
      }
    }
    if (changes.length === 0) return;
    this.pending.set(entity, { runner, changes });
    if (!this.transactions.has(runner)) this.transactions.set(runner, new Set());
    this.transactions.get(runner)?.add(entity);
    for (const { column, stored } of changes) column.setEntityValue(entity, stored);
  }

  private finishWrite(entity: ObjectLiteral, success: boolean): void {
    const write = this.pending.get(entity);
    if (!write) return;
    for (const { column, input, stored, restoreAfterWrite } of write.changes) {
      if ((!success || restoreAfterWrite) && column.getEntityValue(entity) === stored) {
        column.setEntityValue(entity, input);
      }
    }
    this.pending.delete(entity);
    this.transactions.get(write.runner)?.delete(entity);
  }
}
