import type { DataSource, EntityMetadata, ObjectLiteral } from 'typeorm';
import { blindIndex } from '../blind-index';
import { decryptValue, encryptValue, parseEnvelope } from '../envelope';
import { FieldEncryptionError } from '../errors';
import type { TenantKey, TenantKeyService } from '../tenant-key-service';
import { isKeyVersionText } from '../validation';

type Column = EntityMetadata['columns'][number];

export interface BackfillEntityOptions {
  batchSize: number;
}

export interface BackfillEntityResult {
  scanned: number;
  updated: number;
  batches: number;
}

export interface BackfillProtectedField {
  column: Column;
  index?: Column;
}

export interface BackfillProtectedEntity {
  tenant: Column;
  fields: BackfillProtectedField[];
}

interface WhereCondition {
  clause: string;
  params: ObjectLiteral;
}

interface PlannedUpdate {
  values: ObjectLiteral;
  conditions: WhereCondition[];
}

interface IndexedField {
  idx: number;
  field: BackfillProtectedField;
  aliases: RawBatchSpec['fieldAliases'][number];
}

interface PlaintextUpdate extends IndexedField {
  rawValue: string;
}

interface EnvelopeCandidate extends IndexedField {
  rawValue: string;
  envelopeVersion: number;
}

interface EnvelopeRewrite extends IndexedField {
  plaintext: string;
  needsEnvelope: boolean;
  needsIndex: boolean;
  currentDataVersion: number | undefined;
  currentIndexVersion: number | undefined;
}

interface PreparedRow {
  row: ObjectLiteral;
  tenantId: string;
  plaintextFields: PlaintextUpdate[];
  envelopeFields: EnvelopeCandidate[];
}

interface AuthenticatedRow {
  row: ObjectLiteral;
  tenantId: string;
  plaintextFields: PlaintextUpdate[];
  pendingRewrites: EnvelopeRewrite[];
}

const VERIFY_BATCH_SIZE = 500;
const BLIND_INDEX_FORMAT = 'b1';
const BLIND_INDEX_HEX = /^[0-9a-f]{64}$/;

function assertBatchSize(batchSize: unknown): asserts batchSize is number {
  if (typeof batchSize !== 'number' || !Number.isSafeInteger(batchSize) || batchSize < 1) {
    throw new FieldEncryptionError('batchSize must be a positive integer');
  }
}

function assertPrimaryColumns(metadata: EntityMetadata): Column[] {
  const pkColumns = metadata.primaryColumns;
  if (pkColumns.length === 0) {
    throw new FieldEncryptionError('Field encryption backfill requires a primary key');
  }
  return pkColumns;
}

function readTenantValue(column: Column, raw: unknown): unknown {
  const transformer = column.transformer;
  if (!transformer) return raw;
  if (!Array.isArray(transformer)) return transformer.from(raw);
  // Match TypeORM ApplyValueTransformers.transformFrom order for transformer arrays.
  let value = raw;
  for (let i = transformer.length - 1; i >= 0; i -= 1) {
    value = transformer[i].from(value);
  }
  return value;
}

function requireTenantId(column: Column, rawTenant: unknown): string {
  const value = readTenantValue(column, rawTenant);
  if (typeof value !== 'string' || value.length === 0) {
    throw new FieldEncryptionError('Field encryption requires a tenant ID on the entity');
  }
  return value;
}

function parseBlindIndexVersion(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  const parts = value.split(':');
  if (parts.length !== 3 || parts[0] !== BLIND_INDEX_FORMAT) return undefined;
  const [, version, hmac] = parts;
  if (!isKeyVersionText(version) || !BLIND_INDEX_HEX.test(hmac)) return undefined;
  return Number(version);
}

class BatchKeyCache {
  private readonly currentDataVersions = new Map<string, number | undefined>();
  private readonly currentIndexVersions = new Map<string, number | undefined>();
  private readonly currentDataKeys = new Map<string, TenantKey>();
  private readonly currentIndexKeys = new Map<string, TenantKey>();
  private readonly dataKeysByVersion = new Map<string, Map<number, Buffer>>();
  private readonly indexKeysByVersion = new Map<string, Map<number, Buffer>>();

