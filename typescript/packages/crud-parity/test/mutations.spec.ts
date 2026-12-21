/**
 * Mutation routes on the @apso/crud app, which accepts the PostgREST dialect
 * only (#154). A deterministic sequence of writes runs on a seeded pglite
 * schema, and each step answers a fixed status and body. These are the values
 * the @nestjsx/crud 4.5.0 reference app returned for the same sequence, except
 * createdAt on create and replace: @apso/crud echoes the posted UTC instant as
 * is (#44). Covers createOne, createMany (bulk), updateOne (PATCH),
 * replaceOne (PUT), deleteOne, their error paths, route exclusion, and
 * guarded mutations.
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

let candApp: INestApplication;
let candDs: DataSource;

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

interface Step {
  id: string;
  method: 'post' | 'patch' | 'put' | 'delete';
  path: string;
  body?: unknown;
  headers?: Record<string, string>;
}

/**
 * A seeded or stored timestamp column reads back through the server's local
 * timezone: the stored UTC wall-clock time is read as local time. at() gives
 * that read-back value, so the fixed values hold on a machine in any timezone.
 */
const at = (stored: string): string => new Date(stored.slice(0, -1)).toISOString();

/** Applied in order. */
const STEPS: Step[] = [
  {
    id: 'create-one',
    method: 'post',
    path: '/posts',
    body: { title: 'Parity Post', body: 'created by suite', views: 1, published: false, authorId: 1, createdAt: '2026-07-04T00:00:00.000Z', score: '4.00' },
  },
  {
    id: 'create-one-null-body-field',
    method: 'post',
    path: '/posts',
    body: { title: 'Null body', body: null, views: 2, published: true, authorId: 2, createdAt: '2026-07-05T00:00:00.000Z', score: '5.00' },
  },
  {
    id: 'create-many-bulk',
    method: 'post',
    path: '/posts/bulk',
    body: {
      bulk: [
        { title: 'Bulk A', views: 10, published: false, authorId: 3, createdAt: '2026-07-06T00:00:00.000Z', score: '6.00' },
        { title: 'Bulk B', views: 20, published: true, authorId: 1, createdAt: '2026-07-07T00:00:00.000Z', score: '7.00' },
      ],
    },
  },
  { id: 'create-invalid-missing-notnull', method: 'post', path: '/posts', body: { views: 5 } },
  { id: 'update-patch', method: 'patch', path: '/posts/1', body: { views: 111 } },
  { id: 'update-patch-missing', method: 'patch', path: '/posts/404', body: { views: 1 } },
  {
    id: 'replace-put',
    method: 'put',
    path: '/posts/2',
    body: { id: 2, title: 'Replaced Moths', body: 'replaced', views: 300, published: false, authorId: 2, createdAt: '2026-07-08T00:00:00.000Z', score: '8.00' },
  },
  { id: 'delete-one', method: 'delete', path: '/posts/6' },
  { id: 'delete-missing', method: 'delete', path: '/posts/404' },
  // Route exclusion: deleteOneBase and createManyBase are excluded on
  // secure-posts in BOTH configs; whatever the reference answers (404), the
  // candidate must answer identically.
  {
    id: 'excluded-delete-route',
    method: 'delete',
    path: '/secure-posts/1',
    headers: { 'x-test-auth': 'letmein' },
  },
  {
    id: 'excluded-bulk-route',
    method: 'post',
    path: '/secure-posts/bulk',
    body: { bulk: [{ title: 'x', views: 0, published: false, authorId: 1, createdAt: '2026-07-10T00:00:00.000Z', score: '0.10' }] },
    headers: { 'x-test-auth': 'letmein' },
  },
  // Guarded mutations
  {
    id: 'auth-create-denied',
    method: 'post',
    path: '/secure-posts',
    body: { title: 'denied', views: 0, published: false, authorId: 1 },
  },
  {
    id: 'auth-create-allowed',
    method: 'post',
    path: '/secure-posts',
    body: { title: 'allowed', views: 7, published: false, authorId: 1, createdAt: '2026-07-09T00:00:00.000Z', score: '9.00' },
    headers: { 'x-test-auth': 'letmein' },
  },
  {
    id: 'auth-patch-allowed',
    method: 'patch',
    path: '/secure-posts/3',
    body: { views: 1000 },
    headers: { 'x-test-auth': 'letmein' },
  },
  // --- corpus expansion (#22 handoff): writes depth ---
  { id: 'bulk-empty-array', method: 'post', path: '/posts/bulk', body: { bulk: [] } },
  {
    id: 'create-extra-unknown-field',
    method: 'post',
    path: '/posts',
    body: { title: 'Extra field', views: 3, published: false, authorId: 1, createdAt: '2026-07-01T00:00:00.000Z', score: '1.00', notAColumn: 'ignored?' },
  },
  {
    id: 'patch-id-mismatch-in-body',
    method: 'patch',
    path: '/posts/1',
    body: { id: 999, views: 123 },
  },
  // auth.persist: authorId must be forced to 1 regardless of posted body
  {
    id: 'scoped-create-persist-overrides-body',
    method: 'post',
    path: '/scoped-posts',
    body: { title: 'Persisted scope', views: 9, published: false, authorId: 3, createdAt: '2026-07-02T00:00:00.000Z', score: '2.00' },
  },
  {
    id: 'scoped-patch-out-of-scope',
    method: 'patch',
    path: '/scoped-posts/2',
    body: { views: 55555 },
  },
  {
    id: 'scoped-bulk-persist',
    method: 'post',
    path: '/scoped-posts/bulk',
    body: { bulk: [{ title: 'Scoped bulk', views: 4, published: true, authorId: 2, createdAt: '2026-07-03T00:00:00.000Z', score: '3.00' }] },
  },
];

