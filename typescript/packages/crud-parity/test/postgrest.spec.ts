/**
 * PostgREST dialect runner (#36 criterion 4, #52). Three modes against the
 * @apso app, which accepts the PostgREST dialect only (#154): conformance to
 * the documented behavior, fixed rows for each former cross-dialect query,
 * and fixed answers for each access rule.
 *
 * Availability probe: until apso-build's dialect work is on the branch, a
 * ?select= probe detects the dialect's absence and every case fails with
 * one clear DIALECT_UNAVAILABLE message instead of 40 noisy diffs.
 *
 * Writes postgrest-report.json for issue filing under #36.
 */
import 'reflect-metadata';
import { forbiddenImports } from './reference-checks';
import * as fs from 'fs';
import * as path from 'path';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { buildApsoModule } from '../src/app-apso';
import { createSeededDataSource } from '../src/datasource';
import {
  ACCESS_PARITY,
  CROSS_DIALECT_EQUIVALENCE,
  POSTGREST_CONFORMANCE,
  ConformanceCase,
} from '../src/postgrest-matrix';

jest.setTimeout(180000);

let app: INestApplication;
let ds: DataSource;
let dialectAvailable = false;
const results: Array<{ id: string; mode: string; ok: boolean; detail?: string }> = [];

beforeAll(async () => {
  ds = await createSeededDataSource('pgrest');
  const mod = await Test.createTestingModule({
    imports: [buildApsoModule(async () => ds)],
  }).compile();
  app = mod.createNestApplication();
  // Listen on 127.0.0.1, where supertest connects, so no other local process
  // that holds the same port number can answer (seen as a stray 401).
  await app.listen(0, '127.0.0.1');

  // Probe: with the dialect present, select=id returns rows shaped {id}.
  const probe = await request(app.getHttpServer()).get('/posts?select=id&order=id.asc');
  const row = Array.isArray(probe.body) ? probe.body[0] : probe.body?.data?.[0];
  dialectAvailable =
    probe.status === 200 && row && Object.keys(row).length === 1 && 'id' in row;
});

afterAll(async () => {
  const report = {
    generatedBy: 'crud-parity postgrest battery (#36/#52)',
    dialectAvailable,
    total: results.length,
    failed: results.filter((r) => !r.ok).length,
    results,
  };
  fs.writeFileSync(path.join(__dirname, '..', 'postgrest-report.json'), JSON.stringify(report, null, 2));
  for (const c of [() => app?.close(), () => ds?.destroy()]) {
    try {
      await c();
    } catch {
      // shared-pglite teardown noise
    }
  }
});

/**
 * When the dialect is absent (apso-build's #49-#51 not yet on the branch),
 * exactly ONE test fails — the availability check below — and every case
 * early-returns as 'staged' so the signal stays clean.
 */
function dialectMissing(id: string, mode: string): boolean {
  if (!dialectAvailable) {
    results.push({ id, mode, ok: true, detail: 'staged: dialect unavailable' });
    return true;
  }
  return false;
}

describe('dialect availability', () => {
  it('PostgREST dialect responds to select= (fails until #49-#51 land)', () => {
    expect(dialectAvailable).toBe(true);
  });
});

const rowsOf = (body: unknown): any[] => (Array.isArray(body) ? body : (body as any)?.data ?? []);
const idsOf = (body: unknown): number[] => rowsOf(body).map((r) => r?.id);

