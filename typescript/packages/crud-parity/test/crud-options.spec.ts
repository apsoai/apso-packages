/**
 * #106: the @Crud options @apso/crud used to accept and ignore. Each scenario
 * of features/106.feature is one test, named by its scenario ID, and runs on
 * its own freshly seeded schemas so no test sees another test's writes.
 *
 * The reference app is @nestjsx/crud 4.5.0 with the same options. Where the
 * two libraries differ on purpose, the test checks @apso/crud alone and says
 * why (see README.md, "Accepted divergences").
 */
import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { buildNestjsxModule } from '../src/app-nestjsx';
import { buildApsoModule } from '../src/app-apso';
import { createSeededDataSource } from '../src/datasource';
import { Author, Post } from '../src/entities';

jest.setTimeout(180000);

interface Booted {
  app: INestApplication;
  ds: DataSource;
  schema: string;
}

const booted: Booted[] = [];

async function boot(
  build: (factory: () => Promise<DataSource>) => any,
  schema: string,
  extra: Record<string, unknown> = {},
): Promise<Booted> {
  const ds = await createSeededDataSource(schema, extra);
  const module = await Test.createTestingModule({ imports: [build(async () => ds)] }).compile();
  const app = module.createNestApplication();
  await app.init();
  const out = { app, ds, schema };
  booted.push(out);
  return out;
}

/** Both apps on fresh schemas named after the scenario. */
async function pair(tag: string): Promise<{ ref: Booted; cand: Booted }> {
  return {
    ref: await boot(buildNestjsxModule, `opts_${tag}_ref`),
    cand: await boot(buildApsoModule, `opts_${tag}_cand`),
  };
}

afterAll(async () => {
  for (const { app } of booted) await app.close();
  for (const { ds } of booted) if (ds.isInitialized) await ds.destroy();
});

const sortKeys = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object') {
    return Object.keys(v as Record<string, unknown>)
      .sort()
      .reduce((acc: Record<string, unknown>, k) => {
        acc[k] = sortKeys((v as Record<string, unknown>)[k]);
        return acc;
      }, {});
  }
  return v;
};

const http = (b: Booted) => request(b.app.getHttpServer());
const rowsOf = (body: any): any[] => (Array.isArray(body) ? body : Array.isArray(body?.data) ? body.data : [body]);
const keysOf = (row: any) => Object.keys(row).sort();
const post = (b: Booted, id: number) => b.ds.getRepository(Post).findOneByOrFail({ id });
const author = (b: Booted, id: number) => b.ds.getRepository(Author).findOneByOrFail({ id });
const setPostTitle = (b: Booted, id: number, title: string) =>
  b.ds.query(`UPDATE "${b.schema}"."posts" SET "title" = $1 WHERE "id" = $2`, [title, id]);

/** Record every SQL statement the DataSource runs while `work` runs. */
async function logged(ds: DataSource, work: () => Promise<unknown>): Promise<string[]> {
  const queries: string[] = [];
  const logger = ds.logger;
  (ds as any).logger = {
    logQuery: (query: string) => queries.push(query),
    logQueryError: () => undefined,
    logQuerySlow: () => undefined,
    logSchemaBuild: () => undefined,
    logMigration: () => undefined,
    log: () => undefined,
  };
  try {
    await work();
  } finally {
    (ds as any).logger = logger;
  }
  return queries;
}

/** True when no SELECT from "authors" runs after the first statement matching `write`. */
function noReadAfter(queries: string[], write: RegExp): boolean {
  const at = queries.findIndex((q) => write.test(q));
  expect(at).toBeGreaterThanOrEqual(0);
  return !queries.slice(at + 1).some((q) => /^SELECT[\s\S]*FROM "[^"]+"\."authors"/i.test(q));
}

