import { Global, Module } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { randomBytes } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { DataSource, DataSourceOptions, EntitySchema, In, Repository } from 'typeorm';
import { getPGliteInstance, PGliteDriver } from 'typeorm-pglite';
import {
  decryptValue,
  encryptValue,
  FieldEncryptionError,
  FieldEncryptionManifest,
  isEncrypted,
  KmsProvider,
  LocalDevKmsProvider,
  TenantKeyService,
} from '../index';
import { FieldEncryptionModule } from '../nestjs';
import {
  FieldEncryptionSubscriber,
  OrganizationIndexKey,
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

const NoteEntity = new EntitySchema<Note>({
  name: 'Note',
  tableName: 'notes',
  columns: {
    id: { type: 'text', primary: true },
    tenantId: { type: 'text', name: 'tenant_id' },
    title: { type: 'text' },
    privateText: { type: 'text', nullable: true, name: 'private_text' },
    privateText_bidx: { type: 'text', nullable: true, name: 'private_text_bidx' },
  },
});

const manifest = {
  Note: { tenantColumn: 'tenantId', fields: [{ field: 'privateText', blindIndex: true }] },
} satisfies FieldEncryptionManifest;

describe('Field encryption module with TypeORM', () => {
  let source: DataSource;
  let app: TestingModule;
  let notes: Repository<Note>;
  let subscriber: FieldEncryptionSubscriber;
  const schema = 'field_encryption_test';

  async function readStored(id: string): Promise<Pick<Note, 'privateText' | 'privateText_bidx'>> {
    const [row] = await source.query(
      'SELECT private_text AS "privateText", private_text_bidx AS "privateText_bidx" FROM field_encryption_test.notes WHERE id = $1',
      [id],
    );
    return row;
  }

  beforeAll(async () => {
    const pg = await getPGliteInstance();
    await pg.exec('CREATE SCHEMA field_encryption_test');
    source = await new DataSource({
      type: 'postgres',
      driver: new PGliteDriver().driver,
      schema,
      installExtensions: false,
      uuidExtension: 'pgcrypto',
      entities: [NoteEntity, ...TENANT_KEY_ENTITIES],
      synchronize: true,
    } as DataSourceOptions).initialize();
    notes = source.getRepository(NoteEntity);

    await notes.insert({ id: 'legacy', tenantId: 'tenant-a', title: 'Legacy', privateText: 'legacy text' });
    @Global()
    @Module({ providers: [{ provide: DataSource, useValue: source }], exports: [DataSource] })
    class DatabaseModule {}

    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      NODE_ENV: 'test',
      FIELD_ENCRYPTION_KMS_PROVIDER: 'local',
      FIELD_ENCRYPTION_LOCAL_KEY: randomBytes(32).toString('base64'),
    });
    try {
      app = await Test.createTestingModule({
        imports: [DatabaseModule, FieldEncryptionModule.forRoot({ manifest })],
      }).compile();
    } finally {
      env.restore();
    }
    subscriber = app.get(FieldEncryptionSubscriber);
  });

  afterAll(async () => {
    await app?.close();
    await source?.destroy();
  });

  it('stores an envelope and returns plaintext from save and load', async () => {
    const saved = await notes.save({
      id: 'create', tenantId: 'tenant-a', title: 'New note', privateText: 'private text',
    });
    expect(saved.privateText).toBe('private text');
    expect(isEncrypted((await readStored(saved.id)).privateText)).toBe(true);
    const loaded = await notes.findOneByOrFail({ id: saved.id });
    expect(loaded.privateText).toBe('private text');
  });

  it('uses the tenant index for exact match and refreshes it after save', async () => {
    await notes.save([
      { id: 'index-a', tenantId: 'tenant-a', title: 'A', privateText: 'shared text' },
      { id: 'index-b', tenantId: 'tenant-b', title: 'B', privateText: 'shared text' },
    ]);
    const indexA = await subscriber.blindIndexFor('tenant-a', 'Note', 'privateText', 'shared text');
    const indexB = await subscriber.blindIndexFor('tenant-b', 'Note', 'privateText', 'shared text');
    expect(indexA === indexB).toBe(false);
    const row = await notes.findOneByOrFail({ tenantId: 'tenant-a', privateText_bidx: indexA });
    expect(row.id).toBe('index-a');
    expect((await readStored('index-b')).privateText_bidx === indexB).toBe(true);

    row.privateText = 'new text';
    await notes.save(row);
    const nextIndex = await subscriber.blindIndexFor('tenant-a', 'Note', 'privateText', 'new text');
    expect(row.privateText).toBe('new text');
    expect((await readStored(row.id)).privateText_bidx === nextIndex).toBe(true);
    expect((await notes.findOneByOrFail({ id: row.id })).privateText).toBe('new text');
  });

  it('preserves encrypted storage when an unrelated column changes', async () => {
    const saved = await notes.save({ id: 'title', tenantId: 'tenant-a', title: 'Before', privateText: 'unchanged' });
    const before = await readStored(saved.id);
    saved.title = 'After';
    await notes.save(saved);
    const after = await readStored(saved.id);
    expect(after.privateText === before.privateText).toBe(true);
    expect(after.privateText_bidx === before.privateText_bidx).toBe(true);
    expect((await notes.findOneByOrFail({ id: saved.id })).title).toBe('After');
  });

  it('rejects ordinary writes without a tenant on the entity', async () => {
    await expect(notes.save({
      id: 'missing', title: 'Missing tenant', privateText: 'private text',
    })).rejects.toThrow('requires a tenant ID on the entity');
    await expect(notes.insert({
      id: 'missing', title: 'Missing tenant', privateText: 'private text',
    })).rejects.toThrow('requires a tenant ID on the entity');

    const row = await notes.save({ id: 'missing-update', tenantId: 'tenant-a', title: 'Before', privateText: 'unchanged' });
    await expect(notes.save({ id: row.id, title: 'After' })).rejects.toThrow('requires a tenant ID on the entity');
    await expect(notes.update({ id: row.id }, { title: 'After' })).rejects.toThrow('Use save to update');
    expect((await notes.findOneByOrFail({ id: row.id })).title).toBe('Before');
    expect(await notes.findOneBy({ id: 'missing' })).toBeNull();
  });

  it('restores the input after a database error so the caller can retry a save', async () => {
    const row = notes.create({ id: 'retry', tenantId: 'tenant-a', privateText: 'retry text' });
    await expect(notes.save(row)).rejects.toMatchObject({ code: '23502' });
    expect(row.privateText).toBe('retry text');
    row.title = 'Valid title';
    await notes.save(row);
    expect((await notes.findOneByOrFail({ id: row.id })).privateText).toBe('retry text');
  });

  it('loads legacy text and retains null fields', async () => {
    expect((await notes.findOneByOrFail({ id: 'legacy' })).privateText).toBe('legacy text');
    const row = await notes.save({ id: 'nullable', tenantId: 'tenant-a', title: 'Null', privateText: null });
    expect((await notes.findOneByOrFail({ id: row.id })).privateText).toBeNull();
    expect(await readStored(row.id)).toEqual({ privateText: null, privateText_bidx: null });
  });
});

