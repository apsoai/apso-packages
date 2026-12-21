/**
 * PostgREST array and range operators cs, cd and ov (apsoai/apso-packages#54),
 * over HTTP against the @apso app on pglite. features/54.feature has the
 * scenarios; each test name starts with its scenario ID.
 */
import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { buildApsoModule } from '../src/app-apso';
import { createSeededDataSource } from '../src/datasource';

jest.setTimeout(180000);

let app: INestApplication;
let ds: DataSource;

const get = (path: string) => request(app.getHttpServer()).get(path);
const ids = (body: any) => (body as Array<{ id: number }>).map(r => r.id);
const q = (value: string) => encodeURIComponent(value);

beforeAll(async () => {
  ds = await createSeededDataSource('cand_listings');
  const mod = await Test.createTestingModule({
    imports: [buildApsoModule(async () => ds)],
  }).compile();
  app = mod.createNestApplication();
  await app.init();
});

afterAll(async () => {
  for (const c of [() => app?.close(), () => ds?.destroy()]) {
    try {
      await c();
    } catch {
      // shared-pglite teardown noise
    }
  }
});

describe('GET with cs, cd and ov (#54)', () => {
  it('[54.1] returns rows whose array column contains all listed values with cs', async () => {
    const res = await get(`/listings?tags=${q('cs.{red,blue}')}&order=id.asc`);
    expect(res.status).toBe(200);
    expect(ids(res.body)).toEqual([1]);
  });

  it('[54.2] returns rows whose array column is contained in the listed values with cd', async () => {
    const res = await get(`/listings?tags=${q('cd.{red,blue}')}&order=id.asc`);
    expect(res.status).toBe(200);
    expect(ids(res.body)).toEqual([1, 2, 3]);
  });

  it('[54.2] negates cd with not.cd', async () => {
    const res = await get(`/listings?tags=${q('not.cd.{red,blue}')}&order=id.asc`);
    expect(res.status).toBe(200);
    expect(ids(res.body)).toEqual([4, 5]);
  });

  it('[54.3] returns rows whose array column overlaps the listed values with ov', async () => {
    const res = await get(`/listings?tags=${q('ov.{blue,green}')}&order=id.asc`);
    expect(res.status).toBe(200);
    expect(ids(res.body)).toEqual([1, 4, 5]);
  });

  it('[54.3] negates ov with not.ov', async () => {
    const res = await get(`/listings?tags=${q('not.ov.{blue,green}')}&order=id.asc`);
    expect(res.status).toBe(200);
    expect(ids(res.body)).toEqual([2, 3]);
  });

  it('[54.4] returns rows whose range column overlaps a range literal with ov', async () => {
    const a = await get(`/listings?period=${q('ov.[8,13)')}&order=id.asc`);
    expect(a.status).toBe(200);
    expect(ids(a.body)).toEqual([1, 2, 4]);
    const b = await get(`/listings?period=${q('ov.[10,12)')}&order=id.asc`);
    expect(b.status).toBe(200);
    expect(ids(b.body)).toEqual([2]);
  });

  it('[54.5] negates an array operator with not.cs', async () => {
    const res = await get(`/listings?tags=${q('not.cs.{red}')}&order=id.asc`);
    expect(res.status).toBe(200);
    expect(ids(res.body)).toEqual([3, 4, 5]);
  });

  it('[54.6] applies cs inside an or=() group', async () => {
    const res = await get(`/listings?or=${q('(tags.cs.{red,blue},id.eq.5)')}&order=id.asc`);
    expect(res.status).toBe(200);
    expect(ids(res.body)).toEqual([1, 5]);
  });

  it('[54.7] returns the same rows for the nestjsx s= form of the contains operator', async () => {
    const nest = await get(`/listings?s=${q(JSON.stringify({ tags: { $cs: ['red'] } }))}&sort=id,ASC`);
    const pg = await get(`/listings?tags=${q('cs.{red}')}&order=id.asc`);
    expect(nest.status).toBe(200);
    expect(pg.status).toBe(200);
    expect(ids(nest.body)).toEqual([1, 2]);
    expect(ids(pg.body)).toEqual([1, 2]);
  });

  it('[54.7] accepts an empty JS array in the s= form', async () => {
    const res = await get(`/listings?s=${q(JSON.stringify({ tags: { $cd: [] } }))}&sort=id,ASC`);
    expect(res.status).toBe(200);
    expect(ids(res.body)).toEqual([3]);
  });

  it('[54.8] rejects a cs value that is not an array or range literal with status 400', async () => {
    const res = await get(`/listings?tags=${q('cs.red')}`);
    expect(res.status).toBe(400);
    expect(res.body.message).toContain('cs');
    expect(JSON.stringify(res.body)).not.toMatch(/syntax|malformed|SQL|QueryFailedError|@>/i);
  });

  it('[54.9] matches an empty array literal with cd', async () => {
    const res = await get(`/listings?tags=${q('cd.{}')}&order=id.asc`);
    expect(res.status).toBe(200);
    expect(ids(res.body)).toEqual([3]);
  });

  it('[54.10] binds a cs value with SQL text as a parameter and returns no extra rows', async () => {
    const res = await get(`/listings?tags=${q('cs.{"red\') OR 1=1; DROP TABLE listings; --"}')}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
    const all = await get('/listings?order=id.asc');
    expect(ids(all.body)).toEqual([1, 2, 3, 4, 5]);
  });

  it('[54.11] keeps the auth filter on a request that uses ov', async () => {
    const res = await get(`/scoped-listings?tags=${q('ov.{red,blue,green}')}&order=id.asc`);
    expect(res.status).toBe(200);
    expect(ids(res.body)).toEqual([1, 5]);
    expect((res.body as Array<{ authorId: number }>).some(r => r.authorId === 2)).toBe(false);
  });

  it('[54.12] rejects a range literal that Postgres cannot read as int4range with status 400', async () => {
    const res = await get(`/listings?period=${q('ov.[a,b)')}`);
    expect(res.status).toBe(400);
    expect(res.body.message).toContain('Invalid filter value or operator for the column type');
  });

  it('[54.13] matches no rows for ov with the empty range literal', async () => {
    const res = await get(`/listings?period=${q('ov.empty')}&order=id.asc`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
  });

  it('[54.14] returns rows whose range column contains a range literal with cs', async () => {
    const res = await get(`/listings?or=${q('(period.cs."[6,8)",id.eq.5)')}&order=id.asc`);
    expect(res.status).toBe(200);
    expect(ids(res.body)).toEqual([1, 2, 5]);
  });
});