interface Expected {
  status: number;
  body: unknown;
}

/** The fixed answer of each step. */
const EXPECTED: Record<string, Expected> = {
  'create-one': { status: 201, body: { title: 'Parity Post', body: 'created by suite', views: 1, published: false, createdAt: '2026-07-04T00:00:00.000Z', score: '4.00', authorId: 1, id: 7 } },
  'create-one-null-body-field': { status: 201, body: { title: 'Null body', body: null, views: 2, published: true, createdAt: '2026-07-05T00:00:00.000Z', score: '5.00', authorId: 2, id: 8 } },
  'create-many-bulk': { status: 201, body: [{ title: 'Bulk A', views: 10, published: false, createdAt: '2026-07-06T00:00:00.000Z', score: '6.00', authorId: 3, body: null, id: 9 }, { title: 'Bulk B', views: 20, published: true, createdAt: '2026-07-07T00:00:00.000Z', score: '7.00', authorId: 1, body: null, id: 10 }] },
  'create-invalid-missing-notnull': { status: 500, body: { statusCode: 500, message: 'Internal server error' } },
  'update-patch': { status: 200, body: { id: 1, title: 'Notes on the Engine', body: 'analytical engine notes', views: 111, published: true, createdAt: at('2026-01-01T10:00:00.000Z'), score: '10.50', authorId: 1 } },
  'update-patch-missing': { status: 404, body: { statusCode: 404, message: 'Post not found', error: 'Not Found' } },
  'replace-put': { status: 200, body: { title: 'Replaced Moths', body: 'replaced', views: 300, published: false, authorId: 2, createdAt: '2026-07-08T00:00:00.000Z', score: '8.00', id: 2 } },
  'delete-one': { status: 500, body: { statusCode: 500, message: 'Internal server error' } },
  'delete-missing': { status: 404, body: { statusCode: 404, message: 'Post not found', error: 'Not Found' } },
  'excluded-delete-route': { status: 404, body: { statusCode: 404, message: 'Cannot DELETE /secure-posts/1', error: 'Not Found' } },
  'excluded-bulk-route': { status: 404, body: { statusCode: 404, message: 'Cannot POST /secure-posts/bulk', error: 'Not Found' } },
  'auth-create-denied': { status: 401, body: { statusCode: 401, message: 'Unauthorized' } },
  'auth-create-allowed': { status: 201, body: { title: 'allowed', views: 7, published: false, createdAt: '2026-07-09T00:00:00.000Z', score: '9.00', authorId: 1, body: null, id: 12 } },
  'auth-patch-allowed': { status: 200, body: { id: 3, title: 'On Computable Numbers', body: 'entscheidungsproblem', views: 1000, published: true, createdAt: at('2026-03-20T08:15:00.000Z'), score: '99.99', authorId: 3 } },
  'bulk-empty-array': { status: 400, body: { statusCode: 400, message: ['bulk should not be empty'], error: 'Bad Request' } },
  'create-extra-unknown-field': { status: 201, body: { title: 'Extra field', views: 3, published: false, createdAt: '2026-07-01T00:00:00.000Z', score: '1.00', authorId: 1, body: null, id: 13 } },
  'patch-id-mismatch-in-body': { status: 200, body: { id: 1, title: 'Notes on the Engine', body: 'analytical engine notes', views: 123, published: true, createdAt: at('2026-01-01T10:00:00.000Z'), score: '10.50', authorId: 1 } },
  'scoped-create-persist-overrides-body': { status: 201, body: { title: 'Persisted scope', views: 9, published: false, createdAt: '2026-07-02T00:00:00.000Z', score: '2.00', authorId: 1, body: null, id: 14 } },
  'scoped-patch-out-of-scope': { status: 404, body: { statusCode: 404, message: 'Post not found', error: 'Not Found' } },
  'scoped-bulk-persist': { status: 201, body: [{ title: 'Scoped bulk', views: 4, published: true, createdAt: '2026-07-03T00:00:00.000Z', score: '3.00', authorId: 1, body: null, id: 15 }] },
};

