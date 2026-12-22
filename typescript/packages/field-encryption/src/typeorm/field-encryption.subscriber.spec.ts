import { Global, Module } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { randomBytes } from 'crypto';
import { DataSource, DataSourceOptions, EntitySchema, Repository } from 'typeorm';
import { getPGliteInstance, PGliteDriver } from 'typeorm-pglite';
import {
  FieldEncryptionManifest,
  isEncrypted,
} from '../index';
import { FieldEncryptionModule } from '../nestjs';
import { FieldEncryptionSubscriber, TENANT_KEY_ENTITIES } from './index';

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