  constructor(private readonly keys: TenantKeyService) {}

  async getCurrentDataVersion(tenantId: string): Promise<number | undefined> {
    if (this.currentDataVersions.has(tenantId)) return this.currentDataVersions.get(tenantId);
    const version = await this.keys.findCurrentDataKeyVersion(tenantId);
    this.currentDataVersions.set(tenantId, version);
    return version;
  }

  async getCurrentIndexVersion(tenantId: string): Promise<number | undefined> {
    if (this.currentIndexVersions.has(tenantId)) return this.currentIndexVersions.get(tenantId);
    const version = await this.keys.findCurrentIndexKeyVersion(tenantId);
    this.currentIndexVersions.set(tenantId, version);
    return version;
  }

  async getDataKeyForVersion(tenantId: string, version: number): Promise<Buffer> {
    const current = this.currentDataKeys.get(tenantId);
    if (current?.keyVersion === version) return current.key;
    let byVersion = this.dataKeysByVersion.get(tenantId);
    const existing = byVersion?.get(version);
    if (existing) return existing;
    const key = await this.keys.getDataKey(tenantId, version);
    if (!byVersion) {
      byVersion = new Map();
      this.dataKeysByVersion.set(tenantId, byVersion);
    }
    byVersion.set(version, key);
    return key;
  }

  async getOrCreateCurrentDataKey(tenantId: string): Promise<TenantKey> {
    const currentVersion = await this.getCurrentDataVersion(tenantId);
    if (currentVersion !== undefined) {
      const key = await this.getDataKeyForVersion(tenantId, currentVersion);
      return { key, keyVersion: currentVersion };
    }
    const existing = this.currentDataKeys.get(tenantId);
    if (existing) return existing;
    const created = await this.keys.getCurrentDataKey(tenantId);
    this.currentDataKeys.set(tenantId, created);
    this.currentDataVersions.set(tenantId, created.keyVersion);
    return created;
  }

  async getIndexKeyForVersion(tenantId: string, version: number): Promise<Buffer> {
    const current = this.currentIndexKeys.get(tenantId);
    if (current?.keyVersion === version) return current.key;
    let byVersion = this.indexKeysByVersion.get(tenantId);
    const existing = byVersion?.get(version);
    if (existing) return existing;
    const key = await this.keys.getIndexKey(tenantId, version);
    if (!byVersion) {
      byVersion = new Map();
      this.indexKeysByVersion.set(tenantId, byVersion);
    }
    byVersion.set(version, key);
    return key;
  }

  async getOrCreateCurrentIndexKey(tenantId: string): Promise<TenantKey> {
    const currentVersion = await this.getCurrentIndexVersion(tenantId);
    if (currentVersion !== undefined) {
      const key = await this.getIndexKeyForVersion(tenantId, currentVersion);
      return { key, keyVersion: currentVersion };
    }
    const existing = this.currentIndexKeys.get(tenantId);
    if (existing) return existing;
    const created = await this.keys.getCurrentIndexKey(tenantId);
    this.currentIndexKeys.set(tenantId, created);
    this.currentIndexVersions.set(tenantId, created.keyVersion);
    return created;
  }

  zeroAll(): void {
    for (const entry of this.currentDataKeys.values()) entry.key.fill(0);
    for (const entry of this.currentIndexKeys.values()) entry.key.fill(0);
    for (const byVersion of this.dataKeysByVersion.values()) {
      for (const key of byVersion.values()) key.fill(0);
    }
    for (const byVersion of this.indexKeysByVersion.values()) {
      for (const key of byVersion.values()) key.fill(0);
    }
    this.currentDataKeys.clear();
    this.currentIndexKeys.clear();
    this.dataKeysByVersion.clear();
    this.indexKeysByVersion.clear();
    this.currentDataVersions.clear();
    this.currentIndexVersions.clear();
  }
}

