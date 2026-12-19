/**
 * Soft delete recovery (apsoai/apso-packages#105): PATCH /:id/recover.
 *
 * @nestjsx/crud 4.5.0 has no recover route and no softDelete option, so the
 * two apps are compared only where both can answer: PATCH on a controller
 * without soft delete ([105.3]) and reads of a soft-deleted row ([105.6]).
 * The recover route itself is asserted on the @apso app against fixed values.
 */
import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { buildNestjsxModule } from '../src/app-nestjsx';
import { buildApsoModule } from '../src/app-apso';
import { createSeededDataSource } from '../src/datasource';
import { Memo } from '../src/entities';

jest.setTimeout(180000);

let refApp: INestApplication;
let candApp: INestApplication;
let refDs: DataSource;
let candDs: DataSource;

const storedMemo = (ds: DataSource, id: number) =>
  ds.getRepository(Memo).findOne({ where: { id }, withDeleted: true });

const softDelete = (ds: DataSource, id: number) => ds.getRepository(Memo).softDelete({ id });

// #118: the seeded updatedAt of every memo. A write to a live row changes it.
const SEEDED_AT = '2020-01-01T00:00:00.000Z';

const recover = (path: string) => request(candApp.getHttpServer()).patch(path);

beforeAll(async () => {
  refDs = await createSeededDataSource('ref_recover');
  candDs = await createSeededDataSource('cand_recover');

  const refModule = await Test.createTestingModule({
    imports: [buildNestjsxModule(async () => refDs)],
  }).compile();
  refApp = refModule.createNestApplication();
  await refApp.init();

  const candModule = await Test.createTestingModule({
    imports: [buildApsoModule(async () => candDs)],
  }).compile();
  candApp = candModule.createNestApplication();
  await candApp.init();
});

afterAll(async () => {
  await refApp?.close();
  await candApp?.close();
  if (refDs?.isInitialized) await refDs.destroy();
  if (candDs?.isInitialized) await candDs.destroy();
});

// Every test starts from the same two live memos in both apps. Raw SQL,
// because TypeORM drops an explicit value for a generated id, so a second
// insert would get ids 3 and 4.
beforeEach(async () => {
  for (const ds of [refDs, candDs]) {
    const table = ds
      .getMetadata(Memo)
      .tablePath.split('.')
      .map(part => `"${part}"`)
      .join('.');
    await ds.query(`DELETE FROM ${table}`);
    await ds.query(
      `INSERT INTO ${table} ("id", "authorId", "text", "version", "updatedAt") VALUES ` +
        `(1, 1, 'mine', 1, '${SEEDED_AT}'), (2, 2, 'theirs', 1, '${SEEDED_AT}')`,
    );
  }
});

describe('PATCH /:id/recover', () => {
  it('[105.1] recovers a soft-deleted row', async () => {
    await softDelete(candDs, 1);

    const res = await request(candApp.getHttpServer()).patch('/memos/1/recover');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: 1, authorId: 1, text: 'mine', deletedAt: null });
    expect((await storedMemo(candDs, 1))?.deletedAt).toBeNull();
    expect((await request(candApp.getHttpServer()).get('/memos/1')).status).toBe(200);
  });

  it('[105.2] answers 404 when recovering a row that does not exist', async () => {
    const res = await request(candApp.getHttpServer()).patch('/memos/999/recover');

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ statusCode: 404, message: 'Memo not found', error: 'Not Found' });
  });

  it('[105.3] offers no recover route when soft delete is off', async () => {
    const ref = await request(refApp.getHttpServer()).patch('/posts/1/recover');
    const cand = await request(candApp.getHttpServer()).patch('/posts/1/recover');

    expect(ref.status).toBe(404);
    expect(cand.status).toBe(404);
    expect(cand.body).toEqual(ref.body);
  });

  it("[105.4] refuses to recover a row outside the caller's auth filter", async () => {
    await softDelete(candDs, 1);
    await softDelete(candDs, 2);

    const denied = await request(candApp.getHttpServer()).patch('/scoped-memos/2/recover');
    expect(denied.status).toBe(404);
    expect((await storedMemo(candDs, 2))?.deletedAt).not.toBeNull();

    const allowed = await request(candApp.getHttpServer()).patch('/scoped-memos/1/recover');
    expect(allowed.status).toBe(200);
    expect((await storedMemo(candDs, 1))?.deletedAt).toBeNull();
  });

  it('[105.5] answers 200 and changes nothing when the row is not deleted', async () => {
    await softDelete(candDs, 1);

    const first = await request(candApp.getHttpServer()).patch('/memos/1/recover');
    const second = await request(candApp.getHttpServer()).patch('/memos/1/recover');

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({ id: 1, deletedAt: null });
  });

  it('[105.6] both apps hide a soft-deleted row from reads', async () => {
    await softDelete(refDs, 1);
    await softDelete(candDs, 1);

    const refOne = await request(refApp.getHttpServer()).get('/memos/1');
    const candOne = await request(candApp.getHttpServer()).get('/memos/1');
    expect(refOne.status).toBe(404);
    expect(candOne.status).toBe(404);
    expect(candOne.body).toEqual(refOne.body);

    const refMany = await request(refApp.getHttpServer()).get('/memos');
    const candMany = await request(candApp.getHttpServer()).get('/memos');
    expect(refMany.status).toBe(200);
    expect(candMany.status).toBe(200);
    expect(candMany.body).toEqual(refMany.body);
    expect(candMany.body.map((m: Memo) => m.id)).not.toContain(1);
  });
});