const AUTHORS = [
  { id: 1, name: 'Ada Lovelace', email: 'ada@example.com', active: true, age: 36 },
  { id: 2, name: 'Grace Hopper', email: 'GRACE@example.com', active: true, age: 85 },
  { id: 3, name: 'alan turing', email: 'alan@example.com', active: false, age: 41 },
];

const COMMENTS = [
  { id: 1, text: 'brilliant', likes: 5, postId: 1 },
  { id: 2, text: 'Fascinating read', likes: 12, postId: 1 },
  { id: 3, text: 'found a moth', likes: 3, postId: 2 },
  { id: 4, text: 'UNDECIDABLE', likes: 40, postId: 3 },
  { id: 5, text: 'halting problem', likes: 0, postId: 3 },
  { id: 6, text: 'needs more detail', likes: 1, postId: 4 },
  { id: 7, text: 'compile this', likes: 7, postId: 5 },
  { id: 8, text: 'great movie too', likes: 2, postId: 6 },
  { id: 9, text: 'second thoughts', likes: 4, postId: 6 },
  { id: 10, text: 'Third opinion', likes: 6, postId: 3 },
  { id: 11, text: 'moth was real', likes: 9, postId: 2 },
  { id: 12, text: 'archived note', likes: 0, postId: 1 },
];