interface RawBatchSpec {
  pkColumns: Column[];
  pkAliases: string[];
  tenantAlias: string;
  fieldAliases: Array<{ valueAlias: string; indexAlias?: string }>;
}

function createBatchSpec(pkColumns: Column[], entity: BackfillProtectedEntity): RawBatchSpec {
  return {
    pkColumns,
    pkAliases: pkColumns.map((_, idx) => `pk_${idx}`),
    tenantAlias: 'tenant',
    fieldAliases: entity.fields.map((field, idx) => ({
      valueAlias: `field_${idx}`,
      indexAlias: field.index ? `bidx_${idx}` : undefined,
    })),
  };
}

async function fetchRawBatch(
  dataSource: DataSource,
  metadata: EntityMetadata,
  entity: BackfillProtectedEntity,
  spec: RawBatchSpec,
  batchSize: number,
  cursor: unknown[] | undefined,
): Promise<ObjectLiteral[]> {
  const alias = 'entity';
  const driver = dataSource.driver;
  const colRef = (column: Column) => `${driver.escape(alias)}.${driver.escape(column.databaseName)}`;
  const qb = dataSource.getRepository(metadata.target).createQueryBuilder(alias).withDeleted();

  const selections: Array<{ expr: string; rawAlias: string }> = [];
  spec.pkColumns.forEach((col, idx) => {
    selections.push({ expr: colRef(col), rawAlias: spec.pkAliases[idx] });
  });
  selections.push({ expr: colRef(entity.tenant), rawAlias: spec.tenantAlias });
  entity.fields.forEach((field, idx) => {
    const aliases = spec.fieldAliases[idx];
    selections.push({ expr: colRef(field.column), rawAlias: aliases.valueAlias });
    if (field.index && aliases.indexAlias) {
      selections.push({ expr: colRef(field.index), rawAlias: aliases.indexAlias });
    }
  });

  qb.select(selections[0].expr, selections[0].rawAlias);
  for (let i = 1; i < selections.length; i += 1) {
    qb.addSelect(selections[i].expr, selections[i].rawAlias);
  }

  if (cursor) {
    const params: ObjectLiteral = {};
    if (spec.pkColumns.length === 1) {
      params.c0 = cursor[0];
      qb.andWhere(`${colRef(spec.pkColumns[0])} > :c0`, params);
    } else {
      const lhs = spec.pkColumns.map(colRef).join(', ');
      const rhs = spec.pkColumns.map((_, idx) => {
        const name = `c${idx}`;
        params[name] = cursor[idx];
        return `:${name}`;
      }).join(', ');
      qb.andWhere(`(${lhs}) > (${rhs})`, params);
    }
  }

  for (const col of spec.pkColumns) {
    qb.addOrderBy(colRef(col), 'ASC');
  }
  qb.limit(batchSize);

  return qb.getRawMany();
}

function buildUpdateConditions(
  driver: DataSource['driver'],
  spec: RawBatchSpec,
  entity: BackfillProtectedEntity,
  row: ObjectLiteral,
  touchedIndexes: number[],
): WhereCondition[] {
  const conditions: WhereCondition[] = [];
  spec.pkColumns.forEach((col, idx) => {
    const paramName = `w_pk_${idx}`;
    conditions.push({
      clause: `${driver.escape(col.databaseName)} = :${paramName}`,
      params: { [paramName]: row[spec.pkAliases[idx]] },
    });
  });
  conditions.push({
    clause: `${driver.escape(entity.tenant.databaseName)} IS NOT DISTINCT FROM :w_tenant`,
    params: { w_tenant: row[spec.tenantAlias] ?? null },
  });
  for (const idx of touchedIndexes) {
    const field = entity.fields[idx];
    const aliases = spec.fieldAliases[idx];
    const valueParam = `w_field_${idx}`;
    conditions.push({
      clause: `${driver.escape(field.column.databaseName)} IS NOT DISTINCT FROM :${valueParam}`,
      params: { [valueParam]: row[aliases.valueAlias] ?? null },
    });
    if (field.index && aliases.indexAlias) {
      const bidxParam = `w_bidx_${idx}`;
      conditions.push({
        clause: `${driver.escape(field.index.databaseName)} IS NOT DISTINCT FROM :${bidxParam}`,
        params: { [bidxParam]: row[aliases.indexAlias] ?? null },
      });
    }
  }
  return conditions;
}

