import { Global, Module } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { randomBytes } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { DataSource, DataSourceOptions, EntitySchema, Repository } from 'typeorm';
import { getPGliteInstance, PGliteDriver } from 'typeorm-pglite';
import {
  encryptValue,
  FieldEncryptionError,
  FieldEncryptionManifest,
  KmsProvider,
  LocalDevKmsProvider,
  TenantKeyService,
} from '../index';
import { FieldEncryptionModule } from '../nestjs';
import {
  FieldEncryptionSubscriber,
  TENANT_KEY_ENTITIES,
  TypeOrmTenantKeyStore,
} from './index';

interface Note {
  id: string;
  tenantId: string;
  title: string;
  privateText: string | null;
  privateText_bidx: string | null;
}

interface Profile {
  id: string;
  tenantId: string;
  email: string | null;
  email_bidx: string | null;
  phone: string | null;
  phone_bidx: string | null;
}

interface CompositeNote {
  groupId: string;
  itemId: number;
  tenantId: string;
  privateText: string | null;
  privateText_bidx: string | null;
  deletedAt: Date | null;
}

interface TransformedTenantNote {
  id: string;
  tenantId: string;
  privateText: string | null;
}

const NoteEntity = new EntitySchema<Note>({
  name: 'Note',
  tableName: 'notes',
  columns: {
    id: { type: 'text', primary: true },
    tenantId: { type: 'text', name: 'tenant_id', nullable: true },
    title: { type: 'text' },
    privateText: { type: 'text', nullable: true, name: 'private_text' },
    privateText_bidx: { type: 'text', nullable: true, name: 'private_text_bidx' },
  },
});

const ProfileEntity = new EntitySchema<Profile>({
  name: 'Profile',
  tableName: 'profiles',
  columns: {
    id: { type: 'text', primary: true },
    tenantId: { type: 'text', name: 'tenant_id' },
    email: { type: 'text', nullable: true },
    email_bidx: { type: 'text', nullable: true },
    phone: { type: 'text', nullable: true },
    phone_bidx: { type: 'text', nullable: true },
  },
});

const CompositeNoteEntity = new EntitySchema<CompositeNote>({
  name: 'CompositeNote',
  tableName: 'composite_notes',
  columns: {
    groupId: { type: 'text', primary: true, name: 'group_code' },
    itemId: { type: 'int', primary: true, name: 'item_seq' },
    tenantId: { type: 'text', name: 'tenant_id' },
    privateText: { type: 'text', nullable: true, name: 'private_text' },
    privateText_bidx: { type: 'text', nullable: true, name: 'private_text_bidx' },
    deletedAt: { type: 'timestamptz', nullable: true, deleteDate: true, name: 'deleted_at' },
  },
});

const TransformedTenantNoteEntity = new EntitySchema<TransformedTenantNote>({
  name: 'TransformedTenantNote',
  tableName: 'transformed_tenant_notes',
  columns: {
    id: { type: 'text', primary: true },
    tenantId: {
      type: 'text',
      name: 'tenant_code',
      transformer: [
        {
          to: (value: string | null) => (typeof value === 'string' ? `outer:${value}` : value),
          from: (value: string | null) => (typeof value === 'string' ? value.replace(/^outer:/, '') : value),
        },
        {
          to: (value: string | null) => (typeof value === 'string' ? `inner:${value}` : value),
          from: (value: string | null) => (typeof value === 'string' ? value.replace(/^inner:/, '') : value),
        },
      ],
    },
    privateText: { type: 'text', nullable: true, name: 'private_text' },
  },
});

const manifest = {
  Note: { tenantColumn: 'tenantId', fields: [{ field: 'privateText', blindIndex: true }] },
  Profile: {
    tenantColumn: 'tenantId',
    fields: [
      { field: 'email', blindIndex: true },
      { field: 'phone', blindIndex: true },
    ],
  },
  CompositeNote: { tenantColumn: 'tenantId', fields: [{ field: 'privateText', blindIndex: true }] },
  TransformedTenantNote: { tenantColumn: 'tenantId', fields: [{ field: 'privateText' }] },
} satisfies FieldEncryptionManifest;

class BackfillKmsSpy implements KmsProvider {
  readonly inner: LocalDevKmsProvider;
  wrapCalls = 0;
  unwrapCalls: string[] = [];
  private nextUnwrapError: Error | undefined;