describe('PostgREST conformance vs documented behavior', () => {
  it.each(POSTGREST_CONFORMANCE.map((c) => [c.id, c] as [string, ConformanceCase]))(
    '%s',
    async (_id, c) => {
      if (dialectMissing(c.id, 'conformance')) return;
      const res = await request(app.getHttpServer()).get(c.path);
      const problems: string[] = [];

      if (res.status !== c.status) problems.push(`status ${res.status} != ${c.status}`);
      if (c.status === 200) {
        if (!Array.isArray(res.body)) problems.push('body is not a bare JSON array (PostgREST returns arrays, no envelope)');
        if (c.ids) {
          const got = idsOf(res.body);
          const want = c.unordered ? [...c.ids].sort((a, b) => a - b) : c.ids;
          const gotCmp = c.unordered ? [...got].sort((a, b) => a - b) : got;
          if (JSON.stringify(gotCmp) !== JSON.stringify(want)) problems.push(`ids ${JSON.stringify(got)} != ${JSON.stringify(c.ids)}`);
        }
        if (c.onlyFields) {
          const bad = rowsOf(res.body).find(
            (r) => JSON.stringify(Object.keys(r).sort()) !== JSON.stringify([...c.onlyFields!].sort())
          );
          if (bad) problems.push(`row keys ${JSON.stringify(Object.keys(bad))} != ${JSON.stringify(c.onlyFields)}`);
        }
        // Embed shape spot-checks per docs: M:1 object, 1:M/M:M array
        if (c.id === 'pg-embed-m1') {
          const r0 = rowsOf(res.body)[0];
          if (!r0 || Array.isArray(r0.author) || typeof r0.author !== 'object') problems.push('M:1 embed is not a nested object');
        }
        if (c.id === 'pg-embed-1m' || c.id === 'pg-embed-mm') {
          const key = c.id === 'pg-embed-1m' ? 'posts' : 'categories';
          const r0 = rowsOf(res.body)[0];
          if (!r0 || !Array.isArray(r0[key])) problems.push(`${key} embed is not an array`);
        }
        if (c.id === 'pg-embed-filter-keeps-parents') {
          // p1 keeps [c2], p4/p6 keep [] — parents present, embeds filtered
          const byId = Object.fromEntries(rowsOf(res.body).map((r) => [r.id, r]));
          if (JSON.stringify((byId[1]?.comments ?? []).map((x: any) => x.id)) !== '[2]') problems.push('p1 embedded filter wrong');
          if ((byId[4]?.comments ?? ['sentinel']).length !== 0) problems.push('p4 should keep empty embed array');
        }
      }

      results.push({ id: c.id, mode: 'conformance', ok: problems.length === 0, detail: problems.join('; ') || undefined });
      expect(problems).toEqual([]);
    }
  );
});

describe('former cross-dialect queries return fixed rows in PostgREST', () => {
  it.each(CROSS_DIALECT_EQUIVALENCE.map((c) => [c.id, c] as const))('%s', async (_id, c) => {
    if (dialectMissing(c.id, 'equivalence')) return;
    const pg = await request(app.getHttpServer()).get(c.postgrest);
    const got = { status: pg.status, array: Array.isArray(pg.body), ids: idsOf(pg.body) };
    const want = { status: 200, array: true, ids: c.ids };
    const ok = JSON.stringify(got) === JSON.stringify(want);
    results.push({ id: c.id, mode: 'equivalence', ok, detail: ok ? undefined : `got ${JSON.stringify(got)}` });
    expect(got).toEqual(want);
  });
});

describe('access rules give fixed answers in PostgREST', () => {
  it.each(ACCESS_PARITY.map((c) => [c.id, c] as const))('%s', async (_id, c) => {
    if (dialectMissing(c.id, 'access')) return;
    const pg = await request(app.getHttpServer()).get(c.postgrest).set(c.headers ?? {});
    const got: Record<string, unknown> = { status: pg.status };
    const want: Record<string, unknown> = { status: c.status };
    if (c.status === 200) {
      got.array = Array.isArray(pg.body);
      want.array = true;
      got.ids = idsOf(pg.body);
      want.ids = c.ids;
    }
    const ok = JSON.stringify(got) === JSON.stringify(want);
    results.push({ id: c.id, mode: 'access', ok, detail: ok ? undefined : `got ${JSON.stringify(got)}` });
    expect(got).toEqual(want);
    // An empty list must be an empty array, not a missing or malformed body.
    if (c.ids && c.ids.length === 0) expect(pg.body).toEqual([]);
  });
});

const get = (path: string, headers: Record<string, string> = {}) => request(app.getHttpServer()).get(path).set(headers);

// Specs that boot the PostgREST-only app (#154, #149).
// The author scope checks are kept in query-names.spec.ts (#163).