/** /posts?order=id.asc after the full sequence, in the order the response gives. */
const FINAL_POSTS = [
  { id: 1, title: 'Notes on the Engine', body: 'analytical engine notes', views: 123, published: true, createdAt: at('2026-01-01T10:00:00.000Z'), score: '10.50', authorId: 1 },
  { id: 2, title: 'Replaced Moths', body: 'replaced', views: 300, published: false, createdAt: at('2026-07-08T00:00:00.000Z'), score: '8.00', authorId: 2 },
  { id: 3, title: 'On Computable Numbers', body: 'entscheidungsproblem', views: 1000, published: true, createdAt: at('2026-03-20T08:15:00.000Z'), score: '99.99', authorId: 3 },
  { id: 4, title: 'engine internals', body: 'lowercase title case test', views: 10, published: false, createdAt: at('2026-03-20T08:15:00.000Z'), score: '10.50', authorId: 1 },
  { id: 5, title: 'Compilers 101', body: 'flow-matic history', views: 250, published: false, createdAt: at('2026-05-05T23:59:59.000Z'), score: '0.00', authorId: 2 },
  { id: 6, title: 'Imitation Game', body: null, views: 0, published: true, createdAt: at('2026-06-30T00:00:01.000Z'), score: '55.10', authorId: 3 },
  { id: 7, title: 'Parity Post', body: 'created by suite', views: 1, published: false, createdAt: at('2026-07-04T00:00:00.000Z'), score: '4.00', authorId: 1 },
  { id: 8, title: 'Null body', body: null, views: 2, published: true, createdAt: at('2026-07-05T00:00:00.000Z'), score: '5.00', authorId: 2 },
  { id: 9, title: 'Bulk A', body: null, views: 10, published: false, createdAt: at('2026-07-06T00:00:00.000Z'), score: '6.00', authorId: 3 },
  { id: 10, title: 'Bulk B', body: null, views: 20, published: true, createdAt: at('2026-07-07T00:00:00.000Z'), score: '7.00', authorId: 1 },
  { id: 12, title: 'allowed', body: null, views: 7, published: false, createdAt: at('2026-07-09T00:00:00.000Z'), score: '9.00', authorId: 1 },
  { id: 13, title: 'Extra field', body: null, views: 3, published: false, createdAt: at('2026-07-01T00:00:00.000Z'), score: '1.00', authorId: 1 },
  { id: 14, title: 'Persisted scope', body: null, views: 9, published: false, createdAt: at('2026-07-02T00:00:00.000Z'), score: '2.00', authorId: 1 },
  { id: 15, title: 'Scoped bulk', body: null, views: 4, published: true, createdAt: at('2026-07-03T00:00:00.000Z'), score: '3.00', authorId: 1 },
];

/** The same rows with their author and comments embedded. */
const FINAL_POSTS_EMBEDDED = FINAL_POSTS.map((p) => ({
  ...p,
  author: AUTHORS.find((a) => a.id === p.authorId),
  comments: COMMENTS.filter((c) => c.postId === p.id),
}));

/** Sort each embedded comments array by id; keep the root row order. */
const sortComments = (rows: any[]): any[] =>
  rows.map((r) => (Array.isArray(r.comments) ? { ...r, comments: [...r.comments].sort((a: any, b: any) => a.id - b.id) } : r));

beforeAll(async () => {
  candDs = await createSeededDataSource('cand');

  const candModule = await Test.createTestingModule({
    imports: [buildApsoModule(async () => candDs)],
  })
    .setLogger(console)
    .compile();
  candApp = candModule.createNestApplication();
  setAcceptedDialects(['postgrest']);
  // Listen on 127.0.0.1, where supertest connects, so no other local process
  // that holds the same port number can answer (seen as a stray 401).
  await candApp.listen(0, '127.0.0.1');
});

afterAll(async () => {
  setAcceptedDialects();
  await candApp?.close();
  if (candDs?.isInitialized) await candDs.destroy();
});

describe('mutation routes', () => {
  // Sequential and order-dependent: each step mutates state that later steps
  // (and the final state check) depend on. it.each preserves order under
  // --runInBand.
  it.each(STEPS.map((s) => [s.id, s] as [string, Step]))('%s', async (_id, s) => {
    const res = await (request(candApp.getHttpServer()) as any)
      [s.method](s.path)
      .set(s.headers ?? {})
      .send(s.body as any);

    const want = EXPECTED[s.id];
    expect({ status: res.status, body: sortKeys(res.body) }).toEqual({ status: want.status, body: sortKeys(want.body) });
  });

  it('final state after the full sequence', async () => {
    for (const [path, expected] of [
      ['/posts?order=id.asc', FINAL_POSTS],
      ['/posts?select=*,author(*),comments(*)&order=id.asc', FINAL_POSTS_EMBEDDED],
    ] as Array<[string, any[]]>) {
      const res = await request(candApp.getHttpServer()).get(path);
      expect({ path, status: res.status }).toEqual({ path, status: 200 });
      expect(sortKeys(sortComments(res.body))).toEqual(sortKeys(expected));
    }
  });
});
