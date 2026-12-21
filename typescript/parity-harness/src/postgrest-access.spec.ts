/**
 * PostgREST access boundary on one @apso/crud app (apso-packages#50, #153).
 *
 * The app accepts the PostgREST dialect only. The options.query.join
 * allowlist governs every PostgREST embed `select=...,rel(...)`. An allowed
 * relation is embedded. A relation outside the allowlist is refused with a
 * 400. The engine does not drop it silently. The cases run against the real
 * engine and a real in-memory sqlite DB, through the service and over HTTP.
 */
import { BadRequestException, INestApplication } from '@nestjs/common';
import request from 'supertest';
import { setAcceptedDialects } from '@apso/crud';
import { TypeOrmCrudService } from '@apso/crud-typeorm';
import { PostgrestRequestParser } from '@apso/postgrest-request';
import type { ParsedRequest, CrudRequestOptions } from '@apso/crud-core';
import { bootApp } from './harness';
import { AuthorController, AuthorService, ScopedAuthorController } from './controllers.apso';
import { Author } from './entities';

describe('PostgREST access boundary: the join allowlist governs each embed', () => {
  let app: INestApplication;
  let service: TypeOrmCrudService<Author>;

  beforeAll(async () => {
    app = await bootApp([AuthorController, ScopedAuthorController], [AuthorService]);
    service = app.get(AuthorService);
  });

  afterAll(async () => {
    await app?.close();
    setAcceptedDialects();
  });

  const postgrestEmbed = (opts: CrudRequestOptions): ParsedRequest =>
    new PostgrestRequestParser(opts).parse({ select: 'id,posts(id,title)' });

  async function rowsOf(r: ParsedRequest): Promise<Author[]> {
    const res = await service.getMany(r);
    return (Array.isArray(res) ? res : (res as any).data) as Author[];
  }

  it('[153.1] embeds an allowlisted relation on an app that accepts PostgREST only', async () => {
    const rows = await rowsOf(postgrestEmbed({ query: { join: { posts: {} } } }));
    expect(rows.length).toBeGreaterThan(0);
    for (const a of rows) expect(Array.isArray((a as any).posts)).toBe(true);
  });

  it('[153.2] refuses a PostgREST embed when the join allowlist is empty', async () => {
    const call = rowsOf(postgrestEmbed({ query: { join: {} } }));
    await expect(call).rejects.toThrow(BadRequestException);
    await expect(call).rejects.toThrow("'posts' cannot be embedded here. Embeddable relations: none.");
  });

  it('[153.3] refuses a PostgREST embed of a relation that the join allowlist omits', async () => {
    const call = rowsOf(postgrestEmbed({ query: { join: { 'posts.comments': {} } } }));
    await expect(call).rejects.toThrow(BadRequestException);
    await expect(call).rejects.toThrow(
      "'posts' cannot be embedded here. Embeddable relations: posts.comments.",
    );
  });

  it('[153.4] refuses a nested embed outside the scoped controller allowlist over HTTP', async () => {
    const res = await request(app.getHttpServer()).get('/scoped-authors?select=id,posts(id,comments(id))');
    expect(res.status).toBe(400);
    expect(res.body.message).toBe("'posts.comments' cannot be embedded here. Embeddable relations: posts.");
  });

  it('[153.11] returns embedded posts over HTTP on the PostgREST-only app', async () => {
    const res = await request(app.getHttpServer()).get('/authors?select=id,posts(id,title)&limit=2');
    expect(res.status).toBe(200);
    expect(res.body).toEqual([
      {
        id: 1,
        posts: [
          { id: 1, title: 'Intro to CRUD' },
          { id: 2, title: 'Advanced Joins' },
        ],
      },
      { id: 2, posts: [{ id: 3, title: 'Draft thoughts' }] },
    ]);
  });
});
