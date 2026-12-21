/**
 * #106: the @Crud options @apso/crud used to accept and ignore. Each scenario
 * of features/106.feature is one test, named by its scenario ID, and runs on
 * its own freshly seeded schema so no test sees another test's writes.
 *
 * The app is @apso/crud and accepts the PostgREST dialect only (#154). Each
 * test asserts fixed values. They are the values the @nestjsx/crud 4.5.0
 * reference app returned for the same options, except where the two
 * libraries differ on purpose (see README.md, "Accepted divergences").
 */
import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { setAcceptedDialects } from '@apso/crud';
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

/** The @apso/crud app on a fresh schema named after the scenario. */
async function boot(schema: string, extra: Record<string, unknown> = {}): Promise<Booted> {
  const ds = await createSeededDataSource(schema, extra);
  const module = await Test.createTestingModule({ imports: [buildApsoModule(async () => ds)] }).compile();
  const app = module.createNestApplication();
  setAcceptedDialects(['postgrest']);
  // Listen on 127.0.0.1, where supertest connects, so no other local process
  // that holds the same port number can answer (seen as a stray 401).
  await app.listen(0, '127.0.0.1');
  const out = { app, ds, schema };
  booted.push(out);
  return out;
}

afterAll(async () => {
  setAcceptedDialects();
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

// Fixed reads of the seeded authors with email excluded and active persisted.
const ADA = { id: 1, name: 'Ada Lovelace', active: true, age: 36 };
const AUTHORS_NO_EMAIL = [{ id: 1, name: 'Ada Lovelace', active: true, age: 36 }, { id: 2, name: 'Grace Hopper', active: true, age: 85 }, { id: 3, name: 'alan turing', active: false, age: 41 }];
const AUTHORS_WITH_PROFILE = [{ id: 1, name: 'Ada Lovelace', active: true, age: 36, profile: { id: 1, bio: 'First programmer', website: 'https://ada.dev', authorId: 1 } }, { id: 2, name: 'Grace Hopper', active: true, age: 85, profile: { id: 2, bio: 'COBOL pioneer', website: null, authorId: 2 } }, { id: 3, name: 'alan turing', active: false, age: 41, profile: { id: 3, bio: 'Computability', website: 'https://turing.dev', authorId: 3 } }];
const AUTHORS_NAME_ACTIVE = [{ id: 1, name: 'Ada Lovelace', active: true }, { id: 2, name: 'Grace Hopper', active: true }, { id: 3, name: 'alan turing', active: false }];

describe('@Crud query.exclude and query.persist', () => {
  let cand: Booted;
  beforeAll(async () => {
    cand = await boot('opts_reads_cand');
  });

  it('[106.1] leaves an excluded field out of every read', async () => {
    for (const [path, expected] of [
      ['/excluded-authors', AUTHORS_NO_EMAIL],
      ['/excluded-authors/1', ADA],
      ['/excluded-authors?select=*,profile(*)', AUTHORS_WITH_PROFILE],
    ] as Array<[string, unknown]>) {
      const c = await http(cand).get(path);
      expect([path, c.status]).toEqual([path, 200]);
      for (const row of rowsOf(c.body)) {
        expect(row).not.toHaveProperty('email');
        expect(row).toEqual(expect.objectContaining({ id: expect.anything(), name: expect.anything(), active: expect.anything(), age: expect.anything() }));
        if (path.includes('profile')) expect(typeof row.profile).toBe('object');
      }
      expect(sortKeys(c.body)).toEqual(sortKeys(expected));
    }
  });

  it('[106.2] leaves an excluded field out when the request names it in select', async () => {
    const list = await http(cand).get('/excluded-authors?select=name,email');
    const one = await http(cand).get('/excluded-authors/1?select=email');
    expect([list.status, one.status]).toEqual([200, 200]);
    expect(list.body.length).toBeGreaterThan(0);
    for (const row of list.body) expect(keysOf(row)).toEqual(['active', 'id', 'name']);
    expect(keysOf(one.body)).toEqual(['active', 'id']);
    expect(sortKeys(list.body)).toEqual(sortKeys(AUTHORS_NAME_ACTIVE));
    expect(sortKeys(one.body)).toEqual(sortKeys({ id: 1, active: true }));
  });

  it('[106.3] returns a persisted field when the request does not name it in select', async () => {
    const c = await http(cand).get('/excluded-authors?select=name');
    expect(c.status).toBe(200);
    for (const row of c.body) expect(keysOf(row)).toEqual(['active', 'id', 'name']);
    expect(c.body.find((row: any) => row.id === 3)).toMatchObject({ active: false });
    expect(sortKeys(c.body)).toEqual(sortKeys(AUTHORS_NAME_ACTIVE));
  });
});

/*
 * Cache scenarios. @nestjsx/crud 4.5.0 calls
 * builder.cache(builder.getQueryAndParameters(), ms); TypeORM 0.3 ignores an
 * array as the first argument, so under a DataSource built with cache: true
 * the reference app did not cache (accepted divergence, README.md).
 */
describe('@Crud query.cache', () => {
  const list = '/cached-posts?id=eq.1';

  it('[106.4] caches a list query for the configured time', async () => {
    const cand = await boot('opts_cache_list', { cache: true });
    await http(cand).get(list).expect(200);
    await http(cand).get(list + '&limit=1').expect(200);

    await setPostTitle(cand, 1, 'Changed behind the cache');
    expect((await post(cand, 1)).title).toBe('Changed behind the cache');

    const bare = await http(cand).get(list);
    const limited = await http(cand).get(list + '&limit=1');
    expect(bare.body.map((p: any) => p.title)).toEqual(['Notes on the Engine']);
    expect(limited.body.map((p: any) => p.title)).toEqual(['Notes on the Engine']);
  });

  it('[106.10] caches a single-row read for the configured time', async () => {
    const cand = await boot('opts_cache_one', { cache: true });
    await http(cand).get('/cached-posts/1').expect(200);

    await setPostTitle(cand, 1, 'Changed behind the cache');

    const again = await http(cand).get('/cached-posts/1');
    expect(again.status).toBe(200);
    expect(again.body.title).toBe('Notes on the Engine');
  });

  // #154: cache=0 is nestjsx syntax and has no PostgREST form, so the app refuses it.
  it('[106.5] refuses cache=0 as nestjsx syntax on a list and on a single-row read', async () => {
    const cand = await boot('opts_cache_skip', { cache: { alwaysEnabled: true } });
    for (const path of [list + '&cache=0', '/cached-posts/1?cache=0']) {
      const res = await http(cand).get(path);
      expect([path, res.status]).toEqual([path, 400]);
      expect(res.body.message).toContain("'cache' query parameter is nestjsx syntax");
    }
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
    const cand = await boot('opts_pinned_cand');
    const res = await http(cand).patch('/authors/1/posts/1').send({ authorId: 2, views: 7 });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ authorId: 1, views: 7 });
    expect(await post(cand, 1)).toMatchObject({ authorId: 1, views: 7 });

    // A relation object names the column too; it cannot move the row either.
    const viaRelation = await http(cand).patch('/authors/1/posts/1').send({ author: { id: 2 }, views: 9 });
    expect(viaRelation.status).toBe(200);
    expect(await post(cand, 1)).toMatchObject({ authorId: 1, views: 9 });

    const put = await http(cand).put('/authors/1/posts/4').send(put4(2, 11));
    expect(put.status).toBe(200);
    expect(await post(cand, 4)).toMatchObject({ authorId: 1, views: 11 });
  });

  it('[106.7] lets the body override a route parameter when allowParamsOverride is on', async () => {
    const cand = await boot('opts_override_cand');
    // The reference answered 404 here after it had written the row: it re-read
    // with the old route value (README.md). @apso/crud answers 200.
    const patched = await http(cand).patch('/override-authors/1/posts/1').send({ authorId: 2 });
    expect(patched.status).toBe(200);
    expect(patched.body).toMatchObject({ authorId: 2 });
    expect(await post(cand, 1)).toMatchObject({ authorId: 2 });

    await http(cand).put('/override-authors/1/posts/4').send(put4(3, 12));
    expect(await post(cand, 4)).toMatchObject({ authorId: 3, views: 12 });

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
    const cand = await boot('opts_echo_cand');
    const steps: Array<[string, string, Record<string, unknown>, number, unknown]> = [
      ['post', '/excluded-authors', { name: 'Barbara Liskov', email: 'barbara@example.com', active: true, age: 86 }, 201, { name: 'Barbara Liskov', active: true, age: 86, id: 4 }],
      ['patch', '/excluded-authors/1', { age: 37 }, 200, { id: 1, name: 'Ada Lovelace', active: true, age: 37 }],
      ['put', '/excluded-authors/3', { name: 'Alan Turing', email: 'turing@example.com', active: false, age: 41 }, 200, { name: 'Alan Turing', active: false, age: 41, id: 3 }],
    ];
    for (const [method, path, body, status, expected] of steps) {
      const c = await (http(cand) as any)[method](path).send(body);
      expect([path, c.status]).toEqual([path, status]);
      expect(c.body).not.toHaveProperty('email');
      expect(sortKeys(c.body)).toEqual(sortKeys(expected));
      if (method === 'post') expect((await author(cand, c.body.id)).email).toBe('barbara@example.com');
    }
    expect((await author(cand, 3)).email).toBe('turing@example.com');
  });

  it('[106.8] returns the saved row without a second read when returnShallow is on', async () => {
    const cand = await boot('opts_shallow_cand');
    const steps: Array<[string, string, Record<string, unknown>, number, unknown, RegExp]> = [
      ['post', '/shallow-authors', { name: 'Edsger Dijkstra', email: 'edsger@example.com', active: false, age: 72 }, 201, { name: 'Edsger Dijkstra', email: 'edsger@example.com', active: false, age: 72, id: 4 }, /^INSERT INTO "[^"]+"\."authors"/i],
      ['patch', '/shallow-authors/2', { age: 86 }, 200, { id: 2, name: 'Grace Hopper', email: 'GRACE@example.com', active: true, age: 86 }, /^UPDATE "[^"]+"\."authors"/i],
      ['put', '/shallow-authors/3', { name: 'alan turing', email: 'alan@example.com', active: false, age: 42 }, 200, { name: 'alan turing', email: 'alan@example.com', active: false, age: 42, id: 3 }, /^UPDATE "[^"]+"\."authors"/i],
    ];
    for (const [method, path, body, status, expected, write] of steps) {
      let c: any;
      const queries = await logged(cand.ds, async () => {
        c = await (http(cand) as any)[method](path).send(body);
      });
      expect([path, c.status]).toEqual([path, status]);
      if (method !== 'put') expect(noReadAfter(queries, write)).toBe(true);
      expect(sortKeys(c.body)).toEqual(sortKeys(expected));
    }
  });
});
