import type { DataSource, EntityMetadata, ObjectLiteral } from 'typeorm';
import { blindIndex, getBlindIndexKeyVersion } from '../blind-index';
import { decryptValue, encryptValue, parseEnvelopeMetadata } from '../envelope';
import { FieldEncryptionError } from '../errors';
import type { TenantKey, TenantKeyService } from '../tenant-key-service';

type Column = EntityMetadata['columns'][number];

export interface BackfillOptions {
  batchSize: number;
}

export interface BackfillResult {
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

interface PrimaryKeySpec {
  column: Column;
  alias: string;
  selectSuffix: string;
  paramCast: string;
}

interface RawBatchSpec {
  qualifiedTable: string;
  pkSpecs: PrimaryKeySpec[];
  tenantAlias: string;
  fieldAliases: Array<{ valueAlias: string; indexAlias?: string }>;
  selectSqlPrefix: string;
  orderBySql: string;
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
  needsEncrypt: boolean;
  needsIndex: boolean;
}

interface PreparedRow {
  row: ObjectLiteral;
  tenantId: string | undefined;
  plaintextFields: PlaintextUpdate[];
  envelopeFields: EnvelopeCandidate[];
  staleNullFields: IndexedField[];
}

interface AuthenticatedRow {
  row: ObjectLiteral;
  tenantId: string | undefined;
  plaintextFields: PlaintextUpdate[];
  pendingRewrites: EnvelopeRewrite[];
  staleNullFields: IndexedField[];
}

interface PlannedUpdate {
  sql: string;
  params: unknown[];
}

const DEFAULT_VERIFY_BATCH_SIZE = 500;

const DIRECT_BIND_PK_TYPES = new Set([
  'text',
  'character varying',
  'varchar',
  'character',
  'char',
  'citext',
  'uuid',
  'integer',
  'int',
  'int4',
  'smallint',
  'int2',
  'bigint',
  'int8',
  'numeric',
  'decimal',
]);

const TEXT_CAST_PK_TYPES = new Map<string, string>([
  ['timestamp', '::timestamp'],
  ['timestamp without time zone', '::timestamp'],
  ['timestamp with time zone', '::timestamptz'],
  ['timestamptz', '::timestamptz'],
  ['date', '::date'],
]);

function assertBatchSize(batchSize: unknown): asserts batchSize is number {
  if (typeof batchSize !== 'number' || !Number.isSafeInteger(batchSize) || batchSize < 1) {
    throw new FieldEncryptionError('batchSize must be a positive integer');
  }
}

function assertPrimaryColumns(metadata: EntityMetadata): Column[] {
  const pkColumns = metadata.primaryColumns;
  if (pkColumns.length === 0) {
    throw new FieldEncryptionError('Field encryption requires a primary key column');
  }
  return pkColumns;
}

function classifyPrimaryKey(driver: DataSource['driver'], column: Column, index: number): PrimaryKeySpec {
  const normalized = driver.normalizeType(column).toLowerCase();
  const alias = `pk_${index}`;
  if (DIRECT_BIND_PK_TYPES.has(normalized)) {
    return { column, alias, selectSuffix: '', paramCast: '' };
  }
  const paramCast = TEXT_CAST_PK_TYPES.get(normalized);
  if (paramCast) {
    return { column, alias, selectSuffix: '::text', paramCast };
  }
  throw new FieldEncryptionError('Unsupported primary key column type');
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

function escapeIdentifier(driver: DataSource['driver'], identifier: string): string {
  const escaped = driver.escape(identifier);
  // TypeORM PostgresDriver.escape wraps with double quotes without doubling embedded quotes.
  if (escaped === `"${identifier}"` && identifier.includes('"')) {
    return `"${identifier.replace(/"/g, '""')}"`;
  }
  return escaped;
}

function createBatchSpec(
  dataSource: DataSource,
  metadata: EntityMetadata,
  entity: BackfillProtectedEntity,
): RawBatchSpec {
  const driver = dataSource.driver;
  const pkColumns = assertPrimaryColumns(metadata);
  const pkSpecs = pkColumns.map((col, idx) => classifyPrimaryKey(driver, col, idx));
  const schema = metadata.schema ?? (driver.options as { schema?: string }).schema;
  // Never split metadata.tablePath on "." because schema or table names can hold periods or quotes.
  const qualifiedTable = schema
    ? `${escapeIdentifier(driver, schema)}.${escapeIdentifier(driver, metadata.tableName)}`
    : escapeIdentifier(driver, metadata.tableName);

  const tenantAlias = 'tenant';
  const fieldAliases = entity.fields.map((field, idx) => ({
    valueAlias: `f_${idx}`,
    indexAlias: field.index ? `b_${idx}` : undefined,
  }));

  const selectItems: string[] = [];
  for (const pk of pkSpecs) {
    selectItems.push(`${escapeIdentifier(driver, pk.column.databaseName)}${pk.selectSuffix} AS ${escapeIdentifier(driver, pk.alias)}`);
  }
  selectItems.push(`${escapeIdentifier(driver, entity.tenant.databaseName)} AS ${escapeIdentifier(driver, tenantAlias)}`);
  entity.fields.forEach((field, idx) => {
    const aliases = fieldAliases[idx];
    selectItems.push(`${escapeIdentifier(driver, field.column.databaseName)} AS ${escapeIdentifier(driver, aliases.valueAlias)}`);
    if (field.index && aliases.indexAlias) {
      selectItems.push(`${escapeIdentifier(driver, field.index.databaseName)} AS ${escapeIdentifier(driver, aliases.indexAlias)}`);
    }
  });

  const orderBySql = pkSpecs.map((pk) => `${escapeIdentifier(driver, pk.column.databaseName)} ASC`).join(', ');
  const selectSqlPrefix = `SELECT ${selectItems.join(', ')} FROM ${qualifiedTable}`;
  return { qualifiedTable, pkSpecs, tenantAlias, fieldAliases, selectSqlPrefix, orderBySql };
}

async function fetchRawBatch(
  dataSource: DataSource,
  spec: RawBatchSpec,
  batchSize: number,
  cursor: unknown[] | undefined,
): Promise<ObjectLiteral[]> {
  const driver = dataSource.driver;
  const params: unknown[] = [];
  let whereSql = '';

  if (cursor) {
    if (spec.pkSpecs.length === 1) {
      const pk = spec.pkSpecs[0];
      params.push(cursor[0]);
      whereSql = ` WHERE ${escapeIdentifier(driver, pk.column.databaseName)} > $1${pk.paramCast}`;
    } else {
      const lhs = spec.pkSpecs.map((pk) => escapeIdentifier(driver, pk.column.databaseName)).join(', ');
      const rhs = spec.pkSpecs.map((pk, idx) => {
        params.push(cursor[idx]);
        return `$${params.length}${pk.paramCast}`;
      }).join(', ');
      whereSql = ` WHERE (${lhs}) > (${rhs})`;
    }
  }

  params.push(batchSize);
  const sql = `${spec.selectSqlPrefix}${whereSql} ORDER BY ${spec.orderBySql} LIMIT $${params.length}`;
  // dataSource.query releases its QueryRunner before returning so no connection stays held across KMS calls.
  return dataSource.query(sql, params);
}

function countReturnedRows(result: unknown): number {
  if (!Array.isArray(result)) return 0;
  if (result.length === 2 && Array.isArray(result[0]) && typeof result[1] === 'number') {
    return result[1];
  }
  if (result.length === 2 && Array.isArray(result[0]) && (result[1] === undefined || result[1] === null)) {
    return result[0].length;
  }
  return result.length;
}

class BatchKeyCache {
  private readonly latestDataVersion = new Map<string, number | undefined>();
  private readonly latestIndexVersion = new Map<string, number | undefined>();
  private readonly dataKeysByVersion = new Map<string, Map<number, Buffer>>();
  private readonly indexKeysByVersion = new Map<string, Map<number, Buffer>>();
  private readonly trackedKeys: Buffer[] = [];

  constructor(private readonly keys: TenantKeyService) {}

  async getLatestDataVersion(tenantId: string): Promise<number | undefined> {
    if (this.latestDataVersion.has(tenantId)) return this.latestDataVersion.get(tenantId);
    return this.refreshLatestDataVersion(tenantId);
  }

  async refreshLatestDataVersion(tenantId: string): Promise<number | undefined> {
    const version = await this.keys.getLatestDataKeyVersion(tenantId);
    this.latestDataVersion.set(tenantId, version);
    return version;
  }

  async getLatestIndexVersion(tenantId: string): Promise<number | undefined> {
    if (this.latestIndexVersion.has(tenantId)) return this.latestIndexVersion.get(tenantId);
    return this.refreshLatestIndexVersion(tenantId);
  }

  async refreshLatestIndexVersion(tenantId: string): Promise<number | undefined> {
    const version = await this.keys.getLatestIndexKeyVersion(tenantId);
    this.latestIndexVersion.set(tenantId, version);
    return version;
  }

  async getDataKeyForVersion(tenantId: string, version: number): Promise<Buffer> {
    let byVersion = this.dataKeysByVersion.get(tenantId);
    const existing = byVersion?.get(version);
    if (existing) return existing;
    const key = await this.keys.getDataKey(tenantId, version);
    this.trackedKeys.push(key);
    if (!byVersion) {
      byVersion = new Map();
      this.dataKeysByVersion.set(tenantId, byVersion);
    }
    byVersion.set(version, key);
    return key;
  }

  async getIndexKeyForVersion(tenantId: string, version: number): Promise<Buffer> {
    let byVersion = this.indexKeysByVersion.get(tenantId);
    const existing = byVersion?.get(version);
    if (existing) return existing;
    const key = await this.keys.getIndexKey(tenantId, version);
    this.trackedKeys.push(key);
    if (!byVersion) {
      byVersion = new Map();
      this.indexKeysByVersion.set(tenantId, byVersion);
    }
    byVersion.set(version, key);
    return key;
  }

  async getOrCreateCurrentDataKey(tenantId: string): Promise<TenantKey> {
    const version = await this.getLatestDataVersion(tenantId);
    if (version !== undefined) {
      const key = await this.getDataKeyForVersion(tenantId, version);
      return { key, keyVersion: version };
    }
    const created = await this.keys.getFreshCurrentDataKey(tenantId);
    this.trackedKeys.push(created.key);
    this.latestDataVersion.set(tenantId, created.keyVersion);
    let byVersion = this.dataKeysByVersion.get(tenantId);
    if (!byVersion) {
      byVersion = new Map();
      this.dataKeysByVersion.set(tenantId, byVersion);
    }
    byVersion.set(created.keyVersion, created.key);
    return created;
  }

  async getOrCreateCurrentIndexKey(tenantId: string): Promise<TenantKey> {
    const version = await this.getLatestIndexVersion(tenantId);
    if (version !== undefined) {
      const key = await this.getIndexKeyForVersion(tenantId, version);
      return { key, keyVersion: version };
    }
    const created = await this.keys.getFreshCurrentIndexKey(tenantId);
    this.trackedKeys.push(created.key);
    this.latestIndexVersion.set(tenantId, created.keyVersion);
    let byVersion = this.indexKeysByVersion.get(tenantId);
    if (!byVersion) {
      byVersion = new Map();
      this.indexKeysByVersion.set(tenantId, byVersion);
    }
    byVersion.set(created.keyVersion, created.key);
    return created;
  }

  zeroAll(): void {
    for (const key of this.trackedKeys) key.fill(0);
    this.trackedKeys.length = 0;
    this.dataKeysByVersion.clear();
    this.indexKeysByVersion.clear();
    this.latestDataVersion.clear();
    this.latestIndexVersion.clear();
  }
}

function validateRow(
  spec: RawBatchSpec,
  entity: BackfillProtectedEntity,
  row: ObjectLiteral,
): PreparedRow | undefined {
  const plaintextFields: PlaintextUpdate[] = [];
  const envelopeFields: EnvelopeCandidate[] = [];
  const staleNullFields: IndexedField[] = [];
  let tenantId: string | undefined;

  const getTenantId = (): string => {
    if (tenantId === undefined) tenantId = requireTenantId(entity.tenant, row[spec.tenantAlias]);
    return tenantId;
  };

  // Validate every manifest field on the row before any key lookup or creation.
  for (let idx = 0; idx < entity.fields.length; idx += 1) {
    const field = entity.fields[idx];
    const aliases = spec.fieldAliases[idx];
    const rawValue = row[aliases.valueAlias];
    const rawBidx = field.index && aliases.indexAlias ? row[aliases.indexAlias] : undefined;

    if (rawValue === null || rawValue === undefined) {
      if (field.index && rawBidx !== null && rawBidx !== undefined) {
        staleNullFields.push({ idx, field, aliases });
      }
      continue;
    }

    if (typeof rawValue !== 'string') {
      throw new FieldEncryptionError('An encrypted field must contain a string or null');
    }

    getTenantId();
    const parsed = parseEnvelopeMetadata(rawValue);
    if (!parsed.ok) {
      if (parsed.reservedPrefix) {
        throw new FieldEncryptionError(parsed.error);
      }
      plaintextFields.push({ idx, field, aliases, rawValue });
      continue;
    }

    envelopeFields.push({ idx, field, aliases, rawValue, envelopeVersion: parsed.keyVersion });
  }

  if (plaintextFields.length === 0 && envelopeFields.length === 0 && staleNullFields.length === 0) {
    return undefined;
  }
  return { row, tenantId, plaintextFields, envelopeFields, staleNullFields };
}

async function authenticateRow(
  prepared: PreparedRow,
  batchKeys: BatchKeyCache,
): Promise<AuthenticatedRow | undefined> {
  const pendingRewrites: EnvelopeRewrite[] = [];

  if (prepared.tenantId !== undefined) {
    const tenantId = prepared.tenantId;

    // Check missing index key conditions on plaintext rows before any key creation.
    for (const entry of prepared.plaintextFields) {
      await batchKeys.getLatestDataVersion(tenantId);
      if (entry.field.index && entry.aliases.indexAlias) {
        const latestIndexVersion = await batchKeys.getLatestIndexVersion(tenantId);
        const rawBidx = prepared.row[entry.aliases.indexAlias];
        if (latestIndexVersion === undefined && rawBidx !== null && rawBidx !== undefined) {
          throw new FieldEncryptionError('key version not found');
        }
      }
    }

    // Authenticate every encrypted field that needs work before any key creation.
    for (const entry of prepared.envelopeFields) {
      let latestDataVersion = await batchKeys.getLatestDataVersion(tenantId);
      if (latestDataVersion === undefined) {
        throw new FieldEncryptionError('key version not found');
      }

      let indexRefreshed = false;
      if (entry.envelopeVersion > latestDataVersion) {
        latestDataVersion = await batchKeys.refreshLatestDataVersion(tenantId);
        if (entry.field.index) {
          await batchKeys.refreshLatestIndexVersion(tenantId);
          indexRefreshed = true;
        }
        if (latestDataVersion === undefined || entry.envelopeVersion > latestDataVersion) {
          throw new FieldEncryptionError('key version not found');
        }
      }

      let latestIndexVersion: number | undefined;
      let bidxVersion: number | undefined;
      let needsIndex = false;
      const rawBidx = entry.field.index && entry.aliases.indexAlias
        ? prepared.row[entry.aliases.indexAlias]
        : undefined;

      if (entry.field.index) {
        latestIndexVersion = await batchKeys.getLatestIndexVersion(tenantId);
        bidxVersion = getBlindIndexKeyVersion(rawBidx);
        if (bidxVersion !== undefined && latestIndexVersion !== undefined && bidxVersion > latestIndexVersion) {
          if (!indexRefreshed) {
            latestIndexVersion = await batchKeys.refreshLatestIndexVersion(tenantId);
          }
          if (latestIndexVersion === undefined || bidxVersion > latestIndexVersion) {
            throw new FieldEncryptionError('key version not found');
          }
        }
        needsIndex = latestIndexVersion === undefined || bidxVersion !== latestIndexVersion;
      }

      const needsEncrypt = entry.envelopeVersion !== latestDataVersion;
      if (!needsEncrypt && !needsIndex) continue;

      const oldDataKey = await batchKeys.getDataKeyForVersion(tenantId, entry.envelopeVersion);
      const plaintext = decryptValue(entry.rawValue, oldDataKey);
      if (entry.field.index && latestIndexVersion === undefined && rawBidx !== null && rawBidx !== undefined) {
        throw new FieldEncryptionError('key version not found');
      }

      pendingRewrites.push({
        idx: entry.idx,
        field: entry.field,
        aliases: entry.aliases,
        plaintext,
        needsEncrypt,
        needsIndex,
      });
    }
  }

  if (
    prepared.plaintextFields.length === 0
    && pendingRewrites.length === 0
    && prepared.staleNullFields.length === 0
  ) {
    return undefined;
  }

  return {
    row: prepared.row,
    tenantId: prepared.tenantId,
    plaintextFields: prepared.plaintextFields,
    pendingRewrites,
    staleNullFields: prepared.staleNullFields,
  };
}

async function buildRowUpdate(
  driver: DataSource['driver'],
  spec: RawBatchSpec,
  entity: BackfillProtectedEntity,
  ready: AuthenticatedRow,
  batchKeys: BatchKeyCache,
): Promise<PlannedUpdate> {
  const setClauses: string[] = [];
  const params: unknown[] = [];
  const pushParam = (value: unknown): string => {
    params.push(value);
    return `$${params.length}`;
  };

  for (const entry of ready.staleNullFields) {
    if (entry.field.index) {
      setClauses.push(`${escapeIdentifier(driver, entry.field.index.databaseName)} = ${pushParam(null)}`);
    }
  }

  if (ready.tenantId !== undefined) {
    const tenantId = ready.tenantId;

    for (const entry of ready.plaintextFields) {
      const dataKey = await batchKeys.getOrCreateCurrentDataKey(tenantId);
      const encrypted = encryptValue(entry.rawValue, dataKey.key, dataKey.keyVersion);
      setClauses.push(`${escapeIdentifier(driver, entry.field.column.databaseName)} = ${pushParam(encrypted)}`);
      if (entry.field.index) {
        const indexKey = await batchKeys.getOrCreateCurrentIndexKey(tenantId);
        const bidx = blindIndex(entry.rawValue, indexKey.key, indexKey.keyVersion);
        setClauses.push(`${escapeIdentifier(driver, entry.field.index.databaseName)} = ${pushParam(bidx)}`);
      }
    }

    for (const entry of ready.pendingRewrites) {
      if (entry.needsEncrypt) {
        const latestDataVersion = await batchKeys.getLatestDataVersion(tenantId);
        if (latestDataVersion === undefined) {
          throw new FieldEncryptionError('key version not found');
        }
        const nextDataKey = await batchKeys.getDataKeyForVersion(tenantId, latestDataVersion);
        const encrypted = encryptValue(entry.plaintext, nextDataKey, latestDataVersion);
        setClauses.push(`${escapeIdentifier(driver, entry.field.column.databaseName)} = ${pushParam(encrypted)}`);
      }
      if (entry.field.index && (entry.needsEncrypt || entry.needsIndex)) {
        const nextIndexKey = await batchKeys.getOrCreateCurrentIndexKey(tenantId);
        const bidx = blindIndex(entry.plaintext, nextIndexKey.key, nextIndexKey.keyVersion);
        setClauses.push(`${escapeIdentifier(driver, entry.field.index.databaseName)} = ${pushParam(bidx)}`);
      }
    }
  }

  const whereClauses: string[] = [];
  for (const pk of spec.pkSpecs) {
    const placeholder = pushParam(ready.row[pk.alias]);
    whereClauses.push(`${escapeIdentifier(driver, pk.column.databaseName)} = ${placeholder}${pk.paramCast}`);
  }
  whereClauses.push(
    `${escapeIdentifier(driver, entity.tenant.databaseName)} IS NOT DISTINCT FROM ${pushParam(ready.row[spec.tenantAlias] ?? null)}`,
  );
  // Guard every manifest encrypted and blind-index column so concurrent edits win.
  entity.fields.forEach((field, idx) => {
    const aliases = spec.fieldAliases[idx];
    whereClauses.push(
      `${escapeIdentifier(driver, field.column.databaseName)} IS NOT DISTINCT FROM ${pushParam(ready.row[aliases.valueAlias] ?? null)}`,
    );
    if (field.index && aliases.indexAlias) {
      whereClauses.push(
        `${escapeIdentifier(driver, field.index.databaseName)} IS NOT DISTINCT FROM ${pushParam(ready.row[aliases.indexAlias] ?? null)}`,
      );
    }
  });

  const sql = `UPDATE ${spec.qualifiedTable} SET ${setClauses.join(', ')} WHERE ${whereClauses.join(' AND ')} RETURNING 1`;
  return { sql, params };
}

/** Encrypts legacy plaintext and older-version rows in bounded batches with per-batch transactions. */
export async function runBackfillEntity(
  dataSource: DataSource,
  metadata: EntityMetadata,
  entity: BackfillProtectedEntity,
  keys: TenantKeyService,
  options: BackfillOptions,
): Promise<BackfillResult> {
  assertBatchSize(options?.batchSize);
  const spec = createBatchSpec(dataSource, metadata, entity);

  let scanned = 0;
  let updated = 0;
  let batches = 0;
  let cursor: unknown[] | undefined;

  while (true) {
    const rows = await fetchRawBatch(dataSource, spec, options.batchSize, cursor);
    if (rows.length === 0) break;

    batches += 1;
    scanned += rows.length;
    cursor = spec.pkSpecs.map((pk) => rows[rows.length - 1][pk.alias]);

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

      // Phase 3: Create missing keys and compute writes outside the batch DB transaction.
      for (const ready of readyRows) {
        updates.push(await buildRowUpdate(dataSource.driver, spec, entity, ready, batchKeys));
      }
    } finally {
      batchKeys.zeroAll();
    }

    if (updates.length > 0) {
      let batchUpdated = 0;
      await dataSource.transaction(async (manager) => {
        for (const update of updates) {
          const result = await manager.query(update.sql, update.params);
          if (countReturnedRows(result) === 1) batchUpdated += 1;
        }
      });
      updated += batchUpdated;
    }

    if (rows.length < options.batchSize) break;
  }

  return { scanned, updated, batches };
}

/** Counts rows whose manifest fields or blind indexes are not at the current format and key version. */
export async function runVerifyBackfill(
  dataSource: DataSource,
  metadata: EntityMetadata,
  entity: BackfillProtectedEntity,
  keys: TenantKeyService,
): Promise<number> {
  const spec = createBatchSpec(dataSource, metadata, entity);

  let remaining = 0;
  let cursor: unknown[] | undefined;

  while (true) {
    const rows = await fetchRawBatch(dataSource, spec, DEFAULT_VERIFY_BATCH_SIZE, cursor);
    if (rows.length === 0) break;

    cursor = spec.pkSpecs.map((pk) => rows[rows.length - 1][pk.alias]);
    const latestDataVersions = new Map<string, number | undefined>();
    const latestIndexVersions = new Map<string, number | undefined>();

    const getLatestDataVersion = async (tenantId: string): Promise<number | undefined> => {
      if (latestDataVersions.has(tenantId)) return latestDataVersions.get(tenantId);
      const version = await keys.getLatestDataKeyVersion(tenantId);
      latestDataVersions.set(tenantId, version);
      return version;
    };

    const getLatestIndexVersion = async (tenantId: string): Promise<number | undefined> => {
      if (latestIndexVersions.has(tenantId)) return latestIndexVersions.get(tenantId);
      const version = await keys.getLatestIndexKeyVersion(tenantId);
      latestIndexVersions.set(tenantId, version);
      return version;
    };

    for (const row of rows) {
      let rowNeedsBackfill = false;
      let tenantId: string | undefined;

      for (let idx = 0; idx < entity.fields.length; idx += 1) {
        const field = entity.fields[idx];
        const aliases = spec.fieldAliases[idx];
        const rawValue = row[aliases.valueAlias];
        const rawBidx = field.index && aliases.indexAlias ? row[aliases.indexAlias] : undefined;

        if (rawValue === null || rawValue === undefined) {
          if (field.index && rawBidx !== null && rawBidx !== undefined) {
            rowNeedsBackfill = true;
            break;
          }
          continue;
        }

        if (typeof rawValue !== 'string') {
          rowNeedsBackfill = true;
          break;
        }

        if (tenantId === undefined) {
          const transformed = readTenantValue(entity.tenant, row[spec.tenantAlias]);
          if (typeof transformed !== 'string' || transformed.length === 0) {
            rowNeedsBackfill = true;
            break;
          }
          tenantId = transformed;
        }

        const parsed = parseEnvelopeMetadata(rawValue);
        if (!parsed.ok) {
          rowNeedsBackfill = true;
          break;
        }

        const latestDataVersion = await getLatestDataVersion(tenantId);
        if (latestDataVersion === undefined || parsed.keyVersion !== latestDataVersion) {
          rowNeedsBackfill = true;
          break;
        }

        if (field.index) {
          const latestIndexVersion = await getLatestIndexVersion(tenantId);
          const bidxVersion = getBlindIndexKeyVersion(rawBidx);
          if (latestIndexVersion === undefined || bidxVersion !== latestIndexVersion) {
            rowNeedsBackfill = true;
            break;
          }
        }
      }

      if (rowNeedsBackfill) remaining += 1;
    }

    if (rows.length < DEFAULT_VERIFY_BATCH_SIZE) break;
  }

  return remaining;
}