describe('@Crud query.exclude and query.persist', () => {
  let ref: Booted;
  let cand: Booted;
  beforeAll(async () => {
    ({ ref, cand } = await pair('reads'));
  });

  it('[106.1] leaves an excluded field out of every read', async () => {
    for (const path of ['/excluded-authors', '/excluded-authors/1', '/excluded-authors?join=profile']) {
      const r = await http(ref).get(path);
      const c = await http(cand).get(path);
      expect([path, r.status, c.status]).toEqual([path, 200, 200]);
      for (const row of [...rowsOf(r.body), ...rowsOf(c.body)]) {
        expect(row).not.toHaveProperty('email');
        expect(row).toEqual(expect.objectContaining({ id: expect.anything(), name: expect.anything(), active: expect.anything(), age: expect.anything() }));
        if (path.includes('join=profile')) expect(typeof row.profile).toBe('object');
      }
      expect(sortKeys(c.body)).toEqual(sortKeys(r.body));
    }
  });

  it('[106.2] leaves an excluded field out when the request names it in fields', async () => {
    const lists = await Promise.all([ref, cand].map((b) => http(b).get('/excluded-authors?fields=name,email')));
    const ones = await Promise.all([ref, cand].map((b) => http(b).get('/excluded-authors/1?fields=email')));
    for (const res of [...lists, ...ones]) expect(res.status).toBe(200);
    for (const res of lists) {
      expect(res.body.length).toBeGreaterThan(0);
      for (const row of res.body) expect(keysOf(row)).toEqual(['active', 'id', 'name']);
    }
    for (const res of ones) expect(keysOf(res.body)).toEqual(['active', 'id']);
    expect(sortKeys(lists[1].body)).toEqual(sortKeys(lists[0].body));
    expect(sortKeys(ones[1].body)).toEqual(sortKeys(ones[0].body));

    const pg = await http(cand).get('/excluded-authors?select=name,email').set('X-Crud-Dialect', 'postgrest');
    expect(pg.status).toBe(200);
    expect(pg.body.length).toBeGreaterThan(0);
    for (const row of pg.body) expect(row).not.toHaveProperty('email');
  });

  it('[106.3] returns a persisted field when the request does not name it in fields', async () => {
    const r = await http(ref).get('/excluded-authors?fields=name');
    const c = await http(cand).get('/excluded-authors?fields=name');
    expect([r.status, c.status]).toEqual([200, 200]);
    for (const row of c.body) expect(keysOf(row)).toEqual(['active', 'id', 'name']);
    expect(c.body.find((row: any) => row.id === 3)).toMatchObject({ active: false });
    expect(sortKeys(c.body)).toEqual(sortKeys(r.body));
  });
});

/*
 * Cache scenarios run on the @apso/crud app alone. @nestjsx/crud 4.5.0 calls
 * builder.cache(builder.getQueryAndParameters(), ms); TypeORM 0.3 ignores an
 * array as the first argument, so under a DataSource built with cache: true
 * the reference app does not cache and its second read returns "Changed
 * behind the cache" (accepted divergence, README.md).
 */
describe('@Crud query.cache', () => {
  const list = '/cached-posts?filter=' + encodeURIComponent('id||$eq||1');

  it('[106.4] caches a list query for the configured time', async () => {
    const cand = await boot(buildApsoModule, 'opts_cache_list', { cache: true });
    await http(cand).get(list).expect(200);
    await http(cand).get(list + '&page=1').expect(200);

    await setPostTitle(cand, 1, 'Changed behind the cache');
    expect((await post(cand, 1)).title).toBe('Changed behind the cache');

    const bare = await http(cand).get(list);
    const paged = await http(cand).get(list + '&page=1');
    expect(bare.body.map((p: any) => p.title)).toEqual(['Notes on the Engine']);
    expect(paged.body.data.map((p: any) => p.title)).toEqual(['Notes on the Engine']);
  });

  it('[106.10] caches a single-row read for the configured time', async () => {
    const cand = await boot(buildApsoModule, 'opts_cache_one', { cache: true });
    await http(cand).get('/cached-posts/1').expect(200);

    await setPostTitle(cand, 1, 'Changed behind the cache');

    const again = await http(cand).get('/cached-posts/1');
    expect(again.status).toBe(200);
    expect(again.body.title).toBe('Notes on the Engine');
  });

  it('[106.5] skips the cache when the request sends cache=0', async () => {
    const cand = await boot(buildApsoModule, 'opts_cache_skip', { cache: { alwaysEnabled: true } });
    await http(cand).get(list).expect(200);
    await http(cand).get('/cached-posts/1').expect(200);

    await setPostTitle(cand, 1, 'Changed behind the cache');

    const fresh = await http(cand).get(list + '&cache=0');
    const one = await http(cand).get('/cached-posts/1?cache=0');
    expect(fresh.body.map((p: any) => p.title)).toEqual(['Changed behind the cache']);
    expect(one.body.title).toBe('Changed behind the cache');
  });
});

