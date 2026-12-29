/**
 * Interceptor-level tests for PostgREST-only parsing (#149):
 * every request parses as PostgREST, nestjsx query params answer 400 naming
 * their PostgREST equivalent, X-Crud-Dialect is ignored on input and omitted
 * on output, and paging headers apply to reads only.
 */
import { BadRequestException } from '@nestjs/common';
import { lastValueFrom, of } from 'rxjs';
import {
  CRUD_OPTIONS_METADATA,
  CrudRequestOptions,
  PARSED_CRUD_REQUEST_KEY,
} from '@apso/crud-core';
import { TypeOrmCrudService } from '@apso/crud-typeorm';
import { CrudRequestInterceptor } from './crud-request.interceptor';

function makeContext(
  query: any,
  headers: any = {},
  params: any = {},
  method: string | undefined = 'GET',
) {
  const request: any = { query, params, headers, method };
  const response: any = {
    headers: {},
    headersSent: false,
    setHeader(k: string, v: string) {
      this.headers[k] = v;
    },
    getHeader(k: string) {
      return this.headers[k];
    },
    status(code: number) {
      this.statusCode = code;
      return this;
    },
  };
  const context: any = {
    switchToHttp: () => ({ getRequest: () => request, getResponse: () => response }),
    getHandler: () => undefined,
    getClass: () => undefined,
  };
  return { context, request, response };
}

function makeInterceptor(crudOptions?: CrudRequestOptions) {
  const reflector: any = {
    get: (key: string) => (key === CRUD_OPTIONS_METADATA ? crudOptions : undefined),
  };
  return new CrudRequestInterceptor(reflector);
}

function makeStubRepo(rows: any[] = [{ id: 1 }]) {
  const qb: any = {
    select: jest.fn(() => qb),
    addSelect: jest.fn(() => qb),
    leftJoinAndSelect: jest.fn(() => qb),
    innerJoinAndSelect: jest.fn(() => qb),
    leftJoin: jest.fn(() => qb),
    innerJoin: jest.fn(() => qb),
    where: jest.fn(() => qb),
    andWhere: jest.fn(() => qb),
    orWhere: jest.fn(() => qb),
    orderBy: jest.fn(() => qb),
    addOrderBy: jest.fn(() => qb),
    cache: jest.fn(() => qb),
    limit: jest.fn(() => qb),
    offset: jest.fn(() => qb),
    take: jest.fn(() => qb),
    skip: jest.fn(() => qb),
    getMany: jest.fn().mockResolvedValue(rows),
    getCount: jest.fn().mockResolvedValue(rows.length),
    getManyAndCount: jest.fn().mockResolvedValue([rows, rows.length]),
  };
  class Item {
    id!: number;
  }
  return {
    target: Item,
    metadata: {
      tableName: 'items',
      columns: [
        { propertyName: 'id', propertyPath: 'id', isSelect: true, isPrimary: true },
        { propertyName: 'authorId', propertyPath: 'authorId', isSelect: true, isPrimary: false },
      ],
      primaryColumns: [{ propertyName: 'id', propertyPath: 'id' }],
      relations: [],
    },
    createQueryBuilder: jest.fn(() => qb),
  } as any;
}

const next: any = { handle: () => of('HANDLED') };
const engine = (request: any, range: any) => ({
  handle: () => {
    request[PARSED_CRUD_REQUEST_KEY].range = range;
    return of([]);
  },
});

const hasDialectHeader = (headers: Record<string, any>) =>
  Object.keys(headers).some(k => k.toLowerCase() === 'x-crud-dialect');