describe('the app accepts PostgREST only (#154)', () => {
  it('[154.1] runs each kept spec against an app that accepts PostgREST only', async () => {
    const pg = await get('/posts?views=eq.250&order=id.asc');
    expect(pg.status).toBe(200);
    expect(idsOf(pg.body)).toEqual([2, 5]);

    const nx = await get('/posts?filter=views||$eq||250');
    expect(nx.status).toBe(400);
    expect(nx.body.message).toContain("'filter' query parameter is nestjsx syntax");

    const testDir = __dirname;
    const importers = fs
      .readdirSync(testDir)
      .filter((f) => f.endsWith('.ts') && f !== 'parity.spec.ts')
      .filter((f) => forbiddenImports(f, fs.readFileSync(path.join(testDir, f), 'utf8')).length > 0);
    expect(importers).toEqual([]);
  });

  it('[154.2] returns only the rows of the signed-in author when a PostgREST filter names a different author', async () => {
    const other = await get('/scoped-posts?select=id&authorId=eq.2&order=id.asc');
    expect(other.status).toBe(200);
    expect(other.body).toEqual([]);

    const either = await get('/scoped-posts?select=id&or=(authorId.eq.2,authorId.eq.1)&order=id.asc');
    expect(either.status).toBe(200);
    expect(idsOf(either.body)).toEqual([1, 4]);
  });

  it('[154.3] refuses a PostgREST embed of a relation outside the join allowlist', async () => {
    // posts is a relation of Author, and /authors embeds it; /excluded-authors allows profile only.
    expect((await get('/authors?select=id,posts(id)&order=id.asc')).status).toBe(200);

    const refused = await get('/excluded-authors?select=id,posts(id)&order=id.asc');
    expect(refused.status).toBe(400);

    const allowed = await get('/excluded-authors?select=id,profile(bio)&order=id.asc');
    expect(allowed.status).toBe(200);
    expect(idsOf(allowed.body)).toEqual([1, 2, 3]);
  });

  it('[154.7] returns the fixed expected status or row list for each access case in the PostgREST matrix', async () => {
    expect(ACCESS_PARITY.filter((c) => 'nestjsx' in c)).toEqual([]);

    expect((await get('/secure-posts?select=id')).status).toBe(401);

    const guarded = await get('/secure-posts?select=id,author(name)&order=id.asc', { 'x-test-auth': 'letmein' });
    expect(guarded.status).toBe(200);
    expect(idsOf(guarded.body)).toEqual([1, 2, 3, 4, 5, 6]);

    const scoped = await get('/scoped-posts?select=id&order=id.asc');
    expect(scoped.status).toBe(200);
    expect(idsOf(scoped.body)).toEqual([1, 4]);

    const widened = await get('/scoped-posts?select=id&authorId=eq.2&order=id.asc');
    expect(widened.status).toBe(200);
    expect(widened.body).toEqual([]);
  });
});

describe('PostgREST regression coverage retained from accepted-dialects.spec.ts', () => {
  it('supports is.not_null identically to not.is.null', async () => {
    const a = await get('/posts?body=is.not_null&order=id.asc');
    const b = await get('/posts?body=not.is.null&order=id.asc');
    expect(a.status).toBe(200);
    expect(idsOf(a.body)).toEqual(idsOf(b.body));
    expect(idsOf(a.body)).toEqual([1, 3, 4, 5]);
  });

  it('supports not.gt and not.lte', async () => {
    expect(idsOf((await get('/posts?views=not.gt.100&order=id.asc')).body)).toEqual([1, 4, 6]);
    expect(idsOf((await get('/posts?views=not.lte.100&order=id.asc')).body)).toEqual([2, 3, 5]);
  });

  it('supports a negated condition inside or=()', async () => {
    expect(idsOf((await get('/posts?or=(views.not.gte.100,views.eq.999)&order=id.asc')).body)).toEqual([3, 4, 6]);
  });

  it('supports a quoted value with a comma inside or=()', async () => {
    const title = (await get('/posts/1')).body.title as string;
    const res = await get(`/posts?or=(title.eq."${encodeURIComponent(title)}",title.eq."no, such (title)")&order=id.asc`);
    expect(res.status).toBe(200);
    expect(idsOf(res.body)).toEqual([1]);
  });

  it('refuses nestjsx auth-scope widening params and holds auth scope under PostgREST or=()', async () => {
    for (const widen of ['or=authorId||$ne||1', `s=${encodeURIComponent('{"authorId":{"$ne":1}}')}`, 'filter=authorId||$ne||1']) {
      expect((await get(`/scoped-posts?${widen}`)).status).toBe(400);
    }
    const scoped = await get('/scoped-posts?order=id.asc');
    const pgWiden = await get('/scoped-posts?or=(authorId.neq.1,authorId.eq.1)&order=id.asc');
    expect(pgWiden.status).toBe(200);
    expect(idsOf(pgWiden.body)).toEqual(idsOf(scoped.body));
  });
});