class IntegrationKmsSpy implements KmsProvider {
  readonly inner = new LocalDevKmsProvider({
    env: { NODE_ENV: 'test', FIELD_ENCRYPTION_LOCAL_KEY: randomBytes(32).toString('base64') },
  });
  unwrapCalls: string[] = [];

  wrapKey(dataKey: Buffer): Promise<string> {
    return this.inner.wrapKey(dataKey);
  }

  unwrapKey(wrappedKey: string): Promise<Buffer> {
    this.unwrapCalls.push(wrappedKey);
    return this.inner.unwrapKey(wrappedKey);
  }
}

describe('Field encryption key rotation with TypeORM', () => {
  let source: DataSource;
  let notes: Repository<Note>;
  let app: TestingModule;
  let subscriber: FieldEncryptionSubscriber;
  let keys: TenantKeyService;
  let kms: IntegrationKmsSpy;
  let store: TypeOrmTenantKeyStore;
  const schema = 'field_encryption_rotation_test';

  async function readStored(id: string): Promise<Pick<Note, 'privateText' | 'privateText_bidx'>> {
    const [row] = await source.query(
      'SELECT private_text AS "privateText", private_text_bidx AS "privateText_bidx" FROM field_encryption_rotation_test.notes WHERE id = $1',
      [id],
    );
    return row;
  }

  async function readKeyVersions(table: 'organization_data_keys' | 'organization_index_keys', tenantId: string): Promise<number[]> {
    const rows = await source.query(
      `SELECT key_version AS "keyVersion" FROM field_encryption_rotation_test.${table} WHERE tenant_id = $1 ORDER BY key_version ASC`,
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
      entities: [NoteEntity, ...TENANT_KEY_ENTITIES],
      synchronize: true,
    } as DataSourceOptions).initialize();
    notes = source.getRepository(NoteEntity);
  });

  beforeEach(async () => {
    await source.query(`TRUNCATE TABLE ${schema}.notes, ${schema}.organization_data_keys, ${schema}.organization_index_keys`);
    kms = new IntegrationKmsSpy();
    store = new TypeOrmTenantKeyStore(source);
    keys = new TenantKeyService({ kms, store, cacheTtlMs: 60000 });

    @Global()
    @Module({ providers: [{ provide: DataSource, useValue: source }], exports: [DataSource] })
    class DatabaseModule {}

    app = await Test.createTestingModule({
      imports: [DatabaseModule, FieldEncryptionModule.forRoot({ manifest, keys })],
    }).compile();
    subscriber = app.get(FieldEncryptionSubscriber);
  });

  afterEach(async () => {
    await app?.close();
  });

  afterAll(async () => {
    await source?.destroy();
  });

  it('[167.1] writes an encrypted field with the new key version after rotation', async () => {
    await notes.save({ id: 'before', tenantId: 'tenant-a', title: 'Before', privateText: 'first value' });
    const rotated = await subscriber.rotateTenantKey('tenant-a');
    expect(rotated).toEqual({ dataKeyVersion: 2, indexKeyVersion: 2 });

    await notes.save({ id: 'after', tenantId: 'tenant-a', title: 'After', privateText: 'second value' });
    const stored = await readStored('after');
    expect(stored.privateText?.startsWith('v1:2:')).toBe(true);
    expect(stored.privateText_bidx?.startsWith('b1:2:')).toBe(true);
    expect((await notes.findOneByOrFail({ id: 'after' })).privateText).toBe('second value');
  });

  it('[167.2] reads an encrypted field written before rotation', async () => {
    await notes.save({ id: 'legacy-v1', tenantId: 'tenant-a', title: 'Legacy', privateText: 'before rotation' });
    await subscriber.rotateTenantKey('tenant-a');
    await notes.save({ id: 'after-v2', tenantId: 'tenant-a', title: 'After', privateText: 'after rotation' });

    expect((await notes.findOneByOrFail({ id: 'legacy-v1' })).privateText).toBe('before rotation');
    expect((await readStored('legacy-v1')).privateText?.startsWith('v1:1:')).toBe(true);
    expect((await notes.findOneByOrFail({ id: 'after-v2' })).privateText).toBe('after rotation');
  });

  it('[167.4] finds matching rows under the current and previous index key versions', async () => {
    await notes.save({ id: 'v1-row', tenantId: 'tenant-a', title: 'V1', privateText: 'shared text' });
    await subscriber.rotateTenantKey('tenant-a');
    await notes.save({ id: 'v2-row', tenantId: 'tenant-a', title: 'V2', privateText: 'shared text' });

    const indexesV2 = await subscriber.blindIndexesFor('tenant-a', 'Note', 'privateText', 'shared text');
    expect(indexesV2).toHaveLength(2);
    expect(indexesV2[0].startsWith('b1:2:')).toBe(true);
    expect(indexesV2[1].startsWith('b1:1:')).toBe(true);
    const matchesV2 = await notes.find({ where: { tenantId: 'tenant-a', privateText_bidx: In(indexesV2) } });
    expect(matchesV2.map((r) => r.id).sort()).toEqual(['v1-row', 'v2-row']);

    await subscriber.rotateTenantKey('tenant-a');
    await notes.save({ id: 'v3-row', tenantId: 'tenant-a', title: 'V3', privateText: 'shared text' });

    const indexesV3 = await subscriber.blindIndexesFor('tenant-a', 'Note', 'privateText', 'shared text');
    expect(indexesV3).toHaveLength(2);
    expect(indexesV3[0].startsWith('b1:3:')).toBe(true);
    expect(indexesV3[1].startsWith('b1:2:')).toBe(true);
    const matchesV3 = await notes.find({ where: { tenantId: 'tenant-a', privateText_bidx: In(indexesV3) } });
    expect(matchesV3.map((r) => r.id).sort()).toEqual(['v2-row', 'v3-row']);
  });

  it('[167.6] rejects an old key version requested through a different tenant on Postgres', async () => {
    const tenantADataV1 = randomBytes(32);
    const tenantBWrappedDataV2 = await kms.wrapKey(randomBytes(32));
    const tenantBWrappedIndexV2 = await kms.wrapKey(randomBytes(32));
    await store.insert('data', { tenantId: 'tenant-a', keyVersion: 1, wrappedKey: await kms.wrapKey(tenantADataV1) });
    await store.insert('index', { tenantId: 'tenant-a', keyVersion: 1, wrappedKey: await kms.wrapKey(randomBytes(32)) });
    await store.insert('data', { tenantId: 'tenant-a', keyVersion: 2, wrappedKey: await kms.wrapKey(randomBytes(32)) });
    await store.insert('index', { tenantId: 'tenant-a', keyVersion: 2, wrappedKey: await kms.wrapKey(randomBytes(32)) });
    await store.insert('data', { tenantId: 'tenant-b', keyVersion: 2, wrappedKey: tenantBWrappedDataV2 });
    await store.insert('index', { tenantId: 'tenant-b', keyVersion: 2, wrappedKey: tenantBWrappedIndexV2 });

    await keys.getDataKey('tenant-a', 1);
    await keys.getIndexKey('tenant-a', 1);
    await expect(keys.getDataKey('tenant-b', 1)).rejects.toThrow('key version not found');
    await expect(keys.getIndexKey('tenant-b', 1)).rejects.toThrow('key version not found');
    expect(kms.unwrapCalls.filter((w) => w === tenantBWrappedDataV2 || w === tenantBWrappedIndexV2)).toHaveLength(0);

    await store.insert('data', { tenantId: 'tenant-c', keyVersion: 1, wrappedKey: await kms.wrapKey(randomBytes(32)) });
    const envelope = encryptValue('secret value', tenantADataV1, 1);
    const tenantCKey = await keys.getDataKey('tenant-c', 1);
    let caught: unknown;
    try {
      decryptValue(envelope, tenantCKey);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(FieldEncryptionError);
    expect((caught as Error).message).toContain('authentication failed');
    expect((caught as Error).message).not.toContain('secret value');
  });

  it('[167.8] leaves both key versions unchanged when storing a rotated pair fails', async () => {
    await keys.getCurrentDataKey('tenant-a');
    await keys.getCurrentIndexKey('tenant-a');

    const dbError = new Error('simulated second insert failure');
    const failingSource = {
      getRepository: source.getRepository.bind(source),
      transaction: (cb: (manager: DataSource['manager']) => Promise<unknown>) =>
        source.transaction(async (manager) => {
          const wrappedManager = {
            getRepository(entity: unknown) {
              const repo = manager.getRepository(entity as typeof OrganizationIndexKey);
              if (entity === OrganizationIndexKey) {
                return {
                  insert: async () => {
                    throw dbError;
                  },
                };
              }
              return repo;
            },
          };
          return cb(wrappedManager as unknown as DataSource['manager']);
        }),
    } as unknown as DataSource;

    const failingKeys = new TenantKeyService({
      kms,
      store: new TypeOrmTenantKeyStore(failingSource),
      cacheTtlMs: 60000,
    });
    await failingKeys.getCurrentDataKey('tenant-a');
    await failingKeys.getCurrentIndexKey('tenant-a');

    await expect(failingKeys.rotateTenantKey('tenant-a')).rejects.toBe(dbError);
    expect(await readKeyVersions('organization_data_keys', 'tenant-a')).toEqual([1]);
    expect(await readKeyVersions('organization_index_keys', 'tenant-a')).toEqual([1]);
    expect((await failingKeys.getCurrentDataKey('tenant-a')).keyVersion).toBe(1);
    expect((await failingKeys.getCurrentIndexKey('tenant-a')).keyVersion).toBe(1);
  });

  it('[167.10] rejects lookup for a field without a blind index and non-string lookup values', async () => {
    const lookupSpy = jest.spyOn(keys, 'getLookupIndexKeys');
    await expect(subscriber.rotateTenantKey('')).rejects.toThrow('tenant id must be a non-empty string');
    await expect(subscriber.blindIndexesFor('tenant-a', 'Note', 'title', 'hello')).rejects.toThrow(
      'The field has no configured blind index',
    );
    await expect(
      subscriber.blindIndexesFor('tenant-a', 'Note', 'privateText', 123 as unknown as string),
    ).rejects.toThrow('value must be a string');
    expect(lookupSpy).not.toHaveBeenCalled();
  });
});