describe('CrudRequestInterceptor PostgREST-only (#149)', () => {
  const interceptor = makeInterceptor();

  it('[149.1] parses age=gt.30&select=id,posts(title) on a route with no dialect option', () => {
    const { context, request } = makeContext({ age: 'gt.30', select: 'id,posts(title)' });
    interceptor.intercept(context, next);
    const parsed = request[PARSED_CRUD_REQUEST_KEY].parsed;
    expect(parsed.fields).toEqual(['id']);
    expect(parsed.filter).toEqual([{ field: 'age', operator: '$gt', value: 30 }]);
    expect(parsed.join).toEqual([{ field: 'posts', select: ['title'] }]);
    expect(parsed.dialect).toBe('postgrest');
  });

  it('[149.2] answers 400 to filter=age||$gt||30 and names the PostgREST form', () => {
    const { context } = makeContext({ filter: 'age||$gt||30' });
    let caught: any;
    try {
      interceptor.intercept(context, next);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(BadRequestException);
    expect(caught.message).toBe(
      "The 'filter' query parameter is nestjsx syntax, and this route accepts the PostgREST query syntax only. Use a column filter, for example age=gt.30 in place of filter=age||$gt||30.",
    );
  });

  it('[149.3] returns a bare JSON array for a list request with no query parameters', async () => {
    const alwaysPaginateInterceptor = makeInterceptor({ query: { alwaysPaginate: true } });
    const { context, request } = makeContext({});
    alwaysPaginateInterceptor.intercept(context, next);
    const parsed = request[PARSED_CRUD_REQUEST_KEY];
    const service = new TypeOrmCrudService(makeStubRepo([{ id: 1 }]), {
      query: { alwaysPaginate: true },
    });
    const body = await service.getMany(parsed);
    expect(Array.isArray(body)).toBe(true);
    expect('data' in (body as any)).toBe(false);
  });

  it('[149.4] gives the same result with and without X-Crud-Dialect headers', () => {
    const results = [undefined, 'nestjsx', 'graphql'].map(header => {
      const headers = header ? { 'x-crud-dialect': header } : {};
      const { context, request } = makeContext({ age: 'gt.30', select: 'id' }, headers);
      interceptor.intercept(context, next);
      return request[PARSED_CRUD_REQUEST_KEY];
    });
    expect(results[1]).toEqual(results[0]);
    expect(results[2]).toEqual(results[0]);
  });

  it('[149.5] sends no X-Crud-Dialect response header for a read', async () => {
    for (const query of [{ select: 'id' }, {}]) {
      const { context, response } = makeContext(query);
      await lastValueFrom(interceptor.intercept(context, next));
      expect(hasDialectHeader(response.headers)).toBe(false);
    }
  });

  it('[149.6] applies the auth filter and embed allowlist to a PostgREST read', async () => {
    const scopedInterceptor = makeInterceptor({
      auth: { filter: () => ({ authorId: { $eq: 1 } }) },
      query: { join: { posts: {} } },
    });

    const authCase = makeContext({ authorId: 'eq.2', select: 'id' });
    scopedInterceptor.intercept(authCase.context, next);
    expect(authCase.request[PARSED_CRUD_REQUEST_KEY].parsed.search).toEqual({
      $and: [{ authorId: { $eq: 1 } }, { authorId: { $eq: 2 } }],
    });

    const embedCase = makeContext({ select: 'id,secret(id)' });
    scopedInterceptor.intercept(embedCase.context, next);
    const service = new TypeOrmCrudService(makeStubRepo([{ id: 1 }]));
    const call = service.getMany(embedCase.request[PARSED_CRUD_REQUEST_KEY]);
    await expect(call).rejects.toThrow(BadRequestException);
    await expect(call).rejects.toThrow("'secret' cannot be embedded here. Embeddable relations: posts.");
  });

  it('[149.10] accepts PostgREST or=(...) and column filters named page, sort, or s', () => {
    for (const query of [
      { or: '(age.lt.18,age.gt.65)' },
      { page: 'eq.2', sort: 'is.null', s: 'not.in.(a,b)' },
    ]) {
      const { context, request } = makeContext(query);
      interceptor.intercept(context, next);
      expect(request[PARSED_CRUD_REQUEST_KEY].parsed.dialect).toBe('postgrest');
    }
  });

  it('[149.11] applies PostgREST paging and header rules to a read without X-Crud-Dialect', async () => {
    const singular = makeContext({}, { accept: 'application/vnd.pgrst.object+json' });
    expect(() => interceptor.intercept(singular.context, next)).toThrow(BadRequestException);

    const ranged = makeContext({}, { range: '2-3' });
    interceptor.intercept(ranged.context, next);
    expect(ranged.request[PARSED_CRUD_REQUEST_KEY].parsed).toMatchObject({ offset: 2, limit: 2 });

    const counted = makeContext({ limit: '2' }, { prefer: 'count=planned' });
    await lastValueFrom(
      interceptor.intercept(counted.context, engine(counted.request, { offset: 0, rows: 2, total: 6 }) as any),
    );
    expect(counted.response.headers['Content-Range']).toBe('0-1/6');
    expect(counted.response.headers['Preference-Applied']).toBe('count=exact');
    expect(counted.response.statusCode).toBe(206);
  });

  it('[149.12] answers 400 to each remaining nestjsx query parameter and names its PostgREST equivalent', () => {
    const cases: Array<[string, string, string]> = [
      ['fields', 'id', 'select, for example select=id,name'],
      ['or', 'age||$lt||18', 'or=(...), for example or=(age.lt.18,age.gt.65)'],
      ['join', 'posts', 'an embed in select, for example select=*,posts(title) in place of join=posts||title'],
      ['sort', 'age,DESC', 'order, for example order=age.desc in place of sort=age,DESC'],
      ['s', '{"age":30}', 'column filters with or=(...) and and=(...) groups, for example or=(age.lt.18,and(age.gte.65,active.is.true))'],
      ['per_page', '10', 'limit'],
      ['page', '2', 'limit and offset, where offset = (page - 1) * limit'],
      ['cache', '0', 'nothing. PostgREST has no cache parameter, remove it'],
    ];

    for (const [key, value, equivalent] of cases) {
      const { context } = makeContext({ [key]: value });
      let caught: any;
      try {
        interceptor.intercept(context, next);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(BadRequestException);
      expect(caught.message).toBe(
        `The '${key}' query parameter is nestjsx syntax, and this route accepts the PostgREST query syntax only. Use ${equivalent}.`,
      );
    }
  });

  it('[149.15] enforces PostgREST-only rules on HEAD and write methods while keeping paging headers read-only', () => {
    for (const method of ['POST', 'PATCH', 'PUT', 'DELETE']) {
      const bad = makeContext({ filter: 'age||$gt||30' }, {}, {}, method);
      expect(() => interceptor.intercept(bad.context, next)).toThrow(BadRequestException);
    }

    const patch = makeContext({ likes: 'eq.0' }, { 'x-crud-dialect': 'nestjsx' }, {}, 'PATCH');
    interceptor.intercept(patch.context, next);
    expect(patch.request[PARSED_CRUD_REQUEST_KEY].parsed.filter).toEqual([
      { field: 'likes', operator: '$eq', value: 0 },
    ]);
    expect(hasDialectHeader(patch.response.headers)).toBe(false);

    for (const method of ['POST', 'PATCH', 'PUT', 'DELETE']) {
      const write = makeContext(
        {},
        {
          accept: 'application/vnd.pgrst.object+json',
          range: '2-3',
          prefer: 'count=exact',
        },
        {},
        method,
      );
      interceptor.intercept(write.context, next);
      expect(write.request[PARSED_CRUD_REQUEST_KEY].parsed.offset).toBe(0);
      expect(write.request[PARSED_CRUD_REQUEST_KEY].parsed.count).toBeUndefined();
    }

    const headSingular = makeContext({}, { accept: 'application/vnd.pgrst.object+json' }, {}, 'HEAD');
    expect(() => interceptor.intercept(headSingular.context, next)).toThrow(BadRequestException);

    const headPaged = makeContext({}, { range: '2-3', prefer: 'count=exact' }, {}, 'HEAD');
    interceptor.intercept(headPaged.context, next);
    expect(headPaged.request[PARSED_CRUD_REQUEST_KEY].parsed).toMatchObject({
      offset: 2,
      limit: 2,
      count: 'exact',
    });
    expect(hasDialectHeader(headPaged.response.headers)).toBe(false);
  });

  it('proceeds to the handler on success', async () => {
    const { context } = makeContext({});
    expect(await lastValueFrom(interceptor.intercept(context, next))).toBe('HANDLED');
  });

  it('handles empty pages, uncounted pages, Range+limit 400, and ignores bytes Range', async () => {
    const empty = makeContext({});
    await lastValueFrom(
      interceptor.intercept(empty.context, engine(empty.request, { offset: 10, rows: 0, total: 6 }) as any),
    );
    expect(empty.response.headers['Content-Range']).toBe('*/6');
    expect(empty.response.statusCode).toBeUndefined();

    const plain = makeContext({});
    await lastValueFrom(
      interceptor.intercept(plain.context, engine(plain.request, { offset: 4, rows: 2 }) as any),
    );
    expect(plain.response.headers['Content-Range']).toBe('4-5/*');
    expect(plain.response.headers['Preference-Applied']).toBeUndefined();

    const both = makeContext({ limit: '2' }, { range: '0-1' });
    expect(() => interceptor.intercept(both.context, next)).toThrow(BadRequestException);

    const bytes = makeContext({}, { range: 'bytes=0-99' });
    interceptor.intercept(bytes.context, next);
    expect(bytes.request[PARSED_CRUD_REQUEST_KEY].parsed.offset).toBe(0);
  });

  it('names the filter parameter when Express 5 preserves array brackets', () => {
    const { context } = makeContext({ 'filter[]': 'id||$notnull' });
    expect(() => interceptor.intercept(context, next)).toThrow(
      "'filter' query parameter is nestjsx syntax, and this route accepts the PostgREST",
    );
  });

  it('does not treat inherited Object.prototype keys as nestjsx parameters', () => {
    const { context } = makeContext({ toString: 'foo' });
    expect(() => interceptor.intercept(context, next)).toThrow(
      "Invalid filter for 'toString': expected op.value",
    );
  });

  it('treats undefined and null request.query as an empty query on reads and writes', () => {
    for (const method of ['GET', 'HEAD', undefined, 'POST', 'PATCH', 'PUT', 'DELETE']) {
      for (const query of [undefined, null]) {
        const { context, request } = makeContext(query, {}, {}, method);
        interceptor.intercept(context, next);
        expect(request[PARSED_CRUD_REQUEST_KEY].parsed).toMatchObject({
          dialect: 'postgrest',
          fields: [],
          filter: [],
          offset: 0,
        });
      }
    }

    const nullWithRange = makeContext(null, { range: '2-3' }, {}, 'GET');
    interceptor.intercept(nullWithRange.context, next);
    expect(nullWithRange.request[PARSED_CRUD_REQUEST_KEY].parsed).toMatchObject({
      offset: 2,
      limit: 2,
    });
  });
});