describe('@Crud routes allowParamsOverride', () => {
  const put4 = (authorId: number, views: number) => ({
    title: 'engine internals',
    body: null,
    views,
    published: false,
    authorId,
    createdAt: '2026-03-20T08:15:00.000Z',
    score: '10.50',
  });

  it("[106.6] keeps the route parameter's value when the body sends a different one", async () => {
    const { ref, cand } = await pair('pinned');
    for (const b of [ref, cand]) {
      const res = await http(b).patch('/authors/1/posts/1').send({ authorId: 2, views: 7 });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ authorId: 1, views: 7 });
      expect(await post(b, 1)).toMatchObject({ authorId: 1, views: 7 });
    }

    // A relation object names the column too; it cannot move the row either.
    const viaRelation = await http(cand).patch('/authors/1/posts/1').send({ author: { id: 2 }, views: 9 });
    expect(viaRelation.status).toBe(200);
    expect(await post(cand, 1)).toMatchObject({ authorId: 1, views: 9 });

    for (const b of [ref, cand]) {
      const res = await http(b).put('/authors/1/posts/4').send(put4(2, 11));
      expect(res.status).toBe(200);
      expect(await post(b, 4)).toMatchObject({ authorId: 1, views: 11 });
    }
  });

  it('[106.7] lets the body override a route parameter when allowParamsOverride is on', async () => {
    const { ref, cand } = await pair('override');
    // The reference answers 404 here after it has written the row: it re-reads
    // with the old route value (README.md). Stored rows are compared instead.
    const patched = await Promise.all([ref, cand].map((b) => http(b).patch('/override-authors/1/posts/1').send({ authorId: 2 })));
    for (const b of [ref, cand]) expect(await post(b, 1)).toMatchObject({ authorId: 2 });
    expect(patched.map((res) => res.status)).toEqual([404, 200]);
    expect(patched[1].body).toMatchObject({ authorId: 2 });

    for (const b of [ref, cand]) {
      await http(b).put('/override-authors/1/posts/4').send(put4(3, 12));
      expect(await post(b, 4)).toMatchObject({ authorId: 3, views: 12 });
    }

    // The primary key is never taken from the body (accepted divergence).
    await cand.ds.query(`UPDATE "${cand.schema}"."posts" SET "authorId" = 1 WHERE "id" = 5`);
    const keyed = await http(cand).patch('/override-authors/1/posts/5').send({ id: 3, views: 8 });
    expect(keyed.status).toBe(200);
    expect(await post(cand, 5)).toMatchObject({ views: 8 });
    expect(await post(cand, 3)).toMatchObject({ views: 999, authorId: 3 });
  });
});

describe('@Crud routes returnShallow', () => {
  it('[106.9] leaves an excluded field out of a mutation response when returnShallow is off', async () => {
    const { ref, cand } = await pair('echo');
    const steps: Array<[string, string, Record<string, unknown>, number]> = [
      ['post', '/excluded-authors', { name: 'Barbara Liskov', email: 'barbara@example.com', active: true, age: 86 }, 201],
      ['patch', '/excluded-authors/1', { age: 37 }, 200],
      ['put', '/excluded-authors/3', { name: 'Alan Turing', email: 'turing@example.com', active: false, age: 41 }, 200],
    ];
    for (const [method, path, body, status] of steps) {
      const r = await (http(ref) as any)[method](path).send(body);
      const c = await (http(cand) as any)[method](path).send(body);
      expect([path, r.status, c.status]).toEqual([path, status, status]);
      expect(r.body).not.toHaveProperty('email');
      expect(c.body).not.toHaveProperty('email');
      expect(sortKeys(c.body)).toEqual(sortKeys(r.body));
      if (method === 'post') {
        for (const b of [ref, cand]) expect((await author(b, c.body.id)).email).toBe('barbara@example.com');
      }
    }
    for (const b of [ref, cand]) expect((await author(b, 3)).email).toBe('turing@example.com');
  });

  it('[106.8] returns the saved row without a second read when returnShallow is on', async () => {
    const { ref, cand } = await pair('shallow');
    const steps: Array<[string, string, Record<string, unknown>, number, string, RegExp]> = [
      ['post', '/shallow-authors', { name: 'Edsger Dijkstra', email: 'edsger@example.com', active: false, age: 72 }, 201, 'edsger@example.com', /^INSERT INTO "[^"]+"\."authors"/i],
      ['patch', '/shallow-authors/2', { age: 86 }, 200, 'GRACE@example.com', /^UPDATE "[^"]+"\."authors"/i],
      ['put', '/shallow-authors/3', { name: 'alan turing', email: 'alan@example.com', active: false, age: 42 }, 200, 'alan@example.com', /^UPDATE "[^"]+"\."authors"/i],
    ];
    for (const [method, path, body, status, email, write] of steps) {
      const r = await (http(ref) as any)[method](path).send(body);
      let c: any;
      const queries = await logged(cand.ds, async () => {
        c = await (http(cand) as any)[method](path).send(body);
      });
      expect([path, r.status, c.status]).toEqual([path, status, status]);
      expect(c.body.email).toBe(email);
      expect(r.body.email).toBe(email);
      if (method !== 'put') expect(noReadAfter(queries, write)).toBe(true);
      expect(sortKeys(c.body)).toEqual(sortKeys(r.body));
    }
  });
});
