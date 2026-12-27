import {
  AfterLoad,
  Column,
  DataSource,
  DeleteDateColumn,
  Entity,
  EntitySchema,
  JoinColumn,
  JoinTable,
  ManyToMany,
  ManyToOne,
  OneToMany,
  OneToOne,
  PrimaryColumn,
  RelationId,
  VirtualColumn,
} from 'typeorm';
import { PGliteDriver, getPGliteInstance } from 'typeorm-pglite';
import { ParsedRequest } from '@apso/crud-core';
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

class Profile178 {
  @Column({ type: 'varchar', nullable: true })
  displayName?: string | null;

  @Column({ type: 'varchar', nullable: true })
  privateNote?: string | null;
}

@Entity('author_profiles178')
class AuthorProfile178 {
  @PrimaryColumn({ type: 'integer' })
  id!: number;

  @Column({ type: 'varchar' })
  bio!: string;
}

@Entity('authors178')
class Author178 {
  @PrimaryColumn({ type: 'integer' })
  id!: number;

  @Column({ type: 'varchar' })
  name!: string;

  @Column({ type: 'varchar' })
  email!: string;

  @Column({ type: 'varchar', select: false, nullable: true })
  internalNote?: string | null = 'note';

  @Column({ type: 'integer', nullable: true })
  profileId?: number | null;

  @OneToOne(() => AuthorProfile178, { nullable: true })
  @JoinColumn({ name: 'profileId' })
  profile?: AuthorProfile178 | null;

  @OneToMany(() => Post178, postEntity => postEntity.author)
  posts?: Post178[];

  displayLabel?: string;

  @AfterLoad()
  computeDisplayLabel() {
    this.displayLabel = `${this.name}!`;
  }
}

@Entity('tags178')
class Tag178 {
  @PrimaryColumn({ type: 'integer' })
  id!: number;

  @Column({ type: 'varchar' })
  name!: string;
}

@Entity('posts178')
class Post178 {
  @PrimaryColumn({ type: 'integer' })
  id!: number;

  @Column({ type: 'varchar' })
  title!: string;

  @Column({ type: 'varchar', nullable: true })
  body?: string | null;

  @Column({ type: 'integer', nullable: true })
  authorId?: number | null;

  @Column({ type: 'varchar', select: false, nullable: true })
  secret?: string | null = 'init';

  @Column(() => Profile178)
  profile?: Profile178 | null;

  @ManyToOne(() => Author178, authorEntity => authorEntity.posts, { nullable: true })
  @JoinColumn({ name: 'authorId' })
  author?: Author178 | null;

  @RelationId((postEntity: Post178) => postEntity.author)
  authorRefId?: number | null;

  @OneToMany(() => Comment178, commentEntity => commentEntity.post)
  comments?: Comment178[];

  @ManyToMany(() => Tag178)
  @JoinTable({ name: 'post_tags178' })
  tags?: Tag178[];

  @DeleteDateColumn({ type: 'timestamptz', nullable: true })
  deletedAt?: Date | null;

  @VirtualColumn({ query: alias => `UPPER(${alias}."title")` })
  titleUpper?: string;

  summary?: string;

  @AfterLoad()
  computeSummary() {
    this.summary = `${this.title}!`;
  }

  get upperTitle(): string {
    return this.title.toUpperCase();
  }
}

@Entity('comments178')
class Comment178 {
  @PrimaryColumn({ type: 'integer' })
  id!: number;

  @Column({ type: 'varchar' })
  text!: string;

  @ManyToOne(() => Post178, postEntity => postEntity.comments)
  post?: Post178;
}

