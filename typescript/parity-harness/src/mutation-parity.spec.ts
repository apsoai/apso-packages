/**
 * Write responses of one @apso/crud app that accepts PostgREST only
 * (apso-packages#22, #45, #153). Each case asserts a fixed expected response.
 * The create and replace cases use non-timestamp columns, so the echo does not
 * depend on the server timezone.
 */
import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { setAcceptedDialects } from '@apso/crud';
import { bootApp } from './harness';
import { AuthorController, ScopedAuthorController, AuthorService } from './controllers.apso';

let app: INestApplication;

beforeAll(async () => {
  app = await bootApp([AuthorController, ScopedAuthorController], [AuthorService]);
});
afterAll(async () => {
  await app?.close();
  setAcceptedDialects();
});

describe('@apso/crud write responses on the PostgREST-only app', () => {
  it('[153.8] echoes a created author', async () => {
    const body = { name: 'Eve', email: 'eve@example.com', age: 33, active: true, plan: 'Pro' };
    const res = await request(app.getHttpServer()).post('/authors').send(body);
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ ...body, id: expect.any(Number) });
  });

  it('[153.9] echoes a replaced author', async () => {
    const body = { name: 'Ada Updated', email: 'ada2@example.com', age: 37, active: false, plan: 'Team' };
    const res = await request(app.getHttpServer()).put('/authors/1').send(body);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ...body, id: 1 });
  });

  it('[153.10] echoes a bulk-created author', async () => {
    const row = { name: 'Zed', email: 'zed@example.com', age: 40, active: true, plan: 'Free' };
    const res = await request(app.getHttpServer()).post('/authors/bulk').send({ bulk: [row] });
    expect(res.status).toBe(201);
    expect(res.body).toEqual([{ ...row, id: expect.any(Number) }]);
  });

  it('[153.6] returns 400 for an empty bulk create', async () => {
    const res = await request(app.getHttpServer()).post('/authors/bulk').send({ bulk: [] });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      statusCode: 400,
      message: ['bulk should not be empty'],
      error: 'Bad Request',
    });
  });

  it('[153.7] returns 400 for a nestjsx join query', async () => {
    const res = await request(app.getHttpServer()).get('/authors?join=posts');
    expect(res.status).toBe(400);
    expect(String(res.body.message).startsWith("The 'join' query parameter is nestjsx syntax")).toBe(true);
  });
});