function setUpdateValue(values: ObjectLiteral, column: Column, value: string): void {
  const parents = column.embeddedMetadata?.parentPropertyNames;
  if (!parents || parents.length === 0) {
    values[column.propertyName] = value;
    return;
  }
  // Build plain nested objects so TypeORM does not invoke embedded constructors with default values.
  let target: ObjectLiteral = values;
  for (const parent of parents) {
    if (!Object.prototype.hasOwnProperty.call(target, parent) || !target[parent] || typeof target[parent] !== 'object') {
      target[parent] = {};
    }
    target = target[parent] as ObjectLiteral;
  }
  target[column.propertyName] = value;
}

function validateRow(
  spec: RawBatchSpec,
  entity: BackfillProtectedEntity,
  row: ObjectLiteral,
): PreparedRow | undefined {
  const plaintextFields: PlaintextUpdate[] = [];
  const envelopeFields: EnvelopeCandidate[] = [];
  let tenantId: string | undefined;

  const getTenantId = (): string => {
    if (tenantId === undefined) tenantId = requireTenantId(entity.tenant, row[spec.tenantAlias]);
    return tenantId;
  };

  // Validate every non-null field on the row before any key lookup or creation.
  for (let idx = 0; idx < entity.fields.length; idx += 1) {
    const field = entity.fields[idx];
    const aliases = spec.fieldAliases[idx];
    const rawValue = row[aliases.valueAlias];
    if (rawValue === null || rawValue === undefined) continue;
    if (typeof rawValue !== 'string') {
      throw new FieldEncryptionError('An encrypted field must contain a string or null');
    }

    getTenantId();
    const parsed = parseEnvelope(rawValue);
    if (!parsed.ok) {
      if (parsed.error === 'malformed envelope') {
        throw new FieldEncryptionError('malformed envelope');
      }
      plaintextFields.push({ idx, field, aliases, rawValue });
      continue;
    }
    envelopeFields.push({ idx, field, aliases, rawValue, envelopeVersion: parsed.envelope.keyVersion });
  }

  if (plaintextFields.length === 0 && envelopeFields.length === 0) return undefined;
  return { row, tenantId: getTenantId(), plaintextFields, envelopeFields };
}

async function authenticateRow(
  prepared: PreparedRow,
  batchKeys: BatchKeyCache,
): Promise<AuthenticatedRow | undefined> {
  // Authenticate every encrypted field that needs work before key creation.
  const pendingRewrites: EnvelopeRewrite[] = [];
  for (const entry of prepared.envelopeFields) {
    const currentDataVersion = await batchKeys.getCurrentDataVersion(prepared.tenantId);
    const needsEnvelope = currentDataVersion === undefined || entry.envelopeVersion !== currentDataVersion;
    let currentIndexVersion: number | undefined;
    let needsIndex = false;
    if (entry.field.index && entry.aliases.indexAlias) {
      currentIndexVersion = await batchKeys.getCurrentIndexVersion(prepared.tenantId);
      const bidxVersion = parseBlindIndexVersion(prepared.row[entry.aliases.indexAlias]);
      needsIndex = currentIndexVersion === undefined || bidxVersion !== currentIndexVersion;
    }
    if (!needsEnvelope && !needsIndex) continue;

    const oldDataKey = await batchKeys.getDataKeyForVersion(prepared.tenantId, entry.envelopeVersion);
    const plaintext = decryptValue(entry.rawValue, oldDataKey);
    if (needsEnvelope && currentDataVersion === undefined) {
      throw new FieldEncryptionError('key version not found');
    }
    pendingRewrites.push({
      idx: entry.idx,
      field: entry.field,
      aliases: entry.aliases,
      plaintext,
      needsEnvelope,
      needsIndex,
      currentDataVersion,
      currentIndexVersion,
    });
  }

  if (prepared.plaintextFields.length === 0 && pendingRewrites.length === 0) return undefined;
  return {
    row: prepared.row,
    tenantId: prepared.tenantId,
    plaintextFields: prepared.plaintextFields,
    pendingRewrites,
  };
}