interface BackfillNote {
  id: string;
  tenantId: string | null;
  title: string;
  privateText: string | null;
  privateText_bidx: string | null;
}

interface BackfillProfile {
  id: string;
  tenantId: string;
  email: string | null;
  email_bidx: string | null;
  phone: string | null;
  phone_bidx: string | null;
}

interface BackfillCompositeNote {
  groupId: string;
  itemId: number;
  tenantId: string;
  privateText: string | null;
  privateText_bidx: string | null;
  deletedAt: Date | null;
}

interface BackfillPrefixedTenantNote {
  id: string;
  tenantId: string;
  privateText: string | null;
  privateText_bidx: string | null;
}

interface BackfillSecretNote {
  id: string;
  tenantId: string;
  privateText: string | null;
}

interface BackfillTimedNote {
  createdAt: Date | string;
  tenantId: string;
  privateText: string | null;
  privateText_bidx: string | null;
}

interface BackfillArrayTransformNote {
  id: string;
  tenantId: string;
  privateText: string | null;
}

class BackfillEmbeddedDetails {
  label = 'default-label';
  secret: string | null = null;
  secret_bidx: string | null = null;
}

interface BackfillEmbeddedNote {
  id: string;
  tenantId: string;
  details: BackfillEmbeddedDetails;
}

