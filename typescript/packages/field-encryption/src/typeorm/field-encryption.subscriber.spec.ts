import { Global, Module } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { randomBytes } from 'crypto';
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