async function buildRowUpdate(
  driver: DataSource['driver'],
  spec: RawBatchSpec,
  entity: BackfillProtectedEntity,
  ready: AuthenticatedRow,
  batchKeys: BatchKeyCache,
): Promise<PlannedUpdate> {
  const values: ObjectLiteral = {};
  const touchedIndexes: number[] = [];

  for (const entry of ready.plaintextFields) {
    const dataKey = await batchKeys.getOrCreateCurrentDataKey(ready.tenantId);
    setUpdateValue(values, entry.field.column, encryptValue(entry.rawValue, dataKey.key, dataKey.keyVersion));
    if (entry.field.index) {
      const indexKey = await batchKeys.getOrCreateCurrentIndexKey(ready.tenantId);
      setUpdateValue(values, entry.field.index, blindIndex(entry.rawValue, indexKey.key, indexKey.keyVersion));
    }
    touchedIndexes.push(entry.idx);
  }

  for (const entry of ready.pendingRewrites) {
    if (entry.needsEnvelope && entry.currentDataVersion !== undefined) {
      const nextDataKey = await batchKeys.getDataKeyForVersion(ready.tenantId, entry.currentDataVersion);
      setUpdateValue(
        values,
        entry.field.column,
        encryptValue(entry.plaintext, nextDataKey, entry.currentDataVersion),
      );
    }
    if (entry.needsIndex && entry.field.index) {
      const nextIndexKey = entry.currentIndexVersion !== undefined
        ? {
          key: await batchKeys.getIndexKeyForVersion(ready.tenantId, entry.currentIndexVersion),
          keyVersion: entry.currentIndexVersion,
        }
        : await batchKeys.getOrCreateCurrentIndexKey(ready.tenantId);
      setUpdateValue(
        values,
        entry.field.index,
        blindIndex(entry.plaintext, nextIndexKey.key, nextIndexKey.keyVersion),
      );
    }
    touchedIndexes.push(entry.idx);
  }

  return {
    values,
    conditions: buildUpdateConditions(driver, spec, entity, ready.row, touchedIndexes),
  };
}

/** Encrypts legacy plaintext and older-version rows in bounded batches with per-batch transactions. */
export async function runBackfillEntity(
  dataSource: DataSource,
  metadata: EntityMetadata,
  entity: BackfillProtectedEntity,
  keys: TenantKeyService,
  options: BackfillEntityOptions,
): Promise<BackfillEntityResult> {
  assertBatchSize(options?.batchSize);
  const pkColumns = assertPrimaryColumns(metadata);
  const spec = createBatchSpec(pkColumns, entity);

  let scanned = 0;
  let updated = 0;
  let batches = 0;
  let cursor: unknown[] | undefined;

  while (true) {
    const rows = await fetchRawBatch(dataSource, metadata, entity, spec, options.batchSize, cursor);
    if (rows.length === 0) break;

    batches += 1;
    scanned += rows.length;
    cursor = spec.pkAliases.map((alias) => rows[rows.length - 1][alias]);

    const updates: PlannedUpdate[] = [];
    const batchKeys = new BatchKeyCache(keys);
    try {
      // Phase 1: Validate every row in the batch before any key lookup or creation.
      const preparedRows: PreparedRow[] = [];
      for (const row of rows) {
        const prepared = validateRow(spec, entity, row);
        if (prepared) preparedRows.push(prepared);
      }

      // Phase 2: Authenticate every encrypted field in the batch before any key creation.
      const readyRows: AuthenticatedRow[] = [];
      for (const prepared of preparedRows) {
        const ready = await authenticateRow(prepared, batchKeys);
        if (ready) readyRows.push(ready);
      }

      // Phase 3: Create missing keys after the full batch passes validation and authentication.
      for (const ready of readyRows) {
        updates.push(await buildRowUpdate(dataSource.driver, spec, entity, ready, batchKeys));
      }
    } finally {
      batchKeys.zeroAll();
    }

    // Run all KMS and crypto calls before opening the batch DB transaction.
    if (updates.length > 0) {
      let batchUpdated = 0;
      await dataSource.transaction(async (manager) => {
        for (const update of updates) {
          const qb = manager
            .createQueryBuilder()
            .update(metadata.target)
            .set(update.values)
            .callListeners(false)
            .updateEntity(false);
          update.conditions.forEach((condition, idx) => {
            if (idx === 0) qb.where(condition.clause, condition.params);
            else qb.andWhere(condition.clause, condition.params);
          });
          const result = await qb.execute();
          if (result.affected === 1) batchUpdated += 1;
        }
      });
      updated += batchUpdated;
    }

    if (rows.length < options.batchSize) break;
  }

  return { scanned, updated, batches };
}