const BackfillNoteEntity = new EntitySchema<BackfillNote>({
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

const BackfillProfileEntity = new EntitySchema<BackfillProfile>({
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

const BackfillCompositeNoteEntity = new EntitySchema<BackfillCompositeNote>({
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

const BackfillPrefixedTenantNoteEntity = new EntitySchema<BackfillPrefixedTenantNote>({
  name: 'PrefixedNote',
  tableName: 'prefixed_notes',
  columns: {
    id: { type: 'text', primary: true },
    tenantId: {
      type: 'text',
      name: 'tenant_id',
      transformer: {
        to: (value: string | null) => (typeof value === 'string' ? `org:${value}` : value),
        from: (value: string | null) => (typeof value === 'string' ? value.replace(/^org:/, '') : value),
      },
    },
    privateText: { type: 'text', nullable: true, name: 'private_text' },
    privateText_bidx: { type: 'text', nullable: true, name: 'private_text_bidx' },
  },
});

const BackfillSecretNoteEntity = new EntitySchema<BackfillSecretNote>({
  name: 'SecretNote',
  tableName: 'secret_notes',
  columns: {
    id: { type: 'text', primary: true },
    tenantId: { type: 'text', name: 'tenant_id' },
    privateText: { type: 'text', nullable: true, name: 'private_text' },
  },
});

const BackfillTimedNoteEntity = new EntitySchema<BackfillTimedNote>({
  name: 'TimedNote',
  schema: 'my.schema',
  tableName: 'note.v1"x',
  synchronize: false,
  columns: {
    createdAt: { type: 'timestamptz', primary: true, name: 'created_at' },
    tenantId: { type: 'text', name: 'tenant_id' },
    privateText: { type: 'text', nullable: true, name: 'private_text' },
    privateText_bidx: { type: 'text', nullable: true, name: 'private_text_bidx' },
  },
});

const BackfillArrayTransformNoteEntity = new EntitySchema<BackfillArrayTransformNote>({
  name: 'ArrayTransformNote',
  tableName: 'array_transform_notes',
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

const BackfillEmbeddedDetailsSchema = new EntitySchema<BackfillEmbeddedDetails>({
  name: 'BackfillEmbeddedDetails',
  target: BackfillEmbeddedDetails,
  columns: {
    label: { type: 'text' },
    secret: { type: 'text', nullable: true },
    secret_bidx: { type: 'text', nullable: true },
  },
});

const BackfillEmbeddedNoteEntity = new EntitySchema<BackfillEmbeddedNote>({
  name: 'EmbeddedNote',
  tableName: 'embedded_notes',
  columns: {
    id: { type: 'text', primary: true },
    tenantId: { type: 'text', name: 'tenant_id' },
  },
  embeddeds: {
    details: { schema: BackfillEmbeddedDetailsSchema, prefix: 'details_' },
  },
});

const backfillManifest = {
  Note: { tenantColumn: 'tenantId', fields: [{ field: 'privateText', blindIndex: true }] },
  Profile: {
    tenantColumn: 'tenantId',
    fields: [
      { field: 'email', blindIndex: true },
      { field: 'phone', blindIndex: true },
    ],
  },
  CompositeNote: { tenantColumn: 'tenantId', fields: [{ field: 'privateText', blindIndex: true }] },
  PrefixedNote: { tenantColumn: 'tenantId', fields: [{ field: 'privateText', blindIndex: true }] },
  SecretNote: { tenantColumn: 'tenantId', fields: [{ field: 'privateText' }] },
  TimedNote: { tenantColumn: 'tenantId', fields: [{ field: 'privateText', blindIndex: true }] },
  ArrayTransformNote: { tenantColumn: 'tenantId', fields: [{ field: 'privateText' }] },
  EmbeddedNote: { tenantColumn: 'tenantId', fields: [{ field: 'secret', blindIndex: true }] },
} satisfies FieldEncryptionManifest;

class BackfillKmsSpy implements KmsProvider {
  readonly inner = new LocalDevKmsProvider({
    env: { NODE_ENV: 'test', FIELD_ENCRYPTION_LOCAL_KEY: randomBytes(32).toString('base64') },
  });
  wrapCalls = 0;
  unwrapCalls: string[] = [];
  private nextUnwrapError: Error | undefined;

  rejectNextUnwrap(err: Error): void {
    this.nextUnwrapError = err;
  }

  resetCounts(): void {
    this.wrapCalls = 0;
    this.unwrapCalls = [];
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
  let notes: Repository<BackfillNote>;
  let compositeNotes: Repository<BackfillCompositeNote>;
  let prefixedNotes: Repository<BackfillPrefixedTenantNote>;
  let arrayTransformNotes: Repository<BackfillArrayTransformNote>;
  let embeddedNotes: Repository<BackfillEmbeddedNote>;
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
        FieldEncryptionModule.forRoot({ manifest: options.customManifest ?? backfillManifest, keys }),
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

  async function readRawNote(id: string): Promise<Pick<BackfillNote, 'tenantId' | 'privateText' | 'privateText_bidx'>> {
    const [row] = await source.query(
      `SELECT tenant_id AS "tenantId", private_text AS "privateText", private_text_bidx AS "privateText_bidx" FROM ${schema}.notes WHERE id = $1`,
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
    await pg.exec(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
    await pg.exec('CREATE SCHEMA IF NOT EXISTS "my.schema"');
    await pg.exec(
      'CREATE TABLE IF NOT EXISTS "my.schema"."note.v1""x" (created_at timestamptz PRIMARY KEY, tenant_id text NOT NULL, private_text text, private_text_bidx text)',
    );
    source = await new DataSource({
      type: 'postgres',
      driver: new PGliteDriver().driver,
      schema,
      installExtensions: false,
      uuidExtension: 'pgcrypto',
      entities: [
        BackfillNoteEntity,
        BackfillProfileEntity,
        BackfillCompositeNoteEntity,
        BackfillPrefixedTenantNoteEntity,
        BackfillSecretNoteEntity,
        BackfillTimedNoteEntity,
        BackfillArrayTransformNoteEntity,
        BackfillEmbeddedNoteEntity,
        ...TENANT_KEY_ENTITIES,
      ],
      synchronize: true,
    } as DataSourceOptions).initialize();
    notes = source.getRepository(BackfillNoteEntity);
    compositeNotes = source.getRepository(BackfillCompositeNoteEntity);
    prefixedNotes = source.getRepository(BackfillPrefixedTenantNoteEntity);
    arrayTransformNotes = source.getRepository(BackfillArrayTransformNoteEntity);
    embeddedNotes = source.getRepository(BackfillEmbeddedNoteEntity);
    store = new TypeOrmTenantKeyStore(source);
  });

  beforeEach(async () => {
    await source.query(
      `TRUNCATE TABLE ${schema}.notes, ${schema}.profiles, ${schema}.composite_notes, ${schema}.prefixed_notes, ${schema}.secret_notes, ${schema}.array_transform_notes, ${schema}.embedded_notes, ${schema}.organization_data_keys, ${schema}.organization_index_keys, "my.schema"."note.v1""x"`,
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

  it('[168.2] replaces older envelopes with the current tenant key version', async () => {
    await notes.save({ id: 'old-v1', tenantId: 'tenant-a', title: 'Old', privateText: 'first value' });
    await notes.save({ id: 'other-v1', tenantId: 'tenant-b', title: 'Other', privateText: 'tenant b value' });

    const separateKeys = new TenantKeyService({ kms, store, cacheTtlMs: 60000 });
    expect(await separateKeys.rotateTenantKey('tenant-a')).toEqual({ dataKeyVersion: 2, indexKeyVersion: 2 });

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

  it('[168.3] reports zero remaining rows after a complete backfill', async () => {
    await insertRawNote({ id: 'plain-1', tenantId: 'tenant-a', privateText: 'alpha' });
    await notes.save({ id: 'old-v1', tenantId: 'tenant-a', title: 'Old', privateText: 'beta' });

    await subscriber.rotateTenantKey('tenant-a');
    await subscriber.backfillEntity('Note', { batchSize: 10 });
    expect(await subscriber.verifyBackfill('Note')).toBe(0);

    const readme = readFileSync(join(__dirname, '..', '..', 'README.md'), 'utf8');
    expect(readme).toContain('backfillEntity');
    expect(readme).toContain('verifyBackfill');
    expect(readme).toMatch(/returns `0`|result `?0`?/i);
    expect(readme).toMatch(/format and key version/i);
    expect(readme).toMatch(/QueryFailedError\.parameters/);
    expect(readme).toMatch(/write fence/i);
    expect(readme).toMatch(/Pause key rotations/i);
    expect(readme).toMatch(/cacheTtlMs/);
    expect(readme).toMatch(/legacy plaintext/i);
  });

  it('[168.4] reports remaining rows after an interrupted backfill', async () => {
    await createApp({ cacheTtlMs: 0 });
    await insertRawNote({ id: 'r1', tenantId: 'tenant-a', privateText: 'one' });
    await insertRawNote({ id: 'r2', tenantId: 'tenant-a', privateText: 'two' });
    await insertRawNote({ id: 'r3', tenantId: 'tenant-a', privateText: 'three' });
    await insertRawNote({ id: 'r4', tenantId: 'tenant-a', privateText: 'four' });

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
    expect(await countKeyRows('index', 'tenant-b')).toBe(0);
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
    const missingOpts = await caught(subscriber.backfillEntity('Note', undefined as unknown as { batchSize: number }));
    expect(missingOpts).toBeInstanceOf(FieldEncryptionError);
    expect((missingOpts as Error).message).toContain('batchSize must be a positive integer');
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

    const [nullRow] = await source.query(`SELECT email, phone FROM ${schema}.profiles WHERE id = 'p-null'`);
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
        let updateCalls = 0;
        const wrappedManager = Object.create(manager);
        wrappedManager.query = (sql: string, parameters?: unknown[]) => {
          if (/^\s*UPDATE\b/i.test(sql)) {
            updateCalls += 1;
            if (updateCalls === 2) return Promise.reject(dbError);
          }
          return manager.query(sql, parameters);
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

  it('[168.16] skips the update when tenant ID or blind index changes during repair', async () => {
    await notes.save({ id: 'reassigned', tenantId: 'tenant-a', title: 'Reassigned', privateText: 'owned by a' });
    await source.query(`UPDATE ${schema}.notes SET private_text_bidx = NULL WHERE id = 'reassigned'`);

    const realTransaction = source.transaction.bind(source);
    jest.spyOn(source, 'transaction').mockImplementationOnce(async (cb: Parameters<DataSource['transaction']>[0]) => {
      await source.query(`UPDATE ${schema}.notes SET tenant_id = 'tenant-b' WHERE id = 'reassigned'`);
      return realTransaction(cb as never);
    });

    expect(await subscriber.backfillEntity('Note', { batchSize: 10 })).toEqual({ scanned: 1, updated: 0, batches: 1 });
    const reassigned = await readRawNote('reassigned');
    expect(reassigned.tenantId).toBe('tenant-b');
    expect(reassigned.privateText_bidx).toBeNull();

    await source.query(`DELETE FROM ${schema}.notes WHERE id = 'reassigned'`);
    await notes.save({ id: 'bidx-race', tenantId: 'tenant-a', title: 'Race', privateText: 'before race' });
    await source.query(`UPDATE ${schema}.notes SET private_text_bidx = NULL WHERE id = 'bidx-race'`);
    const competingBidx = `b1:1:${'0'.repeat(64)}`;
    jest.spyOn(source, 'transaction').mockImplementationOnce(async (cb: Parameters<DataSource['transaction']>[0]) => {
      await source.query(`UPDATE ${schema}.notes SET private_text_bidx = $1 WHERE id = 'bidx-race'`, [competingBidx]);
      return realTransaction(cb as never);
    });

    expect(await subscriber.backfillEntity('Note', { batchSize: 10 })).toEqual({ scanned: 1, updated: 0, batches: 1 });
    expect((await readRawNote('bidx-race')).privateText_bidx).toBe(competingBidx);
  });

  it('[168.17] rejects unsupported envelope versions and missing tenant IDs and clears stale null-field indexes', async () => {
    await insertRawNote({ id: 'future-format', tenantId: 'tenant-a', privateText: 'v2:1:aa:bb:cc' });
    expect(await subscriber.verifyBackfill('Note')).toBe(1);
    const futureErr = await caught(subscriber.backfillEntity('Note', { batchSize: 10 }));
    expect(futureErr).toBeInstanceOf(FieldEncryptionError);
    expect((futureErr as Error).message).toContain('unknown envelope format');
    expect((futureErr as Error).message).not.toContain('v2:1:aa:bb:cc');
    expect((await readRawNote('future-format')).privateText).toBe('v2:1:aa:bb:cc');

    await source.query(`DELETE FROM ${schema}.notes`);
    await insertRawNote({ id: 'no-tenant', tenantId: null, privateText: 'orphan' });
    expect(await subscriber.verifyBackfill('Note')).toBe(1);
    const noTenantErr = await caught(subscriber.backfillEntity('Note', { batchSize: 10 }));
    expect(noTenantErr).toBeInstanceOf(FieldEncryptionError);
    expect((noTenantErr as Error).message).toContain('Field encryption requires a tenant ID on the entity');

    await source.query(`DELETE FROM ${schema}.notes`);
    const staleBidx = `b1:1:${'0'.repeat(64)}`;
    await insertRawNote({ id: 'stale-null', tenantId: 'tenant-a', privateText: null, privateText_bidx: staleBidx });
    expect(await subscriber.verifyBackfill('Note')).toBe(1);
    expect(await subscriber.backfillEntity('Note', { batchSize: 10 })).toEqual({ scanned: 1, updated: 1, batches: 1 });
    expect((await readRawNote('stale-null')).privateText_bidx).toBeNull();
    expect(await subscriber.verifyBackfill('Note')).toBe(0);
  });

  it('[168.18] reads fresh latest key versions between batches and refuses higher-version downgrade', async () => {
    for (const id of ['b1', 'b2', 'b3', 'b4']) {
      await insertRawNote({ id, tenantId: 'tenant-a', privateText: `value-${id}` });
    }
    const separateKeys = new TenantKeyService({ kms, store, cacheTtlMs: 60000 });
    const realTransaction = source.transaction.bind(source);
    let txCount = 0;
    jest.spyOn(source, 'transaction').mockImplementation(async (cb: Parameters<DataSource['transaction']>[0]) => {
      const result = await realTransaction(cb as never);
      txCount += 1;
      if (txCount === 1) {
        await separateKeys.rotateTenantKey('tenant-a');
      }
      return result;
    });

    expect(await subscriber.backfillEntity('Note', { batchSize: 2 })).toEqual({ scanned: 4, updated: 4, batches: 2 });
    expect((await readRawNote('b1')).privateText?.startsWith('v1:1:')).toBe(true);
    expect((await readRawNote('b1')).privateText_bidx?.startsWith('b1:1:')).toBe(true);
    expect((await readRawNote('b2')).privateText?.startsWith('v1:1:')).toBe(true);
    expect((await readRawNote('b2')).privateText_bidx?.startsWith('b1:1:')).toBe(true);
    expect((await readRawNote('b3')).privateText?.startsWith('v1:2:')).toBe(true);
    expect((await readRawNote('b3')).privateText_bidx?.startsWith('b1:2:')).toBe(true);
    expect((await readRawNote('b4')).privateText?.startsWith('v1:2:')).toBe(true);
    expect((await readRawNote('b4')).privateText_bidx?.startsWith('b1:2:')).toBe(true);
    expect(await subscriber.verifyBackfill('Note')).toBe(2);

    await source.query(`DELETE FROM ${schema}.notes`);
    const v3Envelope = encryptValue('future secret', randomBytes(32), 3);
    await insertRawNote({ id: 'ahead', tenantId: 'tenant-a', privateText: v3Envelope });
    expect(await subscriber.verifyBackfill('Note')).toBe(1);
    const aheadErr = await caught(subscriber.backfillEntity('Note', { batchSize: 10 }));
    expect(aheadErr).toBeInstanceOf(FieldEncryptionError);
    expect((aheadErr as Error).message).toContain('key version not found');
    expect((await readRawNote('ahead')).privateText?.startsWith('v1:3:')).toBe(true);
  });

  it('[168.19] rejects an encrypted row with a non-null blind index when its tenant has no index key', async () => {
    const tenantAData = await keys.getCurrentDataKey('tenant-a');
    const envelope = encryptValue('secret value', tenantAData.key, tenantAData.keyVersion);
    const existingBidx = `b1:1:${'0'.repeat(64)}`;
    await insertRawNote({ id: 'has-bidx', tenantId: 'tenant-a', privateText: envelope, privateText_bidx: existingBidx });

    expect(await subscriber.verifyBackfill('Note')).toBe(1);
    const err = await caught(subscriber.backfillEntity('Note', { batchSize: 10 }));
    expect(err).toBeInstanceOf(FieldEncryptionError);
    expect((err as Error).message).toContain('key version not found');
    expect(await countKeyRows('index', 'tenant-a')).toBe(0);
    expect((await readRawNote('has-bidx')).privateText_bidx).toBe(existingBidx);
  });

  it('[168.20] encrypts empty string plaintext and applies tenant column transformers', async () => {
    await source.query(
      `INSERT INTO ${schema}.prefixed_notes (id, tenant_id, private_text, private_text_bidx) VALUES ('empty-text', 'org:tenant-a', '', NULL)`,
    );
    expect(await subscriber.verifyBackfill('PrefixedNote')).toBe(1);
    expect(await subscriber.backfillEntity('PrefixedNote', { batchSize: 10 })).toEqual({
      scanned: 1,
      updated: 1,
      batches: 1,
    });
    const [raw] = await source.query(
      `SELECT private_text AS "privateText", private_text_bidx AS "privateText_bidx" FROM ${schema}.prefixed_notes WHERE id = 'empty-text'`,
    );
    expect(raw.privateText.startsWith('v1:1:')).toBe(true);
    expect(raw.privateText_bidx.startsWith('b1:1:')).toBe(true);
    expect((await prefixedNotes.findOneByOrFail({ id: 'empty-text' })).privateText).toBe('');
    expect(await countKeyRows('data', 'tenant-a')).toBe(1);
    expect(await countKeyRows('index', 'tenant-a')).toBe(1);
    expect(await subscriber.verifyBackfill('PrefixedNote')).toBe(0);
  });

  it('[168.21] does not reuse a cached current key when the store lacks key rows', async () => {
    await keys.getCurrentDataKey('tenant-a');
    await keys.getCurrentIndexKey('tenant-a');
    await source.query(
      `DELETE FROM ${schema}.organization_data_keys WHERE tenant_id = 'tenant-a'`,
    );
    await source.query(
      `DELETE FROM ${schema}.organization_index_keys WHERE tenant_id = 'tenant-a'`,
    );
    await insertRawNote({ id: 'fresh-init', tenantId: 'tenant-a', privateText: 'recreated' });

    expect(await subscriber.backfillEntity('Note', { batchSize: 10 })).toEqual({
      scanned: 1,
      updated: 1,
      batches: 1,
    });
    expect(await readKeyVersions('data', 'tenant-a')).toEqual([1]);
    expect(await readKeyVersions('index', 'tenant-a')).toEqual([1]);
    expect((await notes.findOneByOrFail({ id: 'fresh-init' })).privateText).toBe('recreated');
  });

  it('[168.22] paginates sub-millisecond timestamptz primary keys and escapes identifiers with periods and quotes', async () => {
    await source.query(
      `INSERT INTO "my.schema"."note.v1""x" (created_at, tenant_id, private_text, private_text_bidx)
       VALUES ('2026-01-01T00:00:00.000100Z'::timestamptz, 'tenant-a', 't1', NULL),
              ('2026-01-01T00:00:00.000200Z'::timestamptz, 'tenant-a', 't2', NULL),
              ('2026-01-01T00:00:00.000300Z'::timestamptz, 'tenant-a', 't3', NULL)`,
    );

    expect(await subscriber.verifyBackfill('TimedNote')).toBe(3);
    expect(await subscriber.backfillEntity('TimedNote', { batchSize: 1 })).toEqual({
      scanned: 3,
      updated: 3,
      batches: 3,
    });
    expect(await subscriber.verifyBackfill('TimedNote')).toBe(0);
  });

  it('[168.23] handles fields without blind indexes and repairs malformed or rejects future-version blind indexes', async () => {
    await source.query(
      `INSERT INTO ${schema}.secret_notes (id, tenant_id, private_text) VALUES ('plain-no-idx', 'tenant-no-idx', 'secret')`,
    );
    expect(await subscriber.verifyBackfill('SecretNote')).toBe(1);
    expect(await subscriber.backfillEntity('SecretNote', { batchSize: 10 })).toEqual({
      scanned: 1,
      updated: 1,
      batches: 1,
    });
    expect(await countKeyRows('index', 'tenant-no-idx')).toBe(0);
    expect(await subscriber.verifyBackfill('SecretNote')).toBe(0);

    await notes.save({ id: 'malformed-bidx', tenantId: 'tenant-a', title: 'Malformed', privateText: 'index me' });
    const recordedEnvelope = (await readRawNote('malformed-bidx')).privateText as string;
    await source.query(`UPDATE ${schema}.notes SET private_text_bidx = 'b1:1:UPPER' WHERE id = 'malformed-bidx'`);
    expect(await subscriber.verifyBackfill('Note')).toBe(1);
    expect(await subscriber.backfillEntity('Note', { batchSize: 10 })).toEqual({
      scanned: 1,
      updated: 1,
      batches: 1,
    });
    const repaired = await readRawNote('malformed-bidx');
    expect(repaired.privateText_bidx).toMatch(/^b1:1:[0-9a-f]{64}$/);
    expect(repaired.privateText).toBe(recordedEnvelope);

    await source.query(`DELETE FROM ${schema}.notes`);
    const futureBidx = `b1:2:${'0'.repeat(64)}`;
    await insertRawNote({
      id: 'future-bidx',
      tenantId: 'tenant-a',
      privateText: recordedEnvelope,
      privateText_bidx: futureBidx,
    });
    expect(await subscriber.verifyBackfill('Note')).toBe(1);
    const futureErr = await caught(subscriber.backfillEntity('Note', { batchSize: 10 }));
    expect(futureErr).toBeInstanceOf(FieldEncryptionError);
    expect((futureErr as Error).message).toContain('key version not found');
    expect((await readRawNote('future-bidx')).privateText_bidx).toBe(futureBidx);
  });

  it('[168.24] skips KMS calls and writes on current rows and zeroes temporary key buffers after failures', async () => {
    await notes.save({ id: 'cur-1', tenantId: 'tenant-a', title: 'C1', privateText: 'alpha' });
    await notes.save({ id: 'cur-2', tenantId: 'tenant-a', title: 'C2', privateText: 'beta' });
    const envelopeA = (await readRawNote('cur-1')).privateText as string;

    kms.resetCounts();
    let updateStatements = 0;
    const realQuery = source.query.bind(source);
    const realTransaction = source.transaction.bind(source);
    const querySpy = jest.spyOn(source, 'query').mockImplementation((sql: string, parameters?: unknown[]) => {
      if (/^\s*UPDATE\b/i.test(sql)) updateStatements += 1;
      return realQuery(sql, parameters);
    });
    const txSpy = jest.spyOn(source, 'transaction').mockImplementation(async (cb: Parameters<DataSource['transaction']>[0]) => {
      return realTransaction(async (manager) => {
        const wrappedManager = Object.create(manager);
        wrappedManager.query = (sql: string, parameters?: unknown[]) => {
          if (/^\s*UPDATE\b/i.test(sql)) updateStatements += 1;
          return manager.query(sql, parameters);
        };
        return (cb as unknown as (m: typeof manager) => Promise<unknown>)(wrappedManager);
      });
    });

    expect(await subscriber.verifyBackfill('Note')).toBe(0);
    expect(kms.wrapCalls).toBe(0);
    expect(kms.unwrapCalls).toHaveLength(0);
    expect(updateStatements).toBe(0);

    expect(await subscriber.backfillEntity('Note', { batchSize: 10 })).toEqual({
      scanned: 2,
      updated: 0,
      batches: 1,
    });
    expect(kms.wrapCalls).toBe(0);
    expect(kms.unwrapCalls).toHaveLength(0);
    expect(updateStatements).toBe(0);
    querySpy.mockRestore();
    txSpy.mockRestore();

    await keys.getCurrentDataKey('tenant-c');
    await keys.getCurrentIndexKey('tenant-c');
    await insertRawNote({ id: 'tampered-zero', tenantId: 'tenant-c', privateText: envelopeA });
    const recordedBuffers: Buffer[] = [];
    const realGetDataKey = keys.getDataKey.bind(keys);
    jest.spyOn(keys, 'getDataKey').mockImplementation(async (tenantId, version) => {
      const buf = await realGetDataKey(tenantId, version);
      recordedBuffers.push(buf);
      return buf;
    });

    const authErr = await caught(subscriber.backfillEntity('Note', { batchSize: 10 }));
    expect(authErr).toBeInstanceOf(FieldEncryptionError);
    expect((authErr as Error).message).toContain('authentication failed');
    expect(recordedBuffers.length).toBeGreaterThanOrEqual(1);
    for (const buf of recordedBuffers) {
      expect(buf.every((byte) => byte === 0)).toBe(true);
    }
  });

  it('rejects reserved prefixes, missing primary keys, unsupported primary key types, and validates full batches before creating keys', async () => {
    await insertRawNote({ id: 'short-v1', tenantId: 'tenant-a', privateText: 'v1:legacy' });
    expect(await subscriber.verifyBackfill('Note')).toBe(1);
    const shortErr = await caught(subscriber.backfillEntity('Note', { batchSize: 10 }));
    expect(shortErr).toBeInstanceOf(FieldEncryptionError);
    expect((shortErr as Error).message).toContain('unknown envelope format');
    expect((await readRawNote('short-v1')).privateText).toBe('v1:legacy');

    const noteMetadata = source.getMetadata('Note');
    const originalPrimaryColumns = noteMetadata.primaryColumns;
    noteMetadata.primaryColumns = [];
    try {
      expect(((await caught(subscriber.backfillEntity('Note', { batchSize: 10 }))) as Error).message).toContain(
        'Field encryption requires a primary key column',
      );
      expect(((await caught(subscriber.verifyBackfill('Note'))) as Error).message).toContain(
        'Field encryption requires a primary key column',
      );
    } finally {
      noteMetadata.primaryColumns = originalPrimaryColumns;
    }

    const originalNormalizeType = source.driver.normalizeType.bind(source.driver);
    jest.spyOn(source.driver, 'normalizeType').mockReturnValueOnce('bytea');
    expect(((await caught(subscriber.backfillEntity('Note', { batchSize: 10 }))) as Error).message).toContain(
      'Unsupported primary key column type',
    );
    jest.spyOn(source.driver, 'normalizeType').mockReturnValueOnce('bytea');
    expect(((await caught(subscriber.verifyBackfill('Note'))) as Error).message).toContain(
      'Unsupported primary key column type',
    );
    expect(originalNormalizeType).toBeDefined();

    // Non-string raw values count in verifyBackfill and throw in backfillEntity.
    await source.query(`DELETE FROM ${schema}.notes`);
    const rawQuerySpy = jest.spyOn(source, 'query').mockResolvedValueOnce([
      { pk_0: 'num-1', tenant: 'tenant-a', f_0: 42, b_0: null },
    ]);
    expect(await subscriber.verifyBackfill('Note')).toBe(1);
    rawQuerySpy.mockResolvedValueOnce([{ pk_0: 'num-1', tenant: 'tenant-a', f_0: 42, b_0: null }]);
    expect(((await caught(subscriber.backfillEntity('Note', { batchSize: 10 }))) as Error).message).toContain(
      'An encrypted field must contain a string or null',
    );
    rawQuerySpy.mockRestore();

    // Array transformer order matches TypeORM ApplyValueTransformers.transformFrom.
    await source.query(
      `INSERT INTO ${schema}.array_transform_notes (id, tenant_code, private_text) VALUES ('t1', 'inner:outer:tenant-a', 'secret')`,
    );
    expect(await subscriber.backfillEntity('ArrayTransformNote', { batchSize: 10 })).toEqual({
      scanned: 1,
      updated: 1,
      batches: 1,
    });
    expect((await arrayTransformNotes.findOneByOrFail({ id: 't1' })).privateText).toBe('secret');
    expect(await countKeyRows('data', 'tenant-a')).toBe(1);
    expect(await countKeyRows('data', 'inner:outer:tenant-a')).toBe(0);

    // Embedded columns update without clobbering sibling fields.
    await source.query(
      `INSERT INTO ${schema}.embedded_notes (id, tenant_id, "details_Label", "details_Secret", "details_Secret_bidx")
       VALUES ('emb-1', 'tenant-a', 'keep-me', 'embedded secret', NULL)`,
    );
    expect(await subscriber.backfillEntity('EmbeddedNote', { batchSize: 10 })).toEqual({
      scanned: 1,
      updated: 1,
      batches: 1,
    });
    const loadedEmb = await embeddedNotes.findOneByOrFail({ id: 'emb-1' });
    expect(loadedEmb.details.label).toBe('keep-me');
    expect(loadedEmb.details.secret).toBe('embedded secret');

    // Cross-tenant batch validation prevents creating keys for an earlier valid plaintext row.
    await source.query(`DELETE FROM ${schema}.notes`);
    await insertRawNote({ id: 'a', tenantId: 'tenant-x', privateText: 'hello' });
    await insertRawNote({ id: 'b', tenantId: 'tenant-y', privateText: 'v1:1:bad:bad:bad' });
    const wrapBefore = kms.wrapCalls;
    const crossErr = await caught(subscriber.backfillEntity('Note', { batchSize: 10 }));
    expect(crossErr).toBeInstanceOf(FieldEncryptionError);
    expect((crossErr as Error).message).toContain('malformed envelope');
    expect(kms.wrapCalls).toBe(wrapBefore);
    expect(await countKeyRows('data', 'tenant-x')).toBe(0);
    expect(await countKeyRows('index', 'tenant-x')).toBe(0);
  });
});
