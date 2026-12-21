/**
 * Default primary-key order on lists (#92). A list request that sends no sort
 * must still page stably: with no ORDER BY, Postgres returns rows in heap
 * order, so offset paging can repeat or skip rows once an UPDATE moves a row.
 */
import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { setAcceptedDialects } from '@apso/crud';
import { buildApsoModule } from '../src/app-apso';
import { createSeededDataSource } from '../src/datasource';

jest.setTimeout(180000);

const SCHEMA = 'deforder';
let app: INestApplication;
let ds: DataSource;

beforeAll(async () => {
  ds = await createSeededDataSource(SCHEMA);
  // A no-op UPDATE writes new tuple versions at the end of the heap, so an
  // unordered scan now returns ids 1 and 2 last.
  await ds.query(`UPDATE "${SCHEMA}"."posts" SET "views" = "views" WHERE "id" IN (1, 2)`);
  const mod = await Test.createTestingModule({ imports: [buildApsoModule(async () => ds)] }).compile();
  app = mod.createNestApplication();
  setAcceptedDialects(['postgrest']);
  // Listen on 127.0.0.1, where supertest connects, so no other local process
  // that holds the same port number can answer (seen as a stray 401).
  await app.listen(0, '127.0.0.1');
});

afterAll(async () => {
  setAcceptedDialects();
  for (const c of [() => app?.close(), () => ds?.destroy()]) {
    try {
      await c();
    } catch {
      // shared-pglite teardown noise
    }
  }
});

const ids = (body: any): number[] => (Array.isArray(body) ? body : body.data).map((r: any) => r.id);

async function pageAll(path: string): Promise<number[]> {
  const out: number[] = [];
  for (let offset = 0; offset < 20; offset += 2) {
    const sep = path.includes('?') ? '&' : '?';
    const res = await request(app.getHttpServer()).get(`${path}${sep}limit=2&offset=${offset}`);
    expect(res.status).toBe(200);
    const page = ids(res.body);
    if (page.length === 0) break;
    out.push(...page);
  }
  return out;
}

let expected: number[];

it('the heap order differs from id order (so the paging tests can fail)', async () => {
  const rows: Array<{ id: number }> = await ds.query(`SELECT "id" FROM "${SCHEMA}"."posts"`);
  const heap = rows.map((r) => Number(r.id));
  expected = [...heap].sort((a, b) => a - b);
  expect(heap).not.toEqual(expected);

  const unpaged = await request(app.getHttpServer()).get('/posts?order=id.asc');
  expect(ids(unpaged.body)).toEqual(expected);
});

it.each([
  ['no query', '/posts'],
  ['PostgREST', '/posts?select=id'],
  ['PostgREST with an embed', '/posts?select=id,comments(id)'],
])('pages with no sort return every row once in id order (%s)', async (_name, path) => {
  expect(await pageAll(path)).toEqual(expected);
});