/** Counts rows whose non-null protected fields or blind indexes are not at the current format and key version. */
export async function runVerifyBackfill(
  dataSource: DataSource,
  metadata: EntityMetadata,
  entity: BackfillProtectedEntity,
  keys: TenantKeyService,
): Promise<number> {
  const pkColumns = assertPrimaryColumns(metadata);
  const spec = createBatchSpec(pkColumns, entity);

  let remaining = 0;
  let cursor: unknown[] | undefined;

  while (true) {
    const rows = await fetchRawBatch(dataSource, metadata, entity, spec, VERIFY_BATCH_SIZE, cursor);
    if (rows.length === 0) break;

    cursor = spec.pkAliases.map((alias) => rows[rows.length - 1][alias]);
    const currentDataVersions = new Map<string, number | undefined>();
    const currentIndexVersions = new Map<string, number | undefined>();

    const getDataVersion = async (tenantId: string): Promise<number | undefined> => {
      if (currentDataVersions.has(tenantId)) return currentDataVersions.get(tenantId);
      const version = await keys.findCurrentDataKeyVersion(tenantId);
      currentDataVersions.set(tenantId, version);
      return version;
    };

    const getIndexVersion = async (tenantId: string): Promise<number | undefined> => {
      if (currentIndexVersions.has(tenantId)) return currentIndexVersions.get(tenantId);
      const version = await keys.findCurrentIndexKeyVersion(tenantId);
      currentIndexVersions.set(tenantId, version);
      return version;
    };

    for (const row of rows) {
      let rowNeedsBackfill = false;
      let tenantId: string | undefined;

      for (let idx = 0; idx < entity.fields.length; idx += 1) {
        const field = entity.fields[idx];
        const aliases = spec.fieldAliases[idx];
        const rawValue = row[aliases.valueAlias];
        if (rawValue === null || rawValue === undefined) continue;
        if (typeof rawValue !== 'string') {
          throw new FieldEncryptionError('An encrypted field must contain a string or null');
        }

        if (tenantId === undefined) tenantId = requireTenantId(entity.tenant, row[spec.tenantAlias]);
        const parsed = parseEnvelope(rawValue);
        if (!parsed.ok) {
          rowNeedsBackfill = true;
          break;
        }

        const currentDataVersion = await getDataVersion(tenantId);
        if (currentDataVersion === undefined || parsed.envelope.keyVersion !== currentDataVersion) {
          rowNeedsBackfill = true;
          break;
        }

        if (field.index && aliases.indexAlias) {
          const currentIndexVersion = await getIndexVersion(tenantId);
          const bidxVersion = parseBlindIndexVersion(row[aliases.indexAlias]);
          if (currentIndexVersion === undefined || bidxVersion !== currentIndexVersion) {
            rowNeedsBackfill = true;
            break;
          }
        }
      }

      if (rowNeedsBackfill) remaining += 1;
    }

    if (rows.length < VERIFY_BATCH_SIZE) break;
  }

  return remaining;
}