  constructor(masterKey = randomBytes(32).toString('base64')) {
    this.inner = new LocalDevKmsProvider({
      env: { NODE_ENV: 'test', FIELD_ENCRYPTION_LOCAL_KEY: masterKey },
    });
  }

  rejectNextUnwrap(err: Error): void {
    this.nextUnwrapError = err;
  }

  wrapKey(dataKey: Buffer): Promise<string> {
    this.wrapCalls += 1;
    return this.inner.wrapKey(dataKey);
  }

  unwrapKey(wrappedKey: string): Promise<Buffer> {
    this.unwrapCalls.push(wrappedKey);
    if (this.nextUnwrapError) {
      const err = this.nextUnwrapError;
      this.nextUnwrapError = undefined;
      return Promise.reject(err);
    }
    return this.inner.unwrapKey(wrappedKey);
  }
}

async function caught(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error('expected promise to reject');
}

describe('Field encryption backfill and verification', () => {
  const schema = 'field_encryption_backfill_test';
  let source: DataSource;
  let notes: Repository<Note>;
  let compositeNotes: Repository<CompositeNote>;
  let transformedNotes: Repository<TransformedTenantNote>;
  let store: TypeOrmTenantKeyStore;
  let kms: BackfillKmsSpy;
  let keys: TenantKeyService;
  let app: TestingModule;
  let subscriber: FieldEncryptionSubscriber;

  async function createApp(options: { cacheTtlMs?: number; customManifest?: FieldEncryptionManifest } = {}) {
    await app?.close();
    keys = new TenantKeyService({ kms, store, cacheTtlMs: options.cacheTtlMs ?? 60000 });

    @Global()
    @Module({ providers: [{ provide: DataSource, useValue: source }], exports: [DataSource] })
    class DatabaseModule {}

    app = await Test.createTestingModule({
      imports: [
        DatabaseModule,
        FieldEncryptionModule.forRoot({ manifest: options.customManifest ?? manifest, keys }),
      ],
    }).compile();
    subscriber = app.get(FieldEncryptionSubscriber);
  }

  async function insertRawNote(row: {
    id: string;
    tenantId: string | null;
    title?: string;
    privateText: string | null;
    privateText_bidx?: string | null;
  }): Promise<void> {
    await source.query(
      `INSERT INTO ${schema}.notes (id, tenant_id, title, private_text, private_text_bidx) VALUES ($1, $2, $3, $4, $5)`,
      [row.id, row.tenantId, row.title ?? row.id, row.privateText, row.privateText_bidx ?? null],
    );
  }

  async function readRawNote(id: string): Promise<Pick<Note, 'privateText' | 'privateText_bidx'>> {
    const [row] = await source.query(
      `SELECT private_text AS "privateText", private_text_bidx AS "privateText_bidx" FROM ${schema}.notes WHERE id = $1`,
      [id],
    );
    return row;
  }

  async function countKeyRows(kind: 'data' | 'index', tenantId: string): Promise<number> {
    const table = kind === 'data' ? 'organization_data_keys' : 'organization_index_keys';
    const [row] = await source.query(
      `SELECT COUNT(*)::int AS count FROM ${schema}.${table} WHERE tenant_id = $1`,
      [tenantId],
    );
    return row.count;
  }

  async function readKeyVersions(kind: 'data' | 'index', tenantId: string): Promise<number[]> {
    const table = kind === 'data' ? 'organization_data_keys' : 'organization_index_keys';
    const rows = await source.query(
      `SELECT key_version AS "keyVersion" FROM ${schema}.${table} WHERE tenant_id = $1 ORDER BY key_version ASC`,
      [tenantId],
    );
    return rows.map((r: { keyVersion: number }) => r.keyVersion);
  }

  beforeAll(async () => {
    const pg = await getPGliteInstance();
    await pg.exec(`CREATE SCHEMA ${schema}`);
    source = await new DataSource({
      type: 'postgres',
      driver: new PGliteDriver().driver,
      schema,
      installExtensions: false,
      uuidExtension: 'pgcrypto',
      entities: [NoteEntity, ProfileEntity, CompositeNoteEntity, TransformedTenantNoteEntity, ...TENANT_KEY_ENTITIES],
      synchronize: true,
    } as DataSourceOptions).initialize();
    notes = source.getRepository(NoteEntity);
    compositeNotes = source.getRepository(CompositeNoteEntity);
    transformedNotes = source.getRepository(TransformedTenantNoteEntity);
    store = new TypeOrmTenantKeyStore(source);
  });

  beforeEach(async () => {
    await source.query(
      `TRUNCATE TABLE ${schema}.notes, ${schema}.profiles, ${schema}.composite_notes, ${schema}.transformed_tenant_notes, ${schema}.organization_data_keys, ${schema}.organization_index_keys`,
    );
    kms = new BackfillKmsSpy();
    await createApp({ cacheTtlMs: 60000 });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await app?.close();
    app = undefined as unknown as TestingModule;
  });

  afterAll(async () => {
    await source?.destroy();
  });

  it('[168.1] encrypts plaintext rows and updates their blind indexes', async () => {
    await insertRawNote({ id: 'plain-1', tenantId: 'tenant-a', privateText: 'alpha' });
    await insertRawNote({ id: 'plain-2', tenantId: 'tenant-a', privateText: 'beta' });

    const result = await subscriber.backfillEntity('Note', { batchSize: 10 });
    expect(result).toEqual({ scanned: 2, updated: 2, batches: 1 });

    const raw1 = await readRawNote('plain-1');
    const raw2 = await readRawNote('plain-2');
    expect(raw1.privateText?.startsWith('v1:1:')).toBe(true);
    expect(raw1.privateText_bidx?.startsWith('b1:1:')).toBe(true);
    expect(raw2.privateText?.startsWith('v1:1:')).toBe(true);
    expect(raw2.privateText_bidx?.startsWith('b1:1:')).toBe(true);

    expect((await notes.findOneByOrFail({ id: 'plain-1' })).privateText).toBe('alpha');
    expect((await notes.findOneByOrFail({ id: 'plain-2' })).privateText).toBe('beta');

    const bidx = await subscriber.blindIndexFor('tenant-a', 'Note', 'privateText', 'alpha');
    const found = await notes.find({ where: { tenantId: 'tenant-a', privateText_bidx: bidx } });
    expect(found.map((row) => row.id)).toEqual(['plain-1']);
  });

  it('[168.2] replaces older envelopes with the current tenant key version even when cache is stale', async () => {
    await notes.save({ id: 'old-v1', tenantId: 'tenant-a', title: 'Old', privateText: 'first value' });
    await notes.save({ id: 'other-v1', tenantId: 'tenant-b', title: 'Other', privateText: 'tenant b value' });

    const separateKeys = new TenantKeyService({ kms, store, cacheTtlMs: 60000 });
    expect(await separateKeys.rotateTenantKey('tenant-a')).toEqual({ dataKeyVersion: 2, indexKeyVersion: 2 });

    // Confirm the backfill subscriber still holds cached version 1 for tenant-a.
    expect((await keys.getCurrentDataKey('tenant-a')).keyVersion).toBe(1);
    expect(await subscriber.verifyBackfill('Note')).toBe(1);

    const result = await subscriber.backfillEntity('Note', { batchSize: 10 });
    expect(result).toEqual({ scanned: 2, updated: 1, batches: 1 });

    const rawA = await readRawNote('old-v1');
    const rawB = await readRawNote('other-v1');
    expect(rawA.privateText?.startsWith('v1:2:')).toBe(true);
    expect(rawA.privateText_bidx?.startsWith('b1:2:')).toBe(true);
    expect((await notes.findOneByOrFail({ id: 'old-v1' })).privateText).toBe('first value');

    expect(rawB.privateText?.startsWith('v1:1:')).toBe(true);
    expect(rawB.privateText_bidx?.startsWith('b1:1:')).toBe(true);
    expect((await notes.findOneByOrFail({ id: 'other-v1' })).privateText).toBe('tenant b value');
  });

  it('[168.3] reports zero remaining rows after a complete backfill and documents cutover steps', async () => {
    await insertRawNote({ id: 'plain-1', tenantId: 'tenant-a', privateText: 'alpha' });
    await notes.save({ id: 'old-v1', tenantId: 'tenant-a', title: 'Old', privateText: 'beta' });

    await subscriber.rotateTenantKey('tenant-a');
    await subscriber.backfillEntity('Note', { batchSize: 10 });
    expect(await subscriber.verifyBackfill('Note')).toBe(0);

    const readme = readFileSync(join(__dirname, '..', '..', 'README.md'), 'utf8');
    expect(readme).toContain('backfillEntity');
    expect(readme).toContain('verifyBackfill');
    expect(readme).toMatch(/returns `0`|result `?0`?/i);
    expect(readme).toMatch(/format and (key )?version/i);
    expect(readme).toMatch(/legacy plaintext/i);
    expect(readme).toMatch(/cacheTtlMs/);
    expect(readme).toMatch(/soft-deleted/i);
  });

  it('[168.4] reports remaining rows after an interrupted backfill and resumes to zero', async () => {
    await createApp({ cacheTtlMs: 0 });
    await insertRawNote({ id: 'r1', tenantId: 'tenant-a', privateText: 'one' });
    await insertRawNote({ id: 'r2', tenantId: 'tenant-a', privateText: 'two' });
    await insertRawNote({ id: 'r3', tenantId: 'tenant-a', privateText: 'three' });
    await insertRawNote({ id: 'r4', tenantId: 'tenant-a', privateText: 'four' });

    // Batch 1 wraps new v1 keys without calling unwrapKey. Batch 2 calls unwrapKey for v1 keys.
    kms.rejectNextUnwrap(new FieldEncryptionError('temporary kms failure'));

    const err = await caught(subscriber.backfillEntity('Note', { batchSize: 2 }));
    expect(err).toBeInstanceOf(FieldEncryptionError);

    expect((await readRawNote('r1')).privateText?.startsWith('v1:1:')).toBe(true);
    expect((await readRawNote('r1')).privateText_bidx?.startsWith('b1:1:')).toBe(true);
    expect((await readRawNote('r2')).privateText?.startsWith('v1:1:')).toBe(true);
    expect((await readRawNote('r2')).privateText_bidx?.startsWith('b1:1:')).toBe(true);
    expect((await readRawNote('r3')).privateText).toBe('three');
    expect((await readRawNote('r4')).privateText).toBe('four');

    expect(await subscriber.verifyBackfill('Note')).toBe(2);

    const resumed = await subscriber.backfillEntity('Note', { batchSize: 2 });
    expect(resumed).toEqual({ scanned: 4, updated: 2, batches: 2 });
    expect(await subscriber.verifyBackfill('Note')).toBe(0);
  });

  it('[168.5] leaves current rows unchanged on a second backfill', async () => {
    await insertRawNote({ id: 'r1', tenantId: 'tenant-a', privateText: 'alpha' });
    await insertRawNote({ id: 'r2', tenantId: 'tenant-a', privateText: 'beta' });

    await subscriber.backfillEntity('Note', { batchSize: 10 });
    const firstR1 = await readRawNote('r1');
    const firstR2 = await readRawNote('r2');

    const second = await subscriber.backfillEntity('Note', { batchSize: 10 });
    expect(second).toEqual({ scanned: 2, updated: 0, batches: 1 });
    expect(await readRawNote('r1')).toEqual(firstR1);
    expect(await readRawNote('r2')).toEqual(firstR2);
  });

  it('[168.6] processes a final batch smaller than batchSize', async () => {
    for (const id of ['r1', 'r2', 'r3', 'r4', 'r5']) {
      await insertRawNote({ id, tenantId: 'tenant-a', privateText: `value-${id}` });
    }

    const result = await subscriber.backfillEntity('Note', { batchSize: 2 });
    expect(result).toEqual({ scanned: 5, updated: 5, batches: 3 });
    for (const id of ['r1', 'r2', 'r3', 'r4', 'r5']) {
      const raw = await readRawNote(id);
      expect(raw.privateText?.startsWith('v1:1:')).toBe(true);
      expect(raw.privateText_bidx?.startsWith('b1:1:')).toBe(true);
    }
    expect(await subscriber.verifyBackfill('Note')).toBe(0);
  });

  it('[168.7] rejects a row whose tenant cannot supply its recorded key version', async () => {
    await notes.save({ id: 'a-v1', tenantId: 'tenant-a', title: 'A', privateText: 'secret value' });
    const envelopeA = (await readRawNote('a-v1')).privateText as string;
    await insertRawNote({ id: 'foreign-v1', tenantId: 'tenant-b', privateText: envelopeA });

    const err = await caught(subscriber.backfillEntity('Note', { batchSize: 10 }));
    expect(err).toBeInstanceOf(FieldEncryptionError);
    expect((err as Error).message).toContain('key version not found');
    expect((err as Error).message).not.toContain('secret value');
    expect((err as Error).message).not.toContain('tenant-b');
    expect(await countKeyRows('data', 'tenant-b')).toBe(0);
    expect((await readRawNote('foreign-v1')).privateText).toBe(envelopeA);
  });

  it('[168.8] rejects a row encrypted with another tenant key of the same version', async () => {
    await notes.save({ id: 'a-v1', tenantId: 'tenant-a', title: 'A', privateText: 'secret value' });
    const envelopeA = (await readRawNote('a-v1')).privateText as string;

    await keys.getCurrentDataKey('tenant-c');
    await keys.getCurrentIndexKey('tenant-c');
    await insertRawNote({ id: 'tampered-c', tenantId: 'tenant-c', privateText: envelopeA });
    await subscriber.rotateTenantKey('tenant-c');

    const err = await caught(subscriber.backfillEntity('Note', { batchSize: 10 }));
    expect(err).toBeInstanceOf(FieldEncryptionError);
    expect((err as Error).message).toContain('authentication failed');
    expect((err as Error).message).not.toContain('secret value');
    expect((err as Error).message).not.toContain('tenant-c');
    expect((await readRawNote('tampered-c')).privateText).toBe(envelopeA);
  });

  it('[168.9] rejects an unregistered entity or invalid batchSize', async () => {
    const unknownBackfill = await caught(subscriber.backfillEntity('UnknownEntity', { batchSize: 10 }));
    expect(unknownBackfill).toBeInstanceOf(FieldEncryptionError);
    expect((unknownBackfill as Error).message).toContain('Unknown field encryption entity');

    const unknownVerify = await caught(subscriber.verifyBackfill('UnknownEntity'));
    expect(unknownVerify).toBeInstanceOf(FieldEncryptionError);
    expect((unknownVerify as Error).message).toContain('Unknown field encryption entity');

    for (const batchSize of [0, -1, 1.5, Number.NaN]) {
      const err = await caught(subscriber.backfillEntity('Note', { batchSize }));
      expect(err).toBeInstanceOf(FieldEncryptionError);
      expect((err as Error).message).toContain('batchSize must be a positive integer');
    }
  });

  it('[168.10] leaves null fields untouched and counts each remaining row once without creating keys', async () => {
    await source.query(
      `INSERT INTO ${schema}.profiles (id, tenant_id, email, email_bidx, phone, phone_bidx) VALUES ($1, $2, $3, $4, $5, $6)`,
      ['p-null', 'tenant-no-key', null, null, null, null],
    );
    await source.query(
      `INSERT INTO ${schema}.profiles (id, tenant_id, email, email_bidx, phone, phone_bidx) VALUES ($1, $2, $3, $4, $5, $6)`,
      ['p-both', 'tenant-no-key', 'a@example.com', null, '555-0100', null],
    );

    expect(await subscriber.verifyBackfill('Profile')).toBe(1);
    expect(await countKeyRows('data', 'tenant-no-key')).toBe(0);
    expect(await countKeyRows('index', 'tenant-no-key')).toBe(0);

    const result = await subscriber.backfillEntity('Profile', { batchSize: 10 });
    expect(result).toEqual({ scanned: 2, updated: 1, batches: 1 });

    const [nullRow] = await source.query(
      `SELECT email, phone FROM ${schema}.profiles WHERE id = 'p-null'`,
    );
    expect(nullRow).toEqual({ email: null, phone: null });
    expect(await subscriber.verifyBackfill('Profile')).toBe(0);
  });

  it('[168.11] refreshes a missing or outdated blind index on a current envelope', async () => {
    await notes.save({ id: 'missing-bidx', tenantId: 'tenant-a', title: 'Missing', privateText: 'index me' });
    const recordedEnvelope = (await readRawNote('missing-bidx')).privateText as string;
    await source.query(`UPDATE ${schema}.notes SET private_text_bidx = NULL WHERE id = 'missing-bidx'`);

    expect(await subscriber.verifyBackfill('Note')).toBe(1);
    const result = await subscriber.backfillEntity('Note', { batchSize: 10 });
    expect(result).toEqual({ scanned: 1, updated: 1, batches: 1 });

    const raw = await readRawNote('missing-bidx');
    expect(raw.privateText).toBe(recordedEnvelope);
    expect(raw.privateText_bidx?.startsWith('b1:1:')).toBe(true);
    expect(await subscriber.verifyBackfill('Note')).toBe(0);
  });

  it('[168.12] rejects a malformed v1 envelope instead of encrypting it as plaintext', async () => {
    await insertRawNote({ id: 'damaged', tenantId: 'tenant-a', privateText: 'v1:1:bad:bad:bad' });

    expect(await subscriber.verifyBackfill('Note')).toBe(1);
    const err = await caught(subscriber.backfillEntity('Note', { batchSize: 10 }));
    expect(err).toBeInstanceOf(FieldEncryptionError);
    expect((err as Error).message).toContain('malformed envelope');
    expect((err as Error).message).not.toContain('v1:1:bad:bad:bad');
    expect((await readRawNote('damaged')).privateText).toBe('v1:1:bad:bad:bad');
  });

  it('[168.13] preserves concurrent updates and rolls back a failed batch write', async () => {
    await insertRawNote({ id: 'race', tenantId: 'tenant-a', privateText: 'old text' });

    const realTransaction = source.transaction.bind(source);
    jest.spyOn(source, 'transaction').mockImplementationOnce(async (cb: Parameters<DataSource['transaction']>[0]) => {
      await notes.save({ id: 'race', tenantId: 'tenant-a', title: 'Race', privateText: 'new text' });
      return realTransaction(cb as never);
    });

    const raceResult = await subscriber.backfillEntity('Note', { batchSize: 10 });
    expect(raceResult).toEqual({ scanned: 1, updated: 0, batches: 1 });
    expect((await notes.findOneByOrFail({ id: 'race' })).privateText).toBe('new text');

    await source.query(`DELETE FROM ${schema}.notes WHERE id = 'race'`);
    await insertRawNote({ id: 'tx-1', tenantId: 'tenant-a', privateText: 'one' });
    await insertRawNote({ id: 'tx-2', tenantId: 'tenant-a', privateText: 'two' });

    const dbError = new Error('simulated second update failure');
    jest.spyOn(source, 'transaction').mockImplementationOnce(async (cb: Parameters<DataSource['transaction']>[0]) => {
      return realTransaction(async (manager) => {
        let executeCalls = 0;
        const wrappedManager = Object.create(manager);
        wrappedManager.createQueryBuilder = (...args: Parameters<typeof manager.createQueryBuilder>) => {
          const qb = manager.createQueryBuilder(...args);
          const realUpdate = qb.update.bind(qb);
          qb.update = ((...updateArgs: Parameters<typeof qb.update>) => {
            const updateQb = realUpdate(...updateArgs);
            const realExecute = updateQb.execute.bind(updateQb);
            updateQb.execute = () => {
              executeCalls += 1;
              if (executeCalls === 2) return Promise.reject(dbError);
              return realExecute();
            };
            return updateQb;
          }) as typeof qb.update;
          return qb;
        };
        return (cb as unknown as (m: typeof manager) => Promise<unknown>)(wrappedManager);
      });
    });

    const err = await caught(subscriber.backfillEntity('Note', { batchSize: 2 }));
    expect(err).toBe(dbError);
    expect((await readRawNote('tx-1')).privateText).toBe('one');
    expect((await readRawNote('tx-2')).privateText).toBe('two');
  });

  it('[168.14] paginates composite primary keys with mapped columns and includes soft-deleted rows', async () => {
    await source.query(
      `INSERT INTO ${schema}.composite_notes (group_code, item_seq, tenant_id, private_text, private_text_bidx, deleted_at)
       VALUES ('g1', 1, 'tenant-a', 'first', NULL, NULL),
              ('g1', 2, 'tenant-a', 'deleted-value', NULL, NOW()),
              ('g2', 1, 'tenant-a', 'third', NULL, NULL)`,
    );

    expect(await subscriber.verifyBackfill('CompositeNote')).toBe(3);
    const result = await subscriber.backfillEntity('CompositeNote', { batchSize: 2 });
    expect(result).toEqual({ scanned: 3, updated: 3, batches: 2 });

    const [deletedRow] = await source.query(
      `SELECT private_text AS "privateText", private_text_bidx AS "privateText_bidx"
       FROM ${schema}.composite_notes WHERE group_code = 'g1' AND item_seq = 2`,
    );
    expect(deletedRow.privateText.startsWith('v1:1:')).toBe(true);
    expect(deletedRow.privateText_bidx.startsWith('b1:1:')).toBe(true);
    expect((await compositeNotes.findOneOrFail({ where: { groupId: 'g1', itemId: 2 }, withDeleted: true })).privateText).toBe(
      'deleted-value',
    );
    expect(await subscriber.verifyBackfill('CompositeNote')).toBe(0);
  });

  it('[168.15] creates a missing index key only after authenticating an encrypted row', async () => {
    const tenantAData = await keys.getCurrentDataKey('tenant-a');
    await keys.getCurrentDataKey('tenant-b');
    const envelope = encryptValue('secret value', tenantAData.key, tenantAData.keyVersion);

    await insertRawNote({ id: 'bad-auth', tenantId: 'tenant-b', privateText: envelope });
    const err = await caught(subscriber.backfillEntity('Note', { batchSize: 10 }));
    expect(err).toBeInstanceOf(FieldEncryptionError);
    expect((err as Error).message).toContain('authentication failed');
    expect(await countKeyRows('index', 'tenant-b')).toBe(0);

    await source.query(`DELETE FROM ${schema}.notes WHERE id = 'bad-auth'`);
    await insertRawNote({ id: 'no-index-key', tenantId: 'tenant-a', privateText: envelope });
    const result = await subscriber.backfillEntity('Note', { batchSize: 10 });
    expect(result).toEqual({ scanned: 1, updated: 1, batches: 1 });
    expect(await readKeyVersions('index', 'tenant-a')).toEqual([1]);
    expect((await readRawNote('no-index-key')).privateText_bidx?.startsWith('b1:1:')).toBe(true);
  });

  it('applies tenant column transformers when deriving tenantId and keeps raw values in SQL guards', async () => {
    await source.query(
      `INSERT INTO ${schema}.transformed_tenant_notes (id, tenant_code, private_text) VALUES ('t1', 'inner:outer:tenant-a', 'secret')`,
    );

    const result = await subscriber.backfillEntity('TransformedTenantNote', { batchSize: 10 });
    expect(result).toEqual({ scanned: 1, updated: 1, batches: 1 });
    expect((await transformedNotes.findOneByOrFail({ id: 't1' })).privateText).toBe('secret');
    expect(await countKeyRows('data', 'tenant-a')).toBe(1);
    expect(await countKeyRows('data', 'inner:outer:tenant-a')).toBe(0);
    expect(await subscriber.verifyBackfill('TransformedTenantNote')).toBe(0);
  });

  it('handles empty tables, malformed blind indexes, zeroed key buffers, and silent logging', async () => {
    const methods = ['log', 'info', 'warn', 'error', 'debug'] as const;
    const spies = methods.map((m) => jest.spyOn(console, m).mockImplementation(() => undefined));
    try {
      expect(await subscriber.backfillEntity('Note', { batchSize: 10 })).toEqual({ scanned: 0, updated: 0, batches: 0 });
      expect(await subscriber.verifyBackfill('Note')).toBe(0);

      await notes.save({ id: 'bad-bidx', tenantId: 'tenant-a', title: 'Bad bidx', privateText: 'index me' });
      const recordedEnvelope = (await readRawNote('bad-bidx')).privateText as string;
      const upperBidx = `b1:1:${'A'.repeat(64)}`;
      await source.query(`UPDATE ${schema}.notes SET private_text_bidx = $1 WHERE id = 'bad-bidx'`, [upperBidx]);
      expect(await subscriber.verifyBackfill('Note')).toBe(1);

      const capturedBuffers: Buffer[] = [];
      const realGetDataKey = keys.getDataKey.bind(keys);
      const realGetIndexKey = keys.getIndexKey.bind(keys);
      jest.spyOn(keys, 'getDataKey').mockImplementation(async (tenantId, version) => {
        const buf = await realGetDataKey(tenantId, version);
        capturedBuffers.push(buf);
        return buf;
      });
      jest.spyOn(keys, 'getIndexKey').mockImplementation(async (tenantId, version) => {
        const buf = await realGetIndexKey(tenantId, version);
        capturedBuffers.push(buf);
        return buf;
      });

      const result = await subscriber.backfillEntity('Note', { batchSize: 10 });
      expect(result).toEqual({ scanned: 1, updated: 1, batches: 1 });
      const refreshed = await readRawNote('bad-bidx');
      expect(refreshed.privateText).toBe(recordedEnvelope);
      expect(refreshed.privateText_bidx).toMatch(/^b1:1:[0-9a-f]{64}$/);
      expect(capturedBuffers.length).toBeGreaterThanOrEqual(2);
      for (const buf of capturedBuffers) {
        expect(buf.every((byte) => byte === 0)).toBe(true);
      }
      expect(await subscriber.verifyBackfill('Note')).toBe(0);

      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it('rejects missing tenant IDs on non-null rows, non-string values, and entities without a primary key', async () => {
    await insertRawNote({ id: 'no-tenant', tenantId: null, privateText: 'orphan' });
    const missingTenant = await caught(subscriber.backfillEntity('Note', { batchSize: 10 }));
    expect(missingTenant).toBeInstanceOf(FieldEncryptionError);
    expect((missingTenant as Error).message).toContain('Field encryption requires a tenant ID on the entity');

    const missingTenantVerify = await caught(subscriber.verifyBackfill('Note'));
    expect(missingTenantVerify).toBeInstanceOf(FieldEncryptionError);
    expect((missingTenantVerify as Error).message).toContain('Field encryption requires a tenant ID on the entity');

    // Treat a non-5-part v1: string as legacy plaintext rather than a malformed envelope.
    await source.query(`DELETE FROM ${schema}.notes WHERE id = 'no-tenant'`);
    await insertRawNote({ id: 'short-v1', tenantId: 'tenant-a', privateText: 'v1:legacy' });
    expect(await subscriber.verifyBackfill('Note')).toBe(1);
    expect(await subscriber.backfillEntity('Note', { batchSize: 10 })).toEqual({ scanned: 1, updated: 1, batches: 1 });
    expect((await notes.findOneByOrFail({ id: 'short-v1' })).privateText).toBe('v1:legacy');

    const noteMetadata = source.getMetadata('Note');
    const originalPrimaryColumns = noteMetadata.primaryColumns;
    noteMetadata.primaryColumns = [];
    try {
      const noPkBackfill = await caught(subscriber.backfillEntity('Note', { batchSize: 10 }));
      expect(noPkBackfill).toBeInstanceOf(FieldEncryptionError);
      expect((noPkBackfill as Error).message).toContain('Field encryption backfill requires a primary key');
      const noPkVerify = await caught(subscriber.verifyBackfill('Note'));
      expect(noPkVerify).toBeInstanceOf(FieldEncryptionError);
      expect((noPkVerify as Error).message).toContain('Field encryption backfill requires a primary key');
    } finally {
      noteMetadata.primaryColumns = originalPrimaryColumns;
    }

    // Verify non-string raw value rejection (e.g. from a corrupt driver response).
    const realGetRawMany = source.getRepository(NoteEntity).createQueryBuilder('entity').constructor.prototype.getRawMany;
    const rawSpy = jest.spyOn(source.getRepository(NoteEntity).createQueryBuilder('entity').constructor.prototype, 'getRawMany');
    rawSpy.mockResolvedValueOnce([{ pk_0: 'num-1', tenant: 'tenant-a', field_0: 42, bidx_0: null }]);
    const nonStringErr = await caught(subscriber.backfillEntity('Note', { batchSize: 10 }));
    expect(nonStringErr).toBeInstanceOf(FieldEncryptionError);
    expect((nonStringErr as Error).message).toContain('An encrypted field must contain a string or null');

    rawSpy.mockResolvedValueOnce([{ pk_0: 'num-1', tenant: 'tenant-a', field_0: 42, bidx_0: null }]);
    const nonStringVerifyErr = await caught(subscriber.verifyBackfill('Note'));
    expect(nonStringVerifyErr).toBeInstanceOf(FieldEncryptionError);
    expect((nonStringVerifyErr as Error).message).toContain('An encrypted field must contain a string or null');
    expect(realGetRawMany).toBeDefined();
  });
});