describe('PATCH /:id/recover on a row that is not deleted (#118)', () => {
  it('[118.1] recovers a row that is not deleted and keeps all its stored values', async () => {
    const res = await recover('/memos/1/recover');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      id: 1,
      authorId: 1,
      text: 'mine',
      deletedAt: null,
      version: 1,
      updatedAt: SEEDED_AT,
    });
    const stored = await storedMemo(candDs, 1);
    expect(stored?.deletedAt).toBeNull();
    expect(stored?.version).toBe(1);
    expect(stored?.updatedAt.toISOString()).toBe(SEEDED_AT);
  });

  it('[118.2] recovers the same row two times and keeps the values from the first recover', async () => {
    await softDelete(candDs, 1);

    const first = await recover('/memos/1/recover');
    const recorded = await storedMemo(candDs, 1);
    const second = await recover('/memos/1/recover');

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const stored = await storedMemo(candDs, 1);
    expect(stored?.version).toBe(recorded?.version);
    expect(stored?.updatedAt.toISOString()).toBe(recorded?.updatedAt.toISOString());
    expect(second.body.version).toBe(recorded?.version);
    expect(second.body.updatedAt).toBe(recorded?.updatedAt.toISOString());
  });

  it('[118.3] recovers a soft-deleted row and clears its deletedAt', async () => {
    await softDelete(candDs, 1);

    const res = await recover('/memos/1/recover');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: 1, authorId: 1, text: 'mine', deletedAt: null });
    expect((await storedMemo(candDs, 1))?.deletedAt).toBeNull();
    expect((await request(candApp.getHttpServer()).get('/memos/1')).status).toBe(200);
  });

  it('[118.4] answers 404 when recovering a row that does not exist', async () => {
    const res = await recover('/memos/999/recover');

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ statusCode: 404, message: 'Memo not found', error: 'Not Found' });
  });

  it('[118.5] recovers a soft-deleted row when fields leaves out deletedAt', async () => {
    await softDelete(candDs, 1);

    const res = await recover('/memos/1/recover?fields=text');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: 1, text: 'mine' });
    expect((await storedMemo(candDs, 1))?.deletedAt).toBeNull();
  });

  it('[118.6] keeps the stored values of a live row when fields leaves out deletedAt', async () => {
    const res = await recover('/memos/1/recover?fields=text');

    expect(res.status).toBe(200);
    const stored = await storedMemo(candDs, 1);
    expect(stored?.deletedAt).toBeNull();
    expect(stored?.version).toBe(1);
    expect(stored?.updatedAt.toISOString()).toBe(SEEDED_AT);
  });
});

describe('PATCH /:id/recover when the metadata read can fail (#134)', () => {
  it('[134.1] recovers a soft-deleted row and clears its deletedAt', async () => {
    await softDelete(candDs, 1);

    const res = await recover('/memos/1/recover');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: 1, authorId: 1, text: 'mine', deletedAt: null });
    expect((await storedMemo(candDs, 1))?.deletedAt).toBeNull();
  });

  it('[134.2] recovers a row that is not deleted and keeps all its stored values', async () => {
    const res = await recover('/memos/1/recover');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      id: 1,
      authorId: 1,
      text: 'mine',
      deletedAt: null,
      version: 1,
      updatedAt: SEEDED_AT,
    });
    const stored = await storedMemo(candDs, 1);
    expect(stored?.deletedAt).toBeNull();
    expect(stored?.version).toBe(1);
    expect(stored?.updatedAt.toISOString()).toBe(SEEDED_AT);
  });
});
