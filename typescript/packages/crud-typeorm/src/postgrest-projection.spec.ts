import { DataSource, EntitySchema } from 'typeorm';
import { PGliteDriver, getPGliteInstance } from 'typeorm-pglite';
import { PostgrestRequestParser } from '@apso/postgrest-request';
import { TypeOrmCrudService } from './typeorm-crud.service';

const author = new EntitySchema<any>({ name: 'ProjectionAuthor', columns: {
  id: { type: Number, primary: true }, name: { type: String }, email: { type: String },
}, relations: { posts: { type: 'one-to-many', target: 'ProjectionPost', inverseSide: 'author' } } });
const post = new EntitySchema<any>({ name: 'ProjectionPost', columns: {
  id: { type: Number, primary: true }, title: { type: String }, body: { type: String }, authorId: { type: Number, nullable: true },
}, relations: {
  author: { type: 'many-to-one', target: 'ProjectionAuthor', joinColumn: { name: 'authorId' }, inverseSide: 'posts', nullable: true },
  comments: { type: 'one-to-many', target: 'ProjectionComment', inverseSide: 'post' },
  tags: { type: 'many-to-many', target: 'ProjectionTag', joinTable: true },
} });
const comment = new EntitySchema<any>({ name: 'ProjectionComment', columns: {
  id: { type: Number, primary: true }, text: { type: String },
}, relations: { post: { type: 'many-to-one', target: 'ProjectionPost', inverseSide: 'comments' } } });
const tag = new EntitySchema<any>({ name: 'ProjectionTag', columns: { id: { type: Number, primary: true }, name: { type: String } } });

describe('PostgREST response projection with real relations', () => {
  let ds: DataSource;
  const request = (select?: string, id?: number, extra = {}) => {
    const req = new PostgrestRequestParser().parse({ ...(select ? { select } : {}), ...extra });
    if (id !== undefined) req.parsed.paramsFilter = [{ field: 'id', operator: '$eq', value: id }];
    return req;
  };
  const service = (entity = post, query = {}) => new TypeOrmCrudService(ds.getRepository(entity), {
    query: { join: { author: {}, posts: {}, 'posts.comments': {}, tags: {} }, ...query },
  });
  beforeAll(async () => {
    const pg = await getPGliteInstance();
    await pg.exec('CREATE SCHEMA IF NOT EXISTS projection169');
    ds = await new DataSource({ type: 'postgres', driver: new PGliteDriver().driver,
      schema: 'projection169', entities: [author, post, comment, tag], synchronize: true } as any).initialize();
    await ds.getRepository(author).save({ id: 1, name: 'Ada', email: 'ada@example.com' });
    await ds.getRepository(tag).save([{ id: 30, name: 'red' }, { id: 31, name: 'blue' }]);
    await ds.getRepository(post).save({ id: 10, title: 'First', body: 'private', authorId: 1, tags: [{ id: 30 }, { id: 31 }] });
    await ds.getRepository(comment).save([{ id: 20, text: 'Hello', post: { id: 10 } }, { id: 21, text: 'Again', post: { id: 10 } }]);
  }, 60000);
  afterAll(async () => {
    if (ds?.isInitialized) {
      await ds.destroy();
      await (await getPGliteInstance()).close();
    }
  });
  it('[169.1] returns selected root and to-one columns without changing storage', async () => {
    expect(await service().getMany(request('title,author(name)'))).toEqual([{ title: 'First', author: { name: 'Ada' } }]);
    expect(await service().getMany(request('author(name)'))).toEqual([{ author: { name: 'Ada' } }]);
    expect(await ds.getRepository(post).findOneBy({ id: 10 })).toMatchObject({ id: 10, authorId: 1 });
  });
  it('[169.2] projects nested to-many rows', async () => {
    const rows: any = await service(author).getMany(request('name,posts(title,comments(text))'));
    expect(rows).toEqual([{ name: 'Ada', posts: [{ title: 'First', comments: expect.arrayContaining([{ text: 'Hello' }, { text: 'Again' }]) }] }]);
    expect(rows[0].posts[0].comments).toHaveLength(2);
    expect(await service(author).getMany(request('name,posts(comments(text))'))).toEqual([
      { name: 'Ada', posts: [{ comments: expect.arrayContaining([{ text: 'Hello' }, { text: 'Again' }]) }] },
    ]);
  });
  it('[169.3] projects many-to-many rows and reads by ID', async () => {
    const expected = { title: 'First', tags: expect.arrayContaining([{ name: 'red' }, { name: 'blue' }]) };
    const rows: any = await service().getMany(request('title,tags(name)'));
    expect(rows).toEqual([expected]);
    expect(rows[0].tags).toHaveLength(2);
    expect(await service().getOne(request('title,tags(name)', 10))).toEqual(expected);
  });
  it('[169.4] retains parents with empty embeds unless inner is requested', async () => {
    expect(await service(author).getMany(request('name,posts(title)', undefined, { 'posts.title': 'eq.Missing' }))).toEqual([{ name: 'Ada', posts: [] }]);
    expect(await service(author).getMany(request('name,posts!inner(title)', undefined, { 'posts.title': 'eq.Missing' }))).toEqual([]);
  });
  it('[169.5] rejects unknown root and embedded columns', async () => {
    await expect(service().getMany(request('missing'))).rejects.toThrow("Unknown column 'missing' in select");
    await expect(service().getOne(request('title,author(missing)', 10))).rejects.toThrow("Unknown column 'missing' in embed 'author'");
  });
  it('[169.6] excludes restricted requested columns including empty relation projections', async () => {
    const svc = service(post, { exclude: ['body'], join: { author: { allow: ['name'] } } });
    expect(await svc.getMany(request('title,body,author(name,email)'))).toEqual([{ title: 'First', author: { name: 'Ada' } }]);
    expect(await svc.getOne(request('title,body,author(email)', 10))).toEqual({ title: 'First', author: {} });
  });
  it('[169.7] keeps selected primary keys and root aliases', async () => {
    expect(await service().getMany(request('id,label:title,author(name)'))).toEqual([{ id: 10, label: 'First', author: { name: 'Ada' } }]);
    expect(await service().getOne(request('id,title', 10))).toEqual({ id: 10, title: 'First' });
  });
  it('[169.8] retains null relations and restricted collection membership', async () => {
    await ds.getRepository(post).save({ id: 11, title: 'Orphan', body: '', authorId: null });
    try {
      expect(await service().getOne(request('title,author(name)', 11))).toEqual({ title: 'Orphan', author: null });
      expect(await service(author, { join: { posts: { allow: ['title'] } } }).getMany(request('name,posts(body)'))).toEqual([{ name: 'Ada', posts: [{}] }]);
    } finally { await ds.getRepository(post).delete(11); }
  });
  it('[169.9] keeps default readable projections and wildcard compatibility', async () => {
    const svc = service(post, { exclude: ['body'] });
    const row = await svc.getOne(request(undefined, 10));
    expect(row).toMatchObject({ id: 10, title: 'First' });
    expect(row).not.toHaveProperty('body');
    expect(await svc.getOne(request('*', 10))).toEqual(row);
  });
});