describe('PostgREST projection intent and default entity preservation (#178)', () => {
  let ds178: DataSource;

  const directRequest = (
    parsed: Partial<ParsedRequest['parsed']> = {},
    id?: number,
    query?: ParsedRequest['query'],
  ): ParsedRequest => ({
    ...(query !== undefined ? { query } : {}),
    options: {},
    parsed: {
      dialect: 'postgrest',
      fields: [],
      paramsFilter: id !== undefined ? [{ field: 'id', operator: '$eq', value: id }] : [],
      search: {},
      filter: [],
      or: [],
      join: [],
      sort: [],
      limit: 20,
      offset: 0,
      page: 1,
      cache: undefined as unknown as number,
      ...parsed,
    },
  });

  const makeService = <T extends object>(entity: new () => T, query: Record<string, any> = {}) =>
    new TypeOrmCrudService<T>(ds178.getRepository(entity), {
      query: {
        join: { author: {}, posts: {}, 'posts.comments': {}, tags: {} },
        ...query,
      },
    });

  const withHydratedRow = <T extends object>(
    svc: TypeOrmCrudService<T>,
    mutate: (row: any) => void,
  ) => {
    const originalRun = (svc as any).run.bind(svc);
    return jest.spyOn(svc as any, 'run').mockImplementation(async (fn: any, isPostgrest: any) => {
      const result = await originalRun(fn, isPostgrest);
      if (Array.isArray(result)) result.forEach(mutate);
      else if (result) mutate(result);
      return result;
    });
  };

  beforeAll(async () => {
    const pg = await getPGliteInstance();
    await pg.exec('CREATE SCHEMA IF NOT EXISTS projection178');
    ds178 = await new DataSource({
      type: 'postgres',
      driver: new PGliteDriver().driver,
      schema: 'projection178',
      entities: [AuthorProfile178, Author178, Post178, Comment178, Tag178],
      synchronize: true,
    } as any).initialize();
    await ds178.getRepository(AuthorProfile178).save({ id: 5, bio: 'Bio' });
    await ds178.getRepository(Author178).save({ id: 1, name: 'Ada', email: 'ada@example.com', internalNote: 'note', profileId: 5 });
    await ds178.getRepository(Tag178).save([{ id: 30, name: 'red' }, { id: 31, name: 'blue' }]);
    await ds178.getRepository(Post178).save({
      id: 10,
      title: 'First',
      body: 'private',
      authorId: 1,
      secret: 'hidden',
      profile: { displayName: 'Ada', privateNote: 'hidden' },
      tags: [{ id: 30 }, { id: 31 }],
    });
    await ds178.getRepository(Comment178).save([
      { id: 20, text: 'Hello', post: { id: 10 } },
      { id: 21, text: 'Again', post: { id: 10 } },
    ]);
  }, 60000);

  afterAll(async () => {
    if (ds178?.isInitialized) {
      await ds178.destroy();
    }
    await (await getPGliteInstance()).close();
  });

  it('[178.1] preserves computed properties and entity prototypes on default reads', async () => {
    const svc = makeService(Post178);
    const req = directRequest({ fields: [], join: [] });
    const rows: any = await svc.getMany(req);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toBeInstanceOf(Post178);
    expect(rows[0].summary).toBe('First!');
    expect(rows[0].upperTitle).toBe('FIRST');
    expect(rows[0].authorRefId).toBe(1);

    const one: any = await svc.getOne(directRequest({ fields: [], join: [] }, 10));
    expect(one).toBeInstanceOf(Post178);
    expect(one.summary).toBe('First!');
  });

  it('[178.3] excludes unrequested root fields from embed-only requests without raw query data', async () => {
    const svc = makeService(Post178);
    const embedOnly = { fields: [], rootSelect: 'none' as const, join: [{ field: 'author', select: ['name'] }] };
    expect(await svc.getMany(directRequest(embedOnly))).toEqual([{ author: { name: 'Ada' } }]);
    expect(await svc.getOne(directRequest(embedOnly, 10))).toEqual({ author: { name: 'Ada' } });
    expect(await svc.getMany(directRequest({ fields: [], join: [{ field: 'author', select: ['name'] }] }))).toEqual([
      { author: { name: 'Ada' } },
    ]);

    const persistSvc = makeService(Post178, { persist: ['title'] });
    expect(await persistSvc.getOne(directRequest(embedOnly, 10))).toEqual({
      title: 'First',
      author: { name: 'Ada' },
    });
    expect(await ds178.getRepository(Post178).findOneBy({ id: 10 })).toMatchObject({ id: 10, authorId: 1 });
  });

  it('[178.4] distinguishes explicit root wildcard selection from embed-only selection', async () => {
    const svc = makeService(Post178);
    const rows: any = await svc.getMany(
      directRequest({ fields: [], rootSelect: 'wildcard', join: [{ field: 'author', select: ['name'] }] }),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toBeInstanceOf(Post178);
    expect(rows[0].id).toBe(10);
    expect(rows[0].title).toBe('First');
    expect(rows[0].summary).toBe('First!');
    expect(rows[0].upperTitle).toBe('FIRST');
    expect(rows[0].author).toEqual({ name: 'Ada' });

    const spoofedQuery = { select: '*' } as any;
    const embedRows: any = await svc.getMany(
      directRequest(
        { fields: [], rootSelect: 'none', join: [{ field: 'author', select: ['name'] }] },
        undefined,
        spoofedQuery,
      ),
    );
    expect(embedRows).toEqual([{ author: { name: 'Ada' } }]);
    expect(embedRows[0]).not.toBeInstanceOf(Post178);
    expect('upperTitle' in embedRows[0]).toBe(false);
  });

  it('[178.5] projects requested relation columns without raw query data', async () => {
    const postSvc = makeService(Post178);
    const authorSvc = makeService(Author178);
    expect(await postSvc.getMany(
      directRequest({ fields: ['title'], join: [{ field: 'author', select: ['name'] }] }),
    )).toEqual([{ title: 'First', author: { name: 'Ada' } }]);

    const nested: any = await authorSvc.getMany(
      directRequest({
        fields: ['name'],
        join: [
          { field: 'posts', select: [] },
          { field: 'posts.comments', select: ['text'] },
        ],
      }),
    );
    expect(nested).toEqual([
      { name: 'Ada', posts: [{ comments: expect.arrayContaining([{ text: 'Hello' }, { text: 'Again' }]) }] },
    ]);
    expect(nested[0].posts[0].comments).toHaveLength(2);

    const withTags: any = await postSvc.getOne(
      directRequest({ fields: ['title'], join: [{ field: 'tags', select: ['name'] }] }, 10),
    );
    expect(withTags).toEqual({ title: 'First', tags: expect.arrayContaining([{ name: 'red' }, { name: 'blue' }]) });
    expect(withTags.tags).toHaveLength(2);
  });

  it('[178.6] keeps restricted columns out of projected responses', async () => {
    const svc = makeService(Post178, { exclude: ['body'], join: { author: { allow: ['name'] } } });
    const defaultRows: any = await svc.getMany(directRequest({ fields: [], join: [] }));
    expect(defaultRows[0]).toBeInstanceOf(Post178);
    expect(defaultRows[0].summary).toBe('First!');
    expect(defaultRows[0]).not.toHaveProperty('body');

    const wildcardRows: any = await svc.getMany(
      directRequest({ fields: [], rootSelect: 'wildcard', join: [{ field: 'author' }] }),
    );
    expect(wildcardRows[0]).toBeInstanceOf(Post178);
    expect(wildcardRows[0].summary).toBe('First!');
    expect(wildcardRows[0]).not.toHaveProperty('body');
    expect(wildcardRows[0].author).toEqual({ name: 'Ada' });

    expect(await svc.getOne(
      directRequest({ fields: ['title', 'body'], join: [{ field: 'author', select: ['email'] }] }, 10),
    )).toEqual({ title: 'First', author: {} });

    const spy = withHydratedRow(svc, row => {
      row.body = 'leaked';
    });
    try {
      const defended: any = await svc.getOne(directRequest({ fields: [], join: [] }, 10));
      expect(defended).not.toHaveProperty('body');
    } finally {
      spy.mockRestore();
    }
  });

  it('[178.7] preserves computed properties and entity prototypes for sort-only and eager default reads', async () => {
    const svc = makeService(Post178, { join: { author: { eager: true } } });
    const sortOnlyRows: any = await svc.getMany(
      directRequest({ fields: [], join: [{ field: 'author', sortOnly: true }] }),
    );
    expect(sortOnlyRows[0]).toBeInstanceOf(Post178);
    expect(sortOnlyRows[0].summary).toBe('First!');
    expect(sortOnlyRows[0].upperTitle).toBe('FIRST');

    const eagerRows: any = await svc.getMany(directRequest({ fields: [], join: [] }));
    expect(eagerRows[0]).toBeInstanceOf(Post178);
    expect(eagerRows[0].summary).toBe('First!');
    expect(eagerRows[0].author).toBeInstanceOf(Author178);
    expect(eagerRows[0].author.displayLabel).toBe('Ada!');
  });

  it('[178.8] enforces nested embedded exclusions and precedence on default and wildcard reads', async () => {
    const repo = ds178.getRepository(Post178);
    await repo.update(10, { body: 'kept', secret: 'hidden' });
    await repo.save({ id: 11, title: 'NoProfile', body: 'kept', secret: 'hidden', profile: null, authorId: 1 });
    try {
      const svc = makeService(Post178, {
        exclude: ['id', 'body', 'secret', 'profile.privateNote'],
        persist: ['body', 'secret'],
      });
      const rows: any[] = (await svc.getMany(directRequest({ fields: [], join: [] }))) as any[];
      const post10 = rows.find(r => r.id === 10);
      const post11 = rows.find(r => r.id === 11);
      expect(post10).toMatchObject({ id: 10, body: 'kept', profile: { displayName: 'Ada' } });
      expect(post10.profile).not.toHaveProperty('privateNote');
      expect(post10).not.toHaveProperty('secret');

      expect(post11).toMatchObject({ id: 11, body: 'kept' });
      expect(post11.profile).not.toHaveProperty('privateNote');
      expect(post11).not.toHaveProperty('secret');

      // TypeORM 0.3 instantiates embedded objects from NULL SQL columns, so
      // separately confirm deletePaths preserves a literal null embedded value.
      const nullSpy = withHydratedRow(svc, row => {
        if (row.id === 11) row.profile = null;
      });
      try {
        const nullRows: any[] = (await svc.getMany(directRequest({ fields: [], join: [] }))) as any[];
        const nullPost11 = nullRows.find(r => r.id === 11);
        expect(nullPost11).toMatchObject({ id: 11, body: 'kept', profile: null });
        expect(nullPost11).not.toHaveProperty('secret');
      } finally {
        nullSpy.mockRestore();
      }

      const spy = withHydratedRow(svc, row => {
        row.profile = { privateNote: 'only' };
      });
      try {
        const wildcard: any = await svc.getOne(directRequest({ fields: [], rootSelect: 'wildcard', join: [] }, 10));
        expect(wildcard).not.toHaveProperty('profile');
      } finally {
        spy.mockRestore();
      }
    } finally {
      await repo.delete(11);
      await repo.update(10, { body: 'private', secret: 'hidden' });
    }
  });

  it('[178.9] preserves default entities and projects explicit selections in recoverOne without raw query data', async () => {
    const repo = ds178.getRepository(Post178);
    const svc = makeService(Post178);
    await repo.softDelete(10);
    try {
      const restored: any = await svc.recoverOne(directRequest({ fields: [], join: [] }, 10));
      expect(restored).toBeInstanceOf(Post178);
      expect(restored.summary).toBe('First!');

      await repo.softDelete(10);
      const projected: any = await svc.recoverOne(
        directRequest({ fields: [], rootSelect: 'none', join: [{ field: 'author', select: ['name'] }] }, 10),
      );
      expect(projected).not.toBeInstanceOf(Post178);
      expect(projected).toEqual({ author: { name: 'Ada' } });
    } finally {
      await repo.restore(10);
    }
  });

  it('[178.10] preserves VirtualColumn values on default and wildcard reads', async () => {
    const svc = makeService(Post178);
    const defaultRow: any = await svc.getOne(directRequest({ fields: [], join: [] }, 10));
    expect(defaultRow).toBeInstanceOf(Post178);
    expect(defaultRow.titleUpper).toBe('FIRST');

    const wildcardRow: any = await svc.getOne(directRequest({ fields: [], rootSelect: 'wildcard', join: [] }, 10));
    expect(wildcardRow).toBeInstanceOf(Post178);
    expect(wildcardRow.titleUpper).toBe('FIRST');
  });

  it('[178.11] omits select-false columns and unrequested relations on default and wildcard reads', async () => {
    const svc = makeService(Post178, { join: { author: { eager: false } } });
    const spy = withHydratedRow(svc, row => {
      row.comments = [{ id: 20, text: 'Hello' }];
      if (row.author) {
        row.author.profile = { id: 5, bio: 'Bio' };
      } else {
        const author = new Author178();
        author.id = 1;
        author.name = 'Ada';
        author.email = 'ada@example.com';
        author.internalNote = 'note';
        author.profile = { id: 5, bio: 'Bio' };
        author.displayLabel = 'Ada!';
        row.author = author;
      }
    });
    try {
      const sortOnly: any = await svc.getOne(
        directRequest({ fields: [], join: [{ field: 'author', sortOnly: true }] }, 10),
      );
      expect(sortOnly).toBeInstanceOf(Post178);
      expect(sortOnly.summary).toBe('First!');
      expect(sortOnly).not.toHaveProperty('secret');
      expect(sortOnly).not.toHaveProperty('comments');
      expect(sortOnly).not.toHaveProperty('author');

      const wildcard: any = await svc.getOne(
        directRequest({ fields: [], rootSelect: 'wildcard', join: [{ field: 'author' }] }, 10),
      );
      expect(wildcard).toBeInstanceOf(Post178);
      expect(wildcard.summary).toBe('First!');
      expect(wildcard).not.toHaveProperty('secret');
      expect(wildcard).not.toHaveProperty('comments');
      expect(wildcard.author).toBeInstanceOf(Author178);
      expect(wildcard.author.displayLabel).toBe('Ada!');
      expect(wildcard.author).not.toHaveProperty('internalNote');
      expect(wildcard.author).not.toHaveProperty('profile');
    } finally {
      spy.mockRestore();
    }
  });

  it('omits select-false columns listed in join allow on eager and wildcard embeds', async () => {
    const eagerSvc = makeService(Post178, { join: { author: { allow: ['name', 'internalNote'], eager: true } } });
    const eagerRows: any = await eagerSvc.getMany(directRequest({ fields: [], join: [] }));
    expect(eagerRows[0].author).toEqual({ name: 'Ada' });
    expect(eagerRows[0].author).not.toHaveProperty('internalNote');

    const wildcardSvc = makeService(Post178, { join: { author: { allow: ['name', 'internalNote'], eager: false } } });
    const wildcardRow: any = await wildcardSvc.getOne(
      directRequest({ fields: [], rootSelect: 'wildcard', join: [{ field: 'author' }] }, 10),
    );
    expect(wildcardRow.author).toEqual({ name: 'Ada' });
    expect(wildcardRow.author).not.toHaveProperty('internalNote');

    const onlyHiddenSvc = makeService(Post178, { join: { author: { allow: ['internalNote'], eager: true } } });
    const onlyHiddenRow: any = await onlyHiddenSvc.getOne(directRequest({ fields: [], join: [] }, 10));
    expect(onlyHiddenRow.author).toEqual({});
    expect(onlyHiddenRow.author).not.toHaveProperty('internalNote');
  });
});
