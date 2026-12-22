import 'reflect-metadata';
import { Controller, INestApplication, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { TypeOrmModule, InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository, Entity, PrimaryGeneratedColumn, ManyToOne, JoinColumn, Column, Relation } from 'typeorm';
import request from 'supertest';
import { Crud, setAcceptedDialects } from '@apso/crud';
import { TypeOrmCrudService } from '@apso/crud-typeorm';
import { ApPostService, ApPostController, ApAuthorService, ApAuthorController, ApScopedPostController, ApExcludedAuthorController } from '../src/app-apso';
import { ALL_ENTITIES, Author, Post, Profile } from '../src/entities';
import { createSeededDataSource } from '../src/datasource';

jest.setTimeout(180000);
@Entity('optional_author_posts')
class OptionalPost {
  @PrimaryGeneratedColumn() id: number;
  @Column({ nullable: true }) authorId: number | null;
  @ManyToOne(() => Author, { nullable: true })
  @JoinColumn({ name: 'authorId' }) author: Relation<Author> | null;
}
class OptionalService extends TypeOrmCrudService<OptionalPost> {
  constructor(@InjectRepository(OptionalPost) repo: Repository<OptionalPost>) { super(repo); }
}
@Crud({ model: { type: OptionalPost }, query: { join: { author: {} } } })
@Controller('optional-author-posts')
class OptionalController { constructor(public service: OptionalService) {} }
@Crud({ model: { type: Post }, query: { join: { missingRelation: {} } } })
@Controller('metadata-posts')
class MetadataController { constructor(public service: ApPostService) {} }
@Crud({ model: { type: Post }, query: { join: { author: { allow: ['name'] } } } })
@Controller('limited-posts')
class LimitedController { constructor(public service: ApPostService) {} }
@Crud({ model: { type: Post }, query: { join: { author: { eager: true } } } })
@Controller('eager-posts')
class EagerController { constructor(public service: ApPostService) {} }

let app: INestApplication;
let ds: DataSource;
const get = (url: string) => request(app.getHttpServer()).get(url);
beforeAll(async () => {
  ds = await createSeededDataSource('relation_rules', { entities: [...ALL_ENTITIES, OptionalPost] });
  await ds.getRepository(Author).update(1, { name: 'Alice' });
  await ds.getRepository(Author).update(2, { name: 'Bob' });
  await ds.getRepository(Profile).update({ authorId: 1 }, { bio: 'Alpha' });
  await ds.getRepository(Profile).update({ authorId: 2 }, { bio: 'Beta' });
  await ds.query('INSERT INTO "relation_rules"."optional_author_posts" ("id", "authorId") VALUES (1, 1), (7, NULL)');
  @Module({
    imports: [
      TypeOrmModule.forRootAsync({ useFactory: () => ({}) as any, dataSourceFactory: async () => ds }),
      TypeOrmModule.forFeature([...ALL_ENTITIES, OptionalPost]),
    ],
    controllers: [ApPostController, ApAuthorController, ApScopedPostController, ApExcludedAuthorController,
      MetadataController, LimitedController, OptionalController, EagerController],
    providers: [ApPostService, ApAuthorService, OptionalService],
  })
  class RuleModule {}
  const mod = await Test.createTestingModule({ imports: [RuleModule] }).compile();
  app = mod.createNestApplication();
  setAcceptedDialects(['postgrest']);
  await app.listen(0, '127.0.0.1');
});
afterAll(async () => { if (app) await app.close(); if (ds?.isInitialized) await ds.destroy(); });
it('[170.1] orders without selecting the relation', async () => {
  const r = await get('/posts?select=id&id=in.(1,2)&order=author(name).desc,id.asc');
  expect(r.status).toBe(200); expect(r.body).toEqual([{ id: 2 }, { id: 1 }]);
});
it('[170.2] rejects an unfiltered inner embed', async () => {
  const r = await get('/posts?select=id,comments!inner(id)&order=id.asc');
  expect(r.status).toBe(400); expect(r.body.message).toContain('comments');
});
it('[170.3] retains filtered inner counts', async () => {
  const r = await get('/posts?select=id,comments!inner(id)&comments.likes=gt.5&limit=2&order=id.asc').set('Prefer', 'count=exact');
  expect(r.status).toBe(206); expect(r.body.map((p: any) => p.id)).toEqual([1,2]);
  expect(r.headers['content-range']).toBe('0-1/4');
  expect(r.body.every((p: any) => p.comments.length > 0)).toBe(true);
});
it('[170.4] rejects invalid relation query /excluded-authors?select=id&order=posts(title).asc', async () => {
  const r = await get('/excluded-authors?select=id&order=posts(title).asc');
  expect(r.status).toBe(400);
  expect(r.body.message).toContain('posts');
});
it('[170.5] rejects invalid relation query /posts?select=id&order=author(missingColumn).asc', async () => {
  const r = await get('/posts?select=id&order=author(missingColumn).asc');
  expect(r.status).toBe(400);
  expect(r.body.message).toContain('missingColumn');
});
it('[170.6] rejects invalid relation query /metadata-posts?select=id&order=missingRelation(name).asc', async () => {
  const r = await get('/metadata-posts?select=id&order=missingRelation(name).asc');
  expect(r.status).toBe(400);
  expect(r.body.message).toContain('missingRelation');
});
it('[170.7] rejects invalid relation query /limited-posts?select=id&order=author(email).asc', async () => {
  const r = await get('/limited-posts?select=id&order=author(email).asc');
  expect(r.status).toBe(400);
  expect(r.body.message).toContain('email');
});
it('[170.8] rejects invalid relation query /posts?select=id&order=comments(likes).asc', async () => {
  const r = await get('/posts?select=id&order=comments(likes).asc');
  expect(r.status).toBe(400);
  expect(r.body.message).toContain('comments');
});
it('[170.9] rejects invalid relation query /posts?select=id,comments!inner(id)&id=eq.1', async () => {
  const r = await get('/posts?select=id,comments!inner(id)&id=eq.1');
  expect(r.status).toBe(400);
  expect(r.body.message).toContain('comments');
});
it('[170.10] preserves a null to-one parent', async () => {
  const r = await get('/optional-author-posts?select=id&id=in.(1,7)&order=author(name).asc.nullslast,id.asc');
  expect(r.status).toBe(200); expect(r.body).toEqual([{ id: 1 }, { id: 7 }]);
});
it('[170.11] preserves selection and auth scope', async () => {
  const r = await get('/scoped-posts?select=id,author(name)&order=author(name).desc,id.asc').set('Prefer', 'count=exact');
  expect(r.status).toBe(200); expect(r.body.map((p: any) => p.id)).toEqual([1,4]);
  expect(r.body.every((p: any) => p.author.name === 'Alice')).toBe(true);
  expect(r.headers['content-range']).toBe('0-1/2');
});
it('[170.12] orders through a one-to-one relation', async () => {
  const r = await get('/authors?select=id&id=in.(1,2)&order=profile(bio).desc,id.asc');
  expect(r.status).toBe(200); expect(r.body).toEqual([{ id: 2 }, { id: 1 }]);
});
it('orders through nested to-one paths without returning intermediate relations', async () => {
  const r = await get('/posts?select=id&id=in.(1,2)&order=author.profile(bio).desc,id.asc');
  expect(r.status).toBe(200); expect(r.body).toEqual([{ id: 2 }, { id: 1 }]);
});
it('retains configured eager selection when ordering', async () => {
  const r = await get('/eager-posts?select=id&id=eq.1&order=author(name).asc');
  expect(r.status).toBe(200); expect(r.body[0].author.name).toBe('Alice');
});

it('paginates selected to-many embeds while ordering by a hidden to-one column', async () => {
  const r = await get('/posts?select=id,comments(id)&order=author(name).desc,id.asc&limit=2').set('Prefer', 'count=exact');
  expect(r.status).toBe(206);
  expect(r.body).toHaveLength(2);
  expect(r.headers['content-range']).toBe('0-1/6');
  expect(r.body.every((p: any) => !('author' in p) && Array.isArray(p.comments))).toBe(true);
});
it('keeps selected relation fields unchanged when ordering by an unselected column', async () => {
  const r = await get('/posts?select=id,author(id)&id=in.(1,2)&order=author(name).desc,id.asc');
  expect(r.status).toBe(200);
  expect(r.body).toEqual([{ id: 2, author: { id: 2 } }, { id: 1, author: { id: 1 } }]);
});
