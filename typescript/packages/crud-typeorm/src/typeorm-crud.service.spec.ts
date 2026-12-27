/**
 * TypeORM CRUD Service Tests
 */

import { Repository, SelectQueryBuilder } from 'typeorm';
import { TypeOrmCrudService } from './typeorm-crud.service';
import { ParsedRequest, FilterCondition } from '@apso/crud-core';

// Mock entity for testing (a class so it can also serve as the repository
// target value)
class TestEntity {
  id!: number;
  name!: string;
  status!: string;
  createdAt!: Date;
}

// Mock repository
const mockRepository = {
  createQueryBuilder: jest.fn(),
  create: jest.fn(),
  save: jest.fn(),
  remove: jest.fn(),
  findOne: jest.fn(),
  target: TestEntity
} as unknown as Repository<TestEntity>;

// Mock query builder
const mockQueryBuilder = {
  select: jest.fn().mockReturnThis(),
  addSelect: jest.fn().mockReturnThis(),
  where: jest.fn().mockReturnThis(),
  andWhere: jest.fn().mockReturnThis(),
  orWhere: jest.fn().mockReturnThis(),
  leftJoin: jest.fn().mockReturnThis(),
  leftJoinAndSelect: jest.fn().mockReturnThis(),
  orderBy: jest.fn().mockReturnThis(),
  addOrderBy: jest.fn().mockReturnThis(),
  limit: jest.fn().mockReturnThis(),
  offset: jest.fn().mockReturnThis(),
  take: jest.fn().mockReturnThis(),
  skip: jest.fn().mockReturnThis(),
  innerJoin: jest.fn().mockReturnThis(),
  innerJoinAndSelect: jest.fn().mockReturnThis(),
  setLock: jest.fn().mockReturnThis(),
  getMany: jest.fn(),
  getManyAndCount: jest.fn(),
  getOne: jest.fn()
} as unknown as SelectQueryBuilder<TestEntity>;

describe('TypeOrmCrudService', () => {
  let service: TypeOrmCrudService<TestEntity>;

  beforeEach(() => {
    jest.clearAllMocks();
    (mockRepository.createQueryBuilder as jest.Mock).mockReturnValue(mockQueryBuilder);

    service = new TypeOrmCrudService(mockRepository, {
      query: {
        limit: 20,
        maxLimit: 100,
        alwaysPaginate: false
      }
    });
  });

  describe('getMany', () => {
    it('should execute query and return paginated results', async () => {
      const mockData = [
        { id: 1, name: 'Test 1', status: 'Active', createdAt: new Date() },
        { id: 2, name: 'Test 2', status: 'Active', createdAt: new Date() }
      ];

      (mockQueryBuilder.getManyAndCount as jest.Mock).mockResolvedValue([mockData, 10]);

      const parsedRequest: ParsedRequest = {
        query: { limit: 5, page: 1 },
        options: {},
        parsed: {
          fields: [],
          paramsFilter: [],
          search: {},
          filter: [],
          or: [],
          join: [],
          sort: [],
          limit: 5,
          offset: 0,
          page: 1,
          cache: 0
        }
      };

      const result = await service.getMany(parsedRequest);

      expect(result).toEqual({
        data: mockData,
        count: 2,
        total: 10,
        page: 1,
        pageCount: 2
      });

      expect(mockRepository.createQueryBuilder).toHaveBeenCalledWith('entity');
      expect(mockQueryBuilder.limit).toHaveBeenCalledWith(5);
      expect(mockQueryBuilder.offset).toHaveBeenCalledWith(0);
    });

    it('should apply field selection and remove duplicates (fix for issue #777)', async () => {
      const parsedRequest: ParsedRequest = {
        query: { fields: ['name', 'status', 'name'] }, // Duplicate field
        options: {},
        parsed: {
          fields: ['name', 'status', 'name'], // Duplicate field
          paramsFilter: [],
          search: {},
          filter: [],
          or: [],
          join: [],
          sort: [],
          limit: 20,
          offset: 0,
          page: 1,
          cache: 0
        }
      };

      (mockQueryBuilder.getManyAndCount as jest.Mock).mockResolvedValue([[], 0]);

      await service.getMany(parsedRequest);

      // Verify that duplicates are removed
      // PK always included (nestjsx behavior), duplicates removed (#777)
      expect(mockQueryBuilder.select).toHaveBeenCalledWith([
        'entity.id',
        'entity.name',
        'entity.status'
      ]);
    });

    it('builds WHERE from the search tree (Brackets)', async () => {
      const parsedRequest: ParsedRequest = {
        query: {},
        options: {},
        parsed: {
          fields: [],
          paramsFilter: [],
          search: {
            $and: [{ status: { $eq: 'Active' } }, { id: { $gt: 5 } }]
          },
          filter: [],
          or: [],
          join: [],
          sort: [],
          limit: 20,
          offset: 0,
          page: 1,
          cache: 0
        }
      };

      (mockQueryBuilder.getManyAndCount as jest.Mock).mockResolvedValue([[], 0]);

      await service.getMany(parsedRequest);

      // The search tree is applied as a single top-level Brackets andWhere
      const calls = (mockQueryBuilder.andWhere as jest.Mock).mock.calls;
      expect(calls.length).toBe(1);
      expect(calls[0][0]?.constructor?.name).toBe('Brackets');
    });

    it('applies paramsFilter next to a search tree: the route id always holds', async () => {
      const parsedRequest: ParsedRequest = {
        query: {},
        options: {},
        parsed: {
          fields: [],
          paramsFilter: [{ field: 'id', operator: '$eq', value: 42 }],
          // A tree from a parser that left the route id out.
          search: { id: { $eq: 7 } },
          filter: [],
          or: [],
          join: [],
          sort: [],
          limit: 20,
          offset: 0,
          page: 1,
          cache: 0
        }
      };

      (mockQueryBuilder.getManyAndCount as jest.Mock).mockResolvedValue([[], 0]);

      await service.getMany(parsedRequest);

      const calls = (mockQueryBuilder.andWhere as jest.Mock).mock.calls;
      expect(calls[0][0]?.constructor?.name).toBe('Brackets');
      expect(calls[1]).toEqual(['entity.id = :p0', { p0: 42 }]);
    });

    it('400s a filter, search or sort name that is not a plain column name', () => {
      const resolve = (field: string, aliases?: Map<string, string>) => (service as any).resolveField(field, aliases);
      const joined = new Map([['author', 'author'], ['author.profile', 'profile']]);
      expect(resolve('views')).toBe('entity.views');
      expect(resolve('entity.views')).toBe('entity.views');
      expect(resolve('author.name', joined)).toBe('author.name');
      expect(resolve('author.profile.bio', joined)).toBe('profile.bio');
      expect(resolve('profile.bio', joined)).toBe('profile.bio');
      for (const name of ['no such column', 'views)', 'views = views', 'other.views', 'author.name', '']) {
        expect(() => resolve(name)).toThrow(`Unknown column '${name}' in query`);
      }
      expect(() => resolve('author.no such column', joined)).toThrow('Unknown column');
    });

    it('applies paramsFilter when search is empty (id targeting)', async () => {
      const parsedRequest: ParsedRequest = {
        query: {},
        options: {},
        parsed: {
          fields: [],
          paramsFilter: [{ field: 'id', operator: '$eq', value: 42 }],
          search: {},
          filter: [],
          or: [],
          join: [],
          sort: [],
          limit: 20,
          offset: 0,
          page: 1,
          cache: 0
        }
      };

      (mockQueryBuilder.getManyAndCount as jest.Mock).mockResolvedValue([[], 0]);

      await service.getMany(parsedRequest);

      expect(mockQueryBuilder.andWhere).toHaveBeenCalledWith(
        'entity.id = :p0',
        { p0: 42 }
      );
    });

    it('should apply sort conditions', async () => {
      const parsedRequest: ParsedRequest = {
        query: {},
        options: {},
        parsed: {
          fields: [],
          paramsFilter: [],
          search: {},
          filter: [],
          or: [],
          join: [],
          sort: [
            { field: 'name', order: 'ASC' },
            { field: 'createdAt', order: 'DESC' }
          ],
          limit: 20,
          offset: 0,
          page: 1,
          cache: 0
        }
      };

      (mockQueryBuilder.getManyAndCount as jest.Mock).mockResolvedValue([[], 0]);

      await service.getMany(parsedRequest);

      expect(mockQueryBuilder.orderBy).toHaveBeenCalledWith('entity.name', 'ASC', undefined);
      expect(mockQueryBuilder.addOrderBy).toHaveBeenCalledWith('entity.createdAt', 'DESC', undefined);
    });

    it('should apply join conditions', async () => {
      const parsedRequest: ParsedRequest = {
        query: {},
        // joins are only honored from the options allowlist (nestjsx)
        options: { query: { join: { facilities: {}, customer: {} } } },
        parsed: {
          fields: [],
          paramsFilter: [],
          search: {},
          filter: [],
          or: [],
          join: [
            { field: 'facilities' },
            { field: 'customer', select: ['id', 'name'], alias: 'cust' }
          ],
          sort: [],
          limit: 20,
          offset: 0,
          page: 1,
          cache: 0
        }
      };

      (mockQueryBuilder.getManyAndCount as jest.Mock).mockResolvedValue([[], 0]);

      await service.getMany(parsedRequest);

      // No select list: join-and-select everything. The trailing undefineds
      // are the (optional) ON clause + params, absent for a plain join (#59).
      expect(mockQueryBuilder.leftJoinAndSelect).toHaveBeenCalledWith('entity.facilities', 'facilities', undefined, undefined);
      // Explicit select list: plain join + selected columns incl. the PK
      expect(mockQueryBuilder.leftJoin).toHaveBeenCalledWith('entity.customer', 'cust', undefined, undefined);
      expect(mockQueryBuilder.addSelect).toHaveBeenCalledWith(['cust.id', 'cust.name']);
    });

    it('should enforce max limit', async () => {
      const parsedRequest: ParsedRequest = {
        query: { limit: 1000 }, // Exceeds max limit
        options: {},
        parsed: {
          fields: [],
          paramsFilter: [],
          search: {},
          filter: [],
          or: [],
          join: [],
          sort: [],
          limit: 1000,
          offset: 0,
          page: 1,
          cache: 0
        }
      };

      (mockQueryBuilder.getManyAndCount as jest.Mock).mockResolvedValue([[], 0]);

      await service.getMany(parsedRequest);

      // Should be limited to maxLimit (100)
      expect(mockQueryBuilder.limit).toHaveBeenCalledWith(100);
    });
  });

  describe('getMany PostgREST dialect (#57/#58/#60)', () => {
    const pgRequest = (over: Partial<ParsedRequest['parsed']> = {}, query: any = {}): ParsedRequest => ({
      query,
      options: {},
      parsed: {
        fields: [], paramsFilter: [], search: {}, filter: [], or: [], join: [],
        sort: [], limit: 20, offset: 0, page: 1, cache: 0,
        dialect: 'postgrest', ...over,
      },
    });

    it('#58 returns a bare array (never the {data,count} envelope), even with offset', async () => {
      const rows = [{ id: 3 }, { id: 4 }];
      (mockQueryBuilder.getMany as jest.Mock).mockResolvedValue(rows);
      // offset present would trigger the nestjsx envelope in decidePagination;
      // the postgrest path must ignore that and return the bare array.
      const res = await service.getMany(pgRequest({ limit: 2, offset: 2 }, { limit: 2, offset: 2 }));
      expect(Array.isArray(res)).toBe(true);
      expect(res).toEqual(rows);
      expect(mockQueryBuilder.getManyAndCount).not.toHaveBeenCalled();
      // limit/offset still window the array
      expect(mockQueryBuilder.limit).toHaveBeenCalledWith(2);
      expect(mockQueryBuilder.offset).toHaveBeenCalledWith(2);
    });

    it('#57 renames output keys from column to alias (fieldAliases)', async () => {
      (mockQueryBuilder.getMany as jest.Mock).mockResolvedValue([
        { id: 1, title: 'A' }, { id: 2, title: 'B' },
      ]);
      const res = await service.getMany(pgRequest({ fieldAliases: { title: 'name' } }));
      expect(res).toEqual([{ id: 1, name: 'A' }, { id: 2, name: 'B' }]);
    });

    it('#60 maps Postgres 42703 (undefined_column) to a 400', async () => {
      const err: any = new Error('column "nonexistent" does not exist');
      err.code = '42703';
      (mockQueryBuilder.getMany as jest.Mock).mockRejectedValue(err);
      await expect(service.getMany(pgRequest())).rejects.toMatchObject({ status: 400 });
    });

    it('#60 rethrows non-42703 errors unchanged', async () => {
      const err: any = new Error('boom');
      err.code = '08006';
      (mockQueryBuilder.getMany as jest.Mock).mockRejectedValue(err);
      await expect(service.getMany(pgRequest())).rejects.toThrow('boom');
    });

    it('nestjsx path is unaffected: 42703 is NOT swallowed to a 400', async () => {
      const err: any = new Error('column "x" does not exist');
      err.code = '42703';
      (mockQueryBuilder.getMany as jest.Mock).mockRejectedValue(err);
      // No dialect marker => nestjsx bare-array path => error propagates raw.
      const nx: ParsedRequest = {
        query: {}, options: {},
        parsed: {
          fields: [], paramsFilter: [], search: {}, filter: [], or: [], join: [],
          sort: [], limit: 20, offset: 0, page: 1, cache: 0,
        },
      };
      await expect(service.getMany(nx)).rejects.toMatchObject({ code: '42703' });
    });
  });

  describe('default order (#92)', () => {
    const req = (over: Partial<ParsedRequest['parsed']> = {}, query: any = {}): ParsedRequest => ({
      query,
      options: {},
      parsed: {
        fields: [], paramsFilter: [], search: {}, filter: [], or: [], join: [],
        sort: [], limit: 20, offset: 0, page: 1, cache: 0, ...over,
      },
    });

    beforeEach(() => {
      (mockQueryBuilder.getMany as jest.Mock).mockResolvedValue([]);
      (mockQueryBuilder.getManyAndCount as jest.Mock).mockResolvedValue([[], 0]);
    });

    const expectPkOrderOnly = () => {
      expect(mockQueryBuilder.orderBy).toHaveBeenCalledTimes(1);
      expect(mockQueryBuilder.orderBy).toHaveBeenCalledWith('entity.id', 'ASC');
      expect(mockQueryBuilder.addOrderBy).not.toHaveBeenCalled();
    };

    it('orders by the primary key when the request sends no sort', async () => {
      await service.getMany(req());
      expectPkOrderOnly();
    });

    it('treats a missing sort like an empty one', async () => {
      await service.getMany(req({ sort: undefined as any }));
      expectPkOrderOnly();
    });

    it('orders by every column of a composite primary key, in key order', async () => {
      const repo = {
        ...mockRepository,
        metadata: { primaryColumns: [{ propertyName: 'tenantId' }, { propertyName: 'id' }] },
      } as unknown as Repository<TestEntity>;
      service = new TypeOrmCrudService(repo, {});
      await service.getMany(req());
      expect(mockQueryBuilder.orderBy).toHaveBeenCalledTimes(1);
      expect(mockQueryBuilder.orderBy).toHaveBeenCalledWith('entity.tenantId', 'ASC');
      expect(mockQueryBuilder.addOrderBy).toHaveBeenCalledTimes(1);
      expect(mockQueryBuilder.addOrderBy).toHaveBeenCalledWith('entity.id', 'ASC');
    });

    it('keeps a caller sort as is and adds no primary-key order (nestjsx)', async () => {
      await service.getMany(req({ sort: [{ field: 'name', order: 'ASC' }] }, { sort: 'name,ASC' }));
      expect(mockQueryBuilder.orderBy).toHaveBeenCalledTimes(1);
      expect(mockQueryBuilder.orderBy).toHaveBeenCalledWith('entity.name', 'ASC', undefined);
      expect(mockQueryBuilder.addOrderBy).not.toHaveBeenCalled();
    });

    it('keeps a caller sort as is and adds no primary-key order (PostgREST)', async () => {
      await service.getMany(
        req({ dialect: 'postgrest', sort: [{ field: 'name', order: 'ASC' }] } as any, { order: 'name.asc' })
      );
      expect(mockQueryBuilder.orderBy).toHaveBeenCalledTimes(1);
      expect(mockQueryBuilder.orderBy).toHaveBeenCalledWith('entity.name', 'ASC', undefined);
      expect(mockQueryBuilder.addOrderBy).not.toHaveBeenCalled();
    });

    it('applies on the paginated envelope path', async () => {
      await service.getMany(req({ limit: 2, offset: 2 }, { limit: 2, offset: 2 }));
      expect(mockQueryBuilder.getManyAndCount).toHaveBeenCalled();
      expectPkOrderOnly();
    });

    it('applies on the bare array path with a limit', async () => {
      service = new TypeOrmCrudService(mockRepository, {});
      await service.getMany(req({ limit: 2 }, { limit: 2 }));
      expect(mockQueryBuilder.getManyAndCount).not.toHaveBeenCalled();
      expect(mockQueryBuilder.limit).toHaveBeenCalledWith(2);
      expectPkOrderOnly();
    });

    it('applies on the bare array path without a limit', async () => {
      service = new TypeOrmCrudService(mockRepository, {});
      await service.getMany(req());
      expect(mockQueryBuilder.getManyAndCount).not.toHaveBeenCalled();
      expectPkOrderOnly();
    });

    it('applies on the PostgREST bare array path', async () => {
      await service.getMany(req({ dialect: 'postgrest', limit: 2, offset: 2 } as any, { limit: 2, offset: 2 }));
      expect(mockQueryBuilder.getManyAndCount).not.toHaveBeenCalled();
      expectPkOrderOnly();
    });
  });

  describe('getOne', () => {
    it('should return single entity', async () => {
      const mockEntity = { id: 1, name: 'Test', status: 'Active', createdAt: new Date() };
      (mockQueryBuilder.getOne as jest.Mock).mockResolvedValue(mockEntity);

      const parsedRequest: ParsedRequest = {
        query: {},
        options: {},
        parsed: {
          fields: [],
          paramsFilter: [{ field: 'id', operator: '$eq', value: 1 }],
          search: {},
          filter: [],
          or: [],
          join: [],
          sort: [],
          limit: 20,
          offset: 0,
          page: 1,
          cache: 0
        }
      };

      const result = await service.getOne(parsedRequest);

      expect(result).toEqual(mockEntity); // bare entity, nestjsx shape
      expect(mockQueryBuilder.getOne).toHaveBeenCalled();
    });

    it('should throw error when entity not found', async () => {
      (mockQueryBuilder.getOne as jest.Mock).mockResolvedValue(null);

      const parsedRequest: ParsedRequest = {
        query: {},
        options: {},
        parsed: {
          fields: [],
          paramsFilter: [{ field: 'id', operator: '$eq', value: 999 }],
          search: {},
          filter: [],
          or: [],
          join: [],
          sort: [],
          limit: 20,
          offset: 0,
          page: 1,
          cache: 0
        }
      };

      await expect(service.getOne(parsedRequest)).rejects.toThrow('Entity not found');
    });
  });

  describe('createOne', () => {
    it('should create and save entity', async () => {
      const dto = { name: 'New Entity', status: 'Active' };
      const mockEntity = { id: 1, ...dto, createdAt: new Date() };

      (mockRepository.create as jest.Mock).mockReturnValue(mockEntity);
      (mockRepository.save as jest.Mock).mockResolvedValue(mockEntity);

      const parsedRequest: ParsedRequest = {
        query: {},
        options: {},
        parsed: {
          fields: [],
          paramsFilter: [],
          search: {},
          filter: [],
          or: [],
          join: [],
          sort: [],
          limit: 20,
          offset: 0,
          page: 1,
          cache: 0
        }
      };

      const result = await service.createOne(parsedRequest, dto);

      // #44 (intended divergence): createOne echoes the SAVED entity as-is —
      // the correct UTC instant — not a re-fetch. We do not replicate
      // nestjsx's timezone-shifted persisted-echo.
      expect(result).toEqual(mockEntity);
      expect(mockRepository.create).toHaveBeenCalledWith(dto);
      expect(mockRepository.save).toHaveBeenCalledWith(mockEntity);
      expect(mockRepository.findOne).not.toHaveBeenCalled();
    });
  });

  describe('createMany empty-bulk guard (#45)', () => {
    const emptyReq: ParsedRequest = {
      query: {}, options: {},
      parsed: { fields: [], paramsFilter: [], search: {}, filter: [], or: [], join: [], sort: [], limit: 20, offset: 0, page: 1, cache: 0 }
    };
    it('400s an empty bulk array with the class-validator message shape', async () => {
      // nestjsx's @ArrayNotEmpty produces {message: ['bulk should not be empty']};
      // Nest renders array-message BadRequestExceptions as 'Bad Request Exception'.
      for (const dto of [{ bulk: [] }, {}]) {
        const err = await service.createMany(emptyReq, dto as any).catch((e: any) => e);
        expect(err.getStatus()).toBe(400);
        expect(err.getResponse().message).toEqual(['bulk should not be empty']);
      }
    });
  });

  describe('primary-key safety on mutations (#43)', () => {
    const reqTargeting = (id: number): ParsedRequest => ({
      query: {},
      options: {},
      parsed: {
        fields: [],
        paramsFilter: [{ field: 'id', operator: '$eq', value: id }],
        search: { id: { $eq: id } },
        filter: [],
        or: [],
        join: [],
        sort: [],
        limit: 20,
        offset: 0,
        page: 1,
        cache: 0
      }
    });

    // updateOne reads and saves through one transaction's manager.
    const inTransaction = () => {
      const manager = {
        createQueryBuilder: jest.fn(() => mockQueryBuilder),
        save: jest.fn(async (_target: unknown, e: unknown) => e)
      };
      (mockRepository as any).manager = { transaction: (work: (m: unknown) => Promise<unknown>) => work(manager) };
      return manager;
    };

    it('updateOne ignores a primary key in the body (keeps the fetched row id)', async () => {
      const existing = { id: 1, name: 'Original', status: 'Active' };
      (mockQueryBuilder.getOne as jest.Mock).mockResolvedValue(existing);
      const manager = inTransaction();

      // Client echoes a fetched entity back with a different id
      await service.updateOne(reqTargeting(1), { id: 999, name: 'Changed' } as any);

      const saved = manager.save.mock.calls[0][1] as any;
      expect(saved.id).toBe(1);      // NOT 999 — identity preserved
      expect(saved.name).toBe('Changed');
    });

    it('updateOne locks the row it reads, and saves nothing when the row does not match', async () => {
      const manager = inTransaction();
      (mockQueryBuilder.getOne as jest.Mock).mockResolvedValue({ id: 1, name: 'Original', status: 'Active' });
      await service.updateOne(reqTargeting(1), { name: 'Changed' } as any);
      expect(mockQueryBuilder.setLock).toHaveBeenCalledWith('pessimistic_write');
      expect(manager.save).toHaveBeenCalledTimes(1);

      (mockQueryBuilder.getOne as jest.Mock).mockResolvedValue(null);
      await expect(service.updateOne(reqTargeting(1), { name: 'Late' } as any)).rejects.toThrow('TestEntity not found');
      expect(manager.save).toHaveBeenCalledTimes(1);
    });

    it('replaceOne targets the route id, not a body id', async () => {
      const existing = { id: 1, name: 'Original', status: 'Active' };
      (mockQueryBuilder.getOne as jest.Mock).mockResolvedValue(existing);
      (mockRepository.save as jest.Mock).mockImplementation(async (e) => e);

      await service.replaceOne(reqTargeting(1), { id: 999, name: 'Replaced', status: 'Draft' } as any);

      const saved = (mockRepository.save as jest.Mock).mock.calls[0][0];
      expect(saved.id).toBe(1);      // route wins over body
      expect(saved.name).toBe('Replaced');
    });
  });

  describe('auth.persist on mutation bodies', () => {
    const pinned = (id?: number): ParsedRequest => ({
      query: {},
      options: {},
      parsed: {
        fields: [],
        paramsFilter: id === undefined ? [] : [{ field: 'id', operator: '$eq', value: id }],
        search: {},
        filter: [],
        or: [],
        join: [],
        sort: [],
        limit: 20,
        offset: 0,
        page: 1,
        cache: 0,
        authPersist: { workspaceId: 1 }
      }
    });
    // The entity has a `workspace` relation joined on the pinned column.
    const withRelation = {
      ...mockRepository,
      metadata: {
        primaryColumns: [{ propertyName: 'id' }],
        relations: [
          { propertyName: 'workspace', joinColumns: [{ propertyName: 'workspaceId' }] },
          { propertyName: 'author', joinColumns: [{ propertyName: 'authorId' }] }
        ]
      }
    } as unknown as Repository<TestEntity>;
    const body = { name: 'A', workspaceId: 2, workspace: { id: 2 }, author: { id: 5 } };

    beforeEach(() => {
      service = new TypeOrmCrudService(withRelation, {});
      (mockRepository.create as jest.Mock).mockImplementation((e) => e);
      (mockRepository.save as jest.Mock).mockImplementation(async (e) => e);
    });

    it('createOne saves the pinned value and no relation object for that column', async () => {
      const saved: any = await service.createOne(pinned(), { id: 9, ...body } as any);
      expect(saved).toEqual({ name: 'A', workspaceId: 1, author: { id: 5 } });
    });

    it('createMany does the same for every row', async () => {
      const saved: any = await service.createMany(pinned(), { bulk: [{ id: 9, ...body }, body] } as any);
      expect(saved).toEqual([
        { name: 'A', workspaceId: 1, author: { id: 5 } },
        { name: 'A', workspaceId: 1, author: { id: 5 } }
      ]);
    });

    it('updateOne and replaceOne do the same', async () => {
      (mockQueryBuilder.getOne as jest.Mock).mockResolvedValue({ id: 1, name: 'Old', workspaceId: 1 });
      // updateOne reads and saves through one transaction's manager.
      const manager = {
        createQueryBuilder: jest.fn(() => mockQueryBuilder),
        save: jest.fn(async (_target: unknown, e: unknown) => e)
      };
      (withRelation as any).manager = { transaction: (work: (m: unknown) => Promise<unknown>) => work(manager) };
      expect(await service.updateOne(pinned(1), body as any)).toEqual({ id: 1, name: 'A', workspaceId: 1, author: { id: 5 } });
      expect(await service.replaceOne(pinned(1), body as any)).toEqual({ id: 1, name: 'A', workspaceId: 1, author: { id: 5 } });
    });

    describe('a key the caller chooses', () => {
      // A slug key the database does not generate, on a tenant-scoped entity.
      const keyed = (existing: unknown) => {
        const manager = {
          findOne: jest.fn(async () => existing),
          save: jest.fn(async (_target: unknown, e: unknown) => e)
        };
        const transaction = jest.fn((...args: any[]) => args[args.length - 1](manager));
        const repo = {
          ...mockRepository,
          metadata: { name: 'Doc', primaryColumns: [{ propertyName: 'slug', isGenerated: false }], relations: [] },
          manager: {
            transaction,
            connection: {
              options: { type: 'postgres' },
              entityMetadatas: [{ foreignKeys: [{ name: 'FK_kind', referencedEntityMetadata: { name: 'Kind' } }] }]
            }
          }
        } as unknown as Repository<TestEntity>;
        service = new TypeOrmCrudService(repo, {});
        return { manager, transaction };
      };

      it('is kept, looked up, and saved in one REPEATABLE READ transaction', async () => {
        const { manager, transaction } = keyed(null);
        const saved: any = await service.createOne(pinned(), { slug: 'plan', name: 'A', workspaceId: 2 } as any);

        expect(saved).toEqual({ slug: 'plan', name: 'A', workspaceId: 1 });
        expect(transaction.mock.calls[0][0]).toBe('REPEATABLE READ');
        expect(manager.findOne).toHaveBeenCalledWith(TestEntity, { where: { slug: 'plan' }, withDeleted: true });
        expect(mockRepository.save).not.toHaveBeenCalled();
      });

      it('answers 409 when a row has the key, and saves nothing', async () => {
        const { manager } = keyed({ slug: 'plan', workspaceId: 2 });
        const err: any = await service.createOne(pinned(), { slug: 'plan', name: 'A' } as any).catch((e) => e);

        expect(err.getStatus()).toBe(409);
        expect(manager.save).not.toHaveBeenCalled();
      });

      it('answers 409 when another request inserts the key after the lookup', async () => {
        const { transaction } = keyed(null);
        transaction.mockImplementationOnce(async () => {
          throw Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
        });
        const err: any = await service.createOne(pinned(), { slug: 'plan', name: 'A' } as any).catch((e) => e);
        expect(err.getStatus()).toBe(409);
      });

      it('answers 422 and names the entity when a link names a row that does not exist', async () => {
        const { transaction } = keyed(null);
        const failsWith = async (error: object) => {
          transaction.mockImplementationOnce(async () => {
            throw Object.assign(new Error('insert or update on table "test" violates foreign key constraint'), { driverError: error });
          });
          return service.createOne(pinned(), { slug: 'plan', name: 'A' } as any).catch((e) => e) as any;
        };

        const known = await failsWith({ code: '23503', constraint: 'FK_kind' });
        expect(known.getStatus()).toBe(422);
        expect(known.getResponse()).toMatchObject({
          code: 'PARENT_NOT_FOUND',
          message: 'The Kind of this row does not exist. Create it first.',
        });
        const other = await failsWith({ code: '23503', constraint: 'by_hand' });
        expect(other.getResponse().message).toBe('A row that this row links to does not exist. Create it first.');
        // A row that a save removes is still in use: not a missing parent.
        const inUse = await failsWith({ code: '23503', constraint: 'FK_kind', detail: 'Key (id)=(1) is still referenced from table "test".' });
        expect(inUse.message).toContain('violates foreign key');
      });

      it('answers 409 for a bulk create that repeats a key, before any query', async () => {
        const { transaction } = keyed(null);
        const bulk = [{ slug: 'x', name: 'A' }, { slug: 'x', name: 'B' }];
        const err: any = await service.createMany(pinned(), { bulk } as any).catch((e) => e);

        expect(err.getStatus()).toBe(409);
        expect(transaction).not.toHaveBeenCalled();
      });

      it('400s a key that is not a single value', async () => {
        keyed(null);
        const err: any = await service.createOne(pinned(), { slug: { $ne: '' }, name: 'A' } as any).catch((e) => e);
        expect(err.getStatus()).toBe(400);
      });

      describe('and one key column is the foreign key of a relation', () => {
        // save() reads the relation before the column, so { kind: { id } } names a row too.
        const related = (existing: unknown) => {
          const manager = {
            findOne: jest.fn(async () => existing),
            save: jest.fn(async (_target: unknown, e: unknown) => e),
            createQueryBuilder: jest.fn(() => mockQueryBuilder)
          };
          const repo = {
            ...mockRepository,
            metadata: {
              name: 'Tagging',
              primaryColumns: [
                { propertyName: 'slug', isGenerated: false },
                { propertyName: 'kindId', isGenerated: false }
              ],
              relations: [
                {
                  propertyName: 'kind',
                  isManyToOne: true,
                  joinColumns: [{ propertyName: 'kindId', isPrimary: true, referencedColumn: { propertyName: 'id' } }]
                },
                { propertyName: 'author', isManyToOne: true, joinColumns: [{ propertyName: 'authorId', isPrimary: false }] }
              ]
            },
            manager: {
              transaction: (...args: any[]) => args[args.length - 1](manager),
              connection: { options: { type: 'postgres' } }
            }
          } as unknown as Repository<TestEntity>;
          service = new TypeOrmCrudService(repo, {});
          return manager;
        };

        it('a create reads the relation object as the key column and looks that key up', async () => {
          const manager = related(null);
          const body = { slug: 't', kindId: 999, kind: { id: 1 }, author: { id: 5 } };
          const saved: any = await service.createOne(pinned(), body as any);

          expect(manager.findOne).toHaveBeenCalledWith(TestEntity, { where: { slug: 't', kindId: 1 }, withDeleted: true });
          expect(saved).toEqual({ slug: 't', kindId: 1, author: { id: 5 }, workspaceId: 1 });
        });

        it('an update and a replace drop the relation object with the key columns', async () => {
          const manager = related(null);
          (mockQueryBuilder.getOne as jest.Mock).mockResolvedValue({ slug: 't', kindId: 2, note: 'old' });
          (mockRepository.save as jest.Mock).mockImplementation(async (e) => e);
          const body = { kind: { id: 1 }, kindId: 1, note: 'new' };

          expect(await service.updateOne(pinned(), body as any)).toEqual({ slug: 't', kindId: 2, note: 'new', workspaceId: 1 });
          expect(await service.replaceOne(pinned(), body as any)).toEqual({ slug: 't', kindId: 2, note: 'new', workspaceId: 1 });
          expect(manager.save).toHaveBeenCalledTimes(1);
        });
      });

      it('is insert-only too when CrudAuth insertOnly marks the caller and persist pins nothing', async () => {
        const { manager } = keyed({ slug: 'plan' });
        const req = pinned();
        req.parsed.authPersist = {};
        req.parsed.authInsertOnly = true;
        const err: any = await service.createOne(req, { slug: 'plan', name: 'A' } as any).catch((e) => e);
        expect(err.getStatus()).toBe(409);
        expect(manager.save).not.toHaveBeenCalled();
      });

      it('saves without the lookup when the body leaves the key out', async () => {
        const { transaction } = keyed(null);
        await service.createOne(pinned(), { name: 'A' } as any);
        expect(transaction).not.toHaveBeenCalled();
        expect(mockRepository.save).toHaveBeenCalledWith({ name: 'A', workspaceId: 1 });
      });
    });

    it('createOne keeps a body id when persist pins nothing', async () => {
      const req = pinned();
      req.parsed.authPersist = {};
      // The key is looked up for every caller, so a create never replaces a row (apsoai/cli#417).
      const manager = { findOne: jest.fn(async (): Promise<unknown> => null), save: jest.fn(async (_target: unknown, e: unknown) => e) };
      (withRelation as any).manager = {
        transaction: (...args: any[]) => args[args.length - 1](manager),
        connection: { options: { type: 'postgres' } }
      };
      const saved: any = await service.createOne(req, { id: 9, name: 'A' } as any);
      expect(saved).toEqual({ id: 9, name: 'A' });

      manager.findOne.mockResolvedValue({ id: 9, name: 'B' });
      const err: any = await service.createOne(req, { id: 9, name: 'A' } as any).catch((e) => e);
      expect(err.getStatus()).toBe(409);
      expect(manager.save).toHaveBeenCalledTimes(1);
    });
  });

  describe('buildCondition', () => {
    const build = (operator: string, value: any = 'value') =>
      (service as any).buildCondition('field', operator, value, { n: 0 });

    it('builds scalar operator clauses with bound params', () => {
      expect(build('$eq')).toEqual({ clause: 'entity.field = :p0', params: { p0: 'value' } });
      expect(build('$ne')).toEqual({ clause: 'entity.field != :p0', params: { p0: 'value' } });
      expect(build('$gt', 5)).toEqual({ clause: 'entity.field > :p0', params: { p0: 5 } });
      expect(build('$lte', 5)).toEqual({ clause: 'entity.field <= :p0', params: { p0: 5 } });
    });

    it('$like / $ilike take raw patterns (PostgREST dialect, values pre-wildcarded)', () => {
      expect(build('$like', '%ada%')).toEqual({ clause: 'entity.field LIKE :p0', params: { p0: '%ada%' } });
      expect(build('$ilike', 'A%')).toEqual({ clause: 'LOWER(entity.field) LIKE LOWER(:p0)', params: { p0: 'A%' } });
    });

    it('binds raw negative patterns without adding wildcards', () => {
      expect(build('$nlike', 'Al%')).toEqual({ clause: 'entity.field NOT LIKE :p0', params: { p0: 'Al%' } });
      expect(build('$nilike', 'ETA')).toEqual({ clause: 'LOWER(entity.field) NOT LIKE LOWER(:p0)', params: { p0: 'ETA' } });
    });

    it('wraps LIKE values at build time', () => {
      expect(build('$starts', 'Jo')).toEqual({ clause: 'entity.field LIKE :p0', params: { p0: 'Jo%' } });
      expect(build('$ends', 'hn')).toEqual({ clause: 'entity.field LIKE :p0', params: { p0: '%hn' } });
      expect(build('$cont', 'oh')).toEqual({ clause: 'entity.field LIKE :p0', params: { p0: '%oh%' } });
      expect(build('$excl', 'oh')).toEqual({ clause: 'entity.field NOT LIKE :p0', params: { p0: '%oh%' } });
      expect(build('$contL', 'OH')).toEqual({ clause: 'LOWER(entity.field) LIKE :p0', params: { p0: '%oh%' } });
      expect(build('$exclL', 'OH')).toEqual({ clause: 'LOWER(entity.field) NOT LIKE :p0', params: { p0: '%oh%' } });
    });

    it('binds arrays with the TypeORM spread syntax', () => {
      expect(build('$in', ['a', 'b'])).toEqual({
        clause: 'entity.field IN (:...p0)',
        params: { p0: ['a', 'b'] }
      });
      expect(build('$notin', [1, 2])).toEqual({
        clause: 'entity.field NOT IN (:...p0)',
        params: { p0: [1, 2] }
      });
      // #41: L-variant multi-value ops lower only the column; values as given
      expect(build('$inL', ['A', 'B'])).toEqual({
        clause: 'LOWER(entity.field) IN (:...p0)',
        params: { p0: ['A', 'B'] }
      });
    });

    it('binds $between as two params', () => {
      expect(build('$between', [1, 10])).toEqual({
        clause: 'entity.field BETWEEN :p0 AND :p1',
        params: { p0: 1, p1: 10 }
      });
    });

    it('emits valueless clauses for null checks', () => {
      expect(build('$isnull', undefined)).toEqual({ clause: 'entity.field IS NULL', params: {} });
      expect(build('$notnull', undefined)).toEqual({ clause: 'entity.field IS NOT NULL', params: {} });
    });

    it('rejects empty arrays with 400; unknown operators fall through to equality (nestjsx s= behavior)', () => {
      expect(() => build('$in', [])).toThrow('$in expects a non-empty array');
      expect(() => build('$between', [1])).toThrow('$between expects exactly two values');
      expect(build('$bogus', 5)).toEqual({ clause: 'entity.field = :p0', params: { p0: 5 } });
    });
  });

  describe('array and range operators (#54)', () => {
    const build = (operator: string, value: any) =>
      (service as any).buildCondition('tags', operator, value, { n: 0 });

    it('[54.1] builds $cs as @> with the literal bound as a parameter', () => {
      expect(build('$cs', '{red,blue}')).toEqual({ clause: 'entity.tags @> :p0', params: { p0: '{red,blue}' } });
    });

    it('[54.2] builds $cd as <@', () => {
      expect(build('$cd', '{red,blue}')).toEqual({ clause: 'entity.tags <@ :p0', params: { p0: '{red,blue}' } });
    });

    it('[54.3] builds $ov as &&', () => {
      expect(build('$ov', '{blue,green}')).toEqual({ clause: 'entity.tags && :p0', params: { p0: '{blue,green}' } });
    });

    it('[54.4] accepts range and empty range literals', () => {
      expect(build('$ov', '[8,13)')).toEqual({ clause: 'entity.tags && :p0', params: { p0: '[8,13)' } });
      expect(build('$ov', 'empty')).toEqual({ clause: 'entity.tags && :p0', params: { p0: 'empty' } });
    });

    it('[54.5] wraps the negated operators in NOT (...)', () => {
      expect(build('$ncs', '{red}')).toEqual({ clause: 'NOT (entity.tags @> :p0)', params: { p0: '{red}' } });
      expect(build('$ncd', '{red}')).toEqual({ clause: 'NOT (entity.tags <@ :p0)', params: { p0: '{red}' } });
      expect(build('$nov', '{red}')).toEqual({ clause: 'NOT (entity.tags && :p0)', params: { p0: '{red}' } });
    });

    it('[54.7] accepts a JS array from the s= form, an empty one included', () => {
      expect(build('$cs', ['red'])).toEqual({ clause: 'entity.tags @> :p0', params: { p0: ['red'] } });
      expect(build('$cd', [])).toEqual({ clause: 'entity.tags <@ :p0', params: { p0: [] } });
    });

    it('[54.8] rejects a value that is not an array or a literal with 400 naming the operator', () => {
      expect(() => build('$cs', 'red')).toThrow('$cs expects an array');
      expect(() => build('$ov', 5)).toThrow('$ov expects an array');
      expect(() => build('$ncd', null)).toThrow('$ncd expects an array');
      expect(() => build('$cs', { a: 1 })).toThrow('$cs expects an array');
    });

    it('[54.10] never puts the value into the clause text', () => {
      const evil = '{"red\') OR 1=1; DROP TABLE listings; --"}';
      const { clause, params } = build('$cs', evil);
      expect(clause).toBe('entity.tags @> :p0');
      expect(clause).not.toContain('DROP');
      expect(params).toEqual({ p0: evil });
    });
  });

  // The read finds the row in every case below. What the DELETE statement
  // reports decides whether this request deleted it. The same behaviour runs
  // against a database in crud-parity/test/concurrent-delete.spec.ts.
  describe('deleteOne', () => {
    const row = { id: 7, name: 'single use', status: 'Active', createdAt: new Date('2026-11-13T00:00:00.000Z') };
    const req = {
      parsed: { paramsFilter: [{ field: 'id', operator: '$eq', value: 7 }], search: {} },
      options: {}
    } as unknown as ParsedRequest;

    const run = async (deleteResult: unknown, returning = true) => {
      (mockQueryBuilder.getOne as jest.Mock).mockResolvedValue(row);
      const take: any = {};
      for (const step of ['delete', 'from', 'where', 'callListeners', 'returning']) take[step] = jest.fn(() => take);
      take.execute = jest.fn().mockResolvedValue(deleteResult);
      const manager = {
        createQueryBuilder: jest.fn((target?: unknown) => (target ? mockQueryBuilder : take)),
        remove: jest.fn(),
        connection: { driver: { isReturningSqlSupported: () => returning } }
      };
      (mockRepository as any).manager = { transaction: (work: (m: unknown) => Promise<void>) => work(manager) };
      const outcome = await service.deleteOne(req).then(
        () => 'deleted',
        (error: Error) => error.message
      );
      return { outcome, manager, take };
    };

    it('deletes the row it read and still calls remove() with the entity', async () => {
      const { outcome, manager, take } = await run({ raw: [{ id: 7 }], affected: 1 });
      expect(outcome).toBe('deleted');
      expect(take.where).toHaveBeenCalledWith({ id: 7 });
      expect(take.callListeners).toHaveBeenCalledWith(false);
      expect(manager.remove).toHaveBeenCalledWith(row);
    });

    it('answers not found when another request deleted the row after the read', async () => {
      const { outcome, manager } = await run({ raw: [], affected: 0 });
      expect(outcome).toBe('TestEntity not found');
      expect(manager.remove).not.toHaveBeenCalled();
    });

    it('reads the deleted rows when the driver reports no row count', async () => {
      expect((await run({ raw: [] })).outcome).toBe('TestEntity not found');
      expect((await run({ raw: [{ id: 7 }] })).outcome).toBe('deleted');
    });

    it('does not ask for the row back where the database cannot return it', async () => {
      const { outcome, take } = await run({ raw: {}, affected: 1 }, false);
      expect(outcome).toBe('deleted');
      expect(take.returning).not.toHaveBeenCalled();
    });
  });
  describe('@Crud options from #106', () => {
    const columns = ['id', 'name', 'email', 'active', 'secret', 'authorId'].map(propertyName => ({
      propertyName,
      propertyPath: propertyName,
      databaseName: propertyName,
      isSelect: propertyName !== 'secret',
    }));
    const qb = (): any => ({
      ...(mockQueryBuilder as any),
      cache: jest.fn().mockReturnThis(),
      getMany: jest.fn().mockResolvedValue([]),
      getManyAndCount: jest.fn().mockResolvedValue([[], 0]),
      getOne: jest.fn().mockResolvedValue({ id: 1 }),
    });
    let builder: any;
    let manager: { createQueryBuilder: jest.Mock; save: jest.Mock };
    const repo = {
      ...mockRepository,
      metadata: {
        name: 'Post',
        columns,
        primaryColumns: [{ propertyName: 'id', isGenerated: true }],
        relations: [{ propertyName: 'author', joinColumns: [{ propertyName: 'authorId' }], isManyToOne: true }],
        findColumnWithPropertyName: () => undefined,
      },
    } as unknown as Repository<TestEntity>;
    const req = (parsed: Partial<ParsedRequest['parsed']> = {}, options: ParsedRequest['options'] = {}, query: any = {}): ParsedRequest => ({
      query,
      options,
      parsed: {
        fields: [],
        paramsFilter: [],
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
    let svc: TypeOrmCrudService<TestEntity>;

    beforeEach(() => {
      builder = qb();
      (repo as any).createQueryBuilder = jest.fn(() => builder);
      (repo as any).create = jest.fn((e: unknown) => e);
      (repo as any).save = jest.fn(async (e: unknown) => e);
      manager = { createQueryBuilder: jest.fn(() => builder), save: jest.fn(async (_t: unknown, e: unknown) => e) };
      (repo as any).manager = { transaction: (work: (m: unknown) => Promise<unknown>) => work(manager) };
      svc = new TypeOrmCrudService(repo, {});
    });

    const select = (parsed: Partial<ParsedRequest['parsed']>, query: any) =>
      (svc as any).getSelect(req(parsed).parsed, query);

    it('[106.1] selects every column but the excluded ones when fields is empty, and never a select: false column', async () => {
      expect(select({}, { exclude: ['email'] })).toEqual(['entity.id', 'entity.name', 'entity.active', 'entity.authorId']);
      await svc.getMany(req({}, { query: { exclude: ['email'] } }));
      expect(builder.select).toHaveBeenCalledWith(['entity.id', 'entity.name', 'entity.active', 'entity.authorId']);
    });

    it('[106.1] selects nothing explicitly when no fields, exclude or persist are set', async () => {
      await svc.getMany(req());
      expect(builder.select).not.toHaveBeenCalled();
    });

    it('[106.2] drops an excluded column the request names in fields', () => {
      expect(select({ fields: ['name', 'email'] }, { exclude: ['email'] })).toEqual(['entity.id', 'entity.name']);
      expect(select({ fields: ['email'] }, { exclude: ['email'], persist: ['active'] })).toEqual(['entity.id', 'entity.active']);
    });

    it('[106.3] adds persisted columns and the primary key, once each', () => {
      expect(select({ fields: ['name', 'active', 'id'] }, { persist: ['active'] })).toEqual(['entity.id', 'entity.active', 'entity.name']);
      // persist and the primary key are added after exclude, as in nestjsx.
      expect(select({ fields: ['name'] }, { exclude: ['active', 'id'], persist: ['active'] })).toEqual(['entity.id', 'entity.active', 'entity.name']);
    });

    it('[106.4] caches list reads for query.cache milliseconds, paginated or not', async () => {
      await svc.getMany(req({}, { query: { cache: 60000 } }));
      expect(builder.cache).toHaveBeenCalledWith(60000);
      builder.cache.mockClear();
      await svc.getMany(req({ page: 1 }, { query: { cache: 60000 } }, { page: 1 }));
      expect(builder.cache).toHaveBeenCalledWith(60000);
      expect(builder.getManyAndCount).toHaveBeenCalled();
    });

    it('[106.4] uses TypeORM\'s default duration for query.cache true, and does not cache without query.cache', async () => {
      await svc.getMany(req({}, { query: { cache: true } }));
      expect(builder.cache).toHaveBeenCalledWith(true);
      builder.cache.mockClear();
      await svc.getMany(req());
      await svc.getOne(req());
      expect(builder.cache).not.toHaveBeenCalled();
    });

    it('[106.10] caches single-row reads for query.cache milliseconds', async () => {
      await svc.getOne(req({}, { query: { cache: 60000 } }));
      expect(builder.cache).toHaveBeenCalledWith(60000);
    });

    it('[106.5] turns the cache off for a request that sends cache=0', async () => {
      await svc.getMany(req({ cache: 0 }, { query: { cache: 60000 } }));
      await svc.getOne(req({ cache: 0 }, { query: { cache: 60000 } }));
      expect(builder.cache.mock.calls).toEqual([[false], [false]]);
    });

    const nested = (authPersist?: Record<string, unknown>) =>
      req({
        paramsFilter: [
          { field: 'authorId', operator: '$eq', value: 1 },
          { field: 'id', operator: '$eq', value: 5 },
        ],
        authPersist,
      });
    const withRoutes = (r: ParsedRequest, routes: any): ParsedRequest => ({ ...r, options: { ...r.options, routes } });
    const existing = { id: 5, name: 'Old', authorId: 1, active: true };

    it('[106.6] PATCH and PUT keep route values over the body, and drop a relation that names a route column', async () => {
      builder.getOne.mockResolvedValue({ ...existing });
      await svc.updateOne(nested(), { authorId: 2, author: { id: 2 }, name: 'New' } as any);
      expect(manager.save.mock.calls[0][1]).toEqual({ id: 5, name: 'New', authorId: 1, active: true });

      await svc.replaceOne(nested(), { authorId: 2, author: { id: 2 }, name: 'New', id: 9 } as any);
      expect((repo.save as jest.Mock).mock.calls[0][0]).toEqual({ name: 'New', authorId: 1, id: 5 });
    });

    it('[106.6] auth.persist still wins over the route value', async () => {
      builder.getOne.mockResolvedValue({ ...existing });
      await svc.updateOne(nested({ authorId: 7 }), { authorId: 2 } as any);
      expect(manager.save.mock.calls[0][1]).toMatchObject({ authorId: 7 });
    });

    it('[106.7] with allowParamsOverride the body wins over route values, never over the primary key', async () => {
      const routes = { updateOneBase: { allowParamsOverride: true }, replaceOneBase: { allowParamsOverride: true } };
      builder.getOne.mockResolvedValue({ ...existing });
      await svc.updateOne(withRoutes(nested(), routes), { authorId: 2, id: 3 } as any);
      expect(manager.save.mock.calls[0][1]).toEqual({ ...existing, authorId: 2 });

      await svc.replaceOne(withRoutes(nested(), routes), { authorId: 3, id: 3, name: 'Put' } as any);
      expect((repo.save as jest.Mock).mock.calls[0][0]).toEqual({ authorId: 3, name: 'Put', id: 5 });
      // Route values fill fields the body leaves out.
      await svc.replaceOne(withRoutes(nested(), routes), { name: 'Put' } as any);
      expect((repo.save as jest.Mock).mock.calls[1][0]).toEqual({ authorId: 1, name: 'Put', id: 5 });
    });

    it('[106.9] answers a mutation with only the columns a read returns, keeping the entity prototype', async () => {
      const options = { query: { exclude: ['email'] } };
      class Row { constructor(values: object) { Object.assign(this, values); } }
      (repo as any).create = jest.fn((e: object) => new Row(e));
      const created: any = await svc.createOne(req({}, options), { name: 'B', email: 'b@x', active: true, secret: 's', notAColumn: 1, author: { id: 1 } } as any);
      expect(created).toBeInstanceOf(Row);
      expect({ ...created }).toEqual({ name: 'B', active: true, author: { id: 1 } });

      builder.getOne.mockResolvedValue({ id: 1, name: 'A', email: 'a@x', active: true });
      expect(await svc.updateOne(req({ paramsFilter: [{ field: 'id', operator: '$eq', value: 1 }] }, options), { name: 'C' } as any)).toEqual({ id: 1, name: 'C', active: true });
      expect(await svc.replaceOne(req({ paramsFilter: [{ field: 'id', operator: '$eq', value: 1 }] }, options), { name: 'D', email: 'd@x' } as any)).toEqual({ id: 1, name: 'D' });
    });

    it('[106.9] narrows a mutation response to ?fields=, as the nestjsx re-read does', async () => {
      const saved = await svc.createOne(req({ fields: ['name'] }), { name: 'B', email: 'b@x', active: true } as any);
      expect(saved).toEqual({ name: 'B' });
    });

    it('[106.9] keeps only the selected columns of an embedded object in a mutation response', async () => {
      const embeddedColumns = [
        { propertyName: 'id', propertyPath: 'id', isSelect: true },
        { propertyName: 'name', propertyPath: 'name', isSelect: true },
        { propertyName: 'displayName', propertyPath: 'profile.displayName', isSelect: true },
        { propertyName: 'privateNote', propertyPath: 'profile.privateNote', isSelect: true },
      ];
      const embeddedRepo = { ...(repo as any), metadata: { ...(repo as any).metadata, columns: embeddedColumns, relations: [] } };
      const embeddedSvc = new TypeOrmCrudService(embeddedRepo as Repository<TestEntity>, {});
      builder.getOne.mockResolvedValue({ id: 1, name: 'A', profile: { displayName: 'a', privateNote: 'hidden' } });
      const one = req({ paramsFilter: [{ field: 'id', operator: '$eq', value: 1 }] }, { query: { exclude: ['profile.privateNote'] } });
      expect(await embeddedSvc.updateOne(one, { name: 'C' } as any)).toEqual({ id: 1, name: 'C', profile: { displayName: 'a' } });
      // An embedded object with no selected column is removed.
      const none = req({ paramsFilter: [{ field: 'id', operator: '$eq', value: 1 }] }, { query: { exclude: ['profile.displayName', 'profile.privateNote'] } });
      builder.getOne.mockResolvedValue({ id: 1, name: 'A', profile: { displayName: 'a', privateNote: 'hidden' } });
      expect(await embeddedSvc.updateOne(none, { name: 'D' } as any)).toEqual({ id: 1, name: 'D' });
    });

    it('[106.3] does not let query.persist select a select: false column', () => {
      expect(select({}, { persist: ['secret', 'active'] })).toEqual(['entity.id', 'entity.active', 'entity.name', 'entity.email', 'entity.authorId']);
      expect(select({ fields: ['name'] }, { persist: ['secret'] })).toEqual(['entity.id', 'entity.name']);
    });

    it('[106.6] POST keeps the route values over the body, in createOne and createMany', async () => {
      const route = req({ paramsFilter: [{ field: 'authorId', operator: '$eq', value: 1 }] });
      await svc.createOne(route, { name: 'New', authorId: 2, author: { id: 2 } } as any);
      expect((repo.save as jest.Mock).mock.calls[0][0]).toEqual({ name: 'New', authorId: 1 });
      await svc.createMany(route, { bulk: [{ name: 'A', authorId: 2 }, { name: 'B', author: { id: 3 } }] } as any);
      expect((repo.save as jest.Mock).mock.calls[1][0]).toEqual([{ name: 'A', authorId: 1 }, { name: 'B', authorId: 1 }]);
      // auth.persist still wins over the route value on create.
      await svc.createOne(req({ paramsFilter: [{ field: 'authorId', operator: '$eq', value: 1 }], authPersist: { authorId: 7 } }), { name: 'P', authorId: 2 } as any);
      expect((repo.save as jest.Mock).mock.calls[2][0]).toMatchObject({ authorId: 7 });
    });

    it('[106.8] with returnShallow answers with the saved row as written', async () => {
      const routes = { createOneBase: { returnShallow: true }, updateOneBase: { returnShallow: true }, replaceOneBase: { returnShallow: true } };
      const options = { query: { exclude: ['email'] }, routes };
      const body = { name: 'B', email: 'b@x', active: true };
      expect(await svc.createOne(req({}, options), { ...body } as any)).toEqual(body);
      builder.getOne.mockResolvedValue({ id: 1, name: 'A', email: 'a@x', active: true });
      const one = req({ paramsFilter: [{ field: 'id', operator: '$eq', value: 1 }] }, options);
      expect(await svc.updateOne(one, { age: 3 } as any)).toEqual({ id: 1, name: 'A', email: 'a@x', active: true, age: 3 });
      expect(await svc.replaceOne(one, { ...body } as any)).toEqual({ ...body, id: 1 });
      });
    });

  describe('recoverOne', () => {
    const req = {
      parsed: { paramsFilter: [{ field: 'id', operator: '$eq', value: 1 }], search: {} },
      options: {}
    } as unknown as ParsedRequest;

    it('[118.7] keeps the restore call for an entity with no @DeleteDateColumn', async () => {
      const row = { id: 1, name: 'kept', status: 'Active', createdAt: new Date('2026-11-13T00:00:00.000Z') };
      (mockQueryBuilder as any).withDeleted = jest.fn().mockReturnThis();
      (mockQueryBuilder.getOne as jest.Mock).mockResolvedValue(row);
      const manager = {
        createQueryBuilder: jest.fn(() => mockQueryBuilder),
        restore: jest.fn().mockResolvedValue({ affected: 1 })
      };
      (mockRepository as any).manager = { transaction: (work: (m: unknown) => Promise<unknown>) => work(manager) };
      (mockRepository as any).metadata = {
        name: 'TestEntity',
        deleteDateColumn: undefined,
        primaryColumns: [{ propertyName: 'id', getEntityValue: (e: any) => e.id }]
      };
      try {
        await expect(service.recoverOne(req)).resolves.toEqual(row);
        expect(manager.restore).toHaveBeenCalledTimes(1);
        expect(manager.restore.mock.calls[0][0]).toBe(TestEntity);
        const criteria = manager.restore.mock.calls[0][1];
        expect(criteria).toEqual({ id: 1 });
        expect(Object.keys(criteria)).toEqual(['id']);
      } finally {
        delete (mockRepository as any).metadata;
      }
    });

    it('[134.3] rejects the recover and runs no restore when the entity metadata read fails', async () => {
      const row = { id: 1, name: 'kept', status: 'Active', createdAt: new Date('2026-11-13T00:00:00.000Z') };
      (mockQueryBuilder as any).withDeleted = jest.fn().mockReturnThis();
      (mockQueryBuilder.getOne as jest.Mock).mockResolvedValue(row);
      const manager = {
        createQueryBuilder: jest.fn(() => mockQueryBuilder),
        restore: jest.fn().mockResolvedValue({ affected: 1 })
      };
      (mockRepository as any).manager = { transaction: (work: (m: unknown) => Promise<unknown>) => work(manager) };
      const saved = Object.getOwnPropertyDescriptor(mockRepository, 'metadata');
      Object.defineProperty(mockRepository, 'metadata', {
        configurable: true,
        get: () => {
          throw new Error('No metadata for "TestEntity" was found.');
        }
      });
      try {
        await expect(service.recoverOne(req)).rejects.toThrow('No metadata for "TestEntity" was found.');
        expect(mockQueryBuilder.getOne).toHaveBeenCalledTimes(1);
        expect(manager.restore).not.toHaveBeenCalled();
      } finally {
        if (saved) Object.defineProperty(mockRepository, 'metadata', saved);
        else delete (mockRepository as any).metadata;
      }
    });

    it('[134.4] restores by primary key only when the entity has no delete-date column', async () => {
      const row = { id: 1, name: 'kept', status: 'Active', createdAt: new Date('2026-11-13T00:00:00.000Z') };
      (mockQueryBuilder as any).withDeleted = jest.fn().mockReturnThis();
      (mockQueryBuilder.getOne as jest.Mock).mockResolvedValue(row);
      const manager = {
        createQueryBuilder: jest.fn(() => mockQueryBuilder),
        restore: jest.fn().mockResolvedValue({ affected: 1 })
      };
      (mockRepository as any).manager = { transaction: (work: (m: unknown) => Promise<unknown>) => work(manager) };
      (mockRepository as any).metadata = {
        name: 'TestEntity',
        primaryColumns: [{ propertyName: 'id', getEntityValue: (e: any) => e.id }]
      };
      try {
        await service.recoverOne(req);
        expect(manager.restore).toHaveBeenCalledTimes(1);
        const criteria = manager.restore.mock.calls[0][1];
        expect(JSON.stringify(criteria)).toBe('{"id":1}');
        expect(Object.keys(criteria)).toEqual(['id']);
      } finally {
        delete (mockRepository as any).metadata;
      }
    });
  });
describe('embedded column paths (#120)', () => {
    const embeddedColumns = (hidePrivateNote = false) =>
      [
        ['id', 'id'],
        ['name', 'name'],
        ['ownerId', 'profile.ownerId'],
        ['teamId', 'profile.teamId'],
        ['displayName', 'profile.displayName'],
        ['privateNote', 'profile.privateNote'],
      ].map(([propertyName, propertyPath]) => ({
        propertyName,
        propertyPath,
        databaseName: propertyPath.replace('.', '_'),
        isSelect: !(hidePrivateNote && propertyPath === 'profile.privateNote'),
      }));
    let builder: any;
    let manager: { createQueryBuilder: jest.Mock; save: jest.Mock };
    let repo: any;
    const make = (hidePrivateNote = false): TypeOrmCrudService<TestEntity> => {
      builder = {
        ...(mockQueryBuilder as any),
        cache: jest.fn().mockReturnThis(),
        getMany: jest.fn().mockResolvedValue([]),
        getManyAndCount: jest.fn().mockResolvedValue([[], 0]),
        getOne: jest.fn().mockResolvedValue({ id: 5 }),
      };
      manager = { createQueryBuilder: jest.fn(() => builder), save: jest.fn(async (_t: unknown, e: unknown) => e) };
      repo = {
        ...mockRepository,
        createQueryBuilder: jest.fn(() => builder),
        create: jest.fn((e: unknown) => e),
        save: jest.fn(async (e: unknown) => e),
        manager: { transaction: (work: (m: unknown) => Promise<unknown>) => work(manager) },
        metadata: {
          name: 'Post',
          columns: embeddedColumns(hidePrivateNote),
          primaryColumns: [{ propertyName: 'id', isGenerated: true }],
          relations: [],
          findColumnWithPropertyName: () => undefined,
        },
      };
      return new TypeOrmCrudService(repo as Repository<TestEntity>, {});
    };
    const req = (parsed: Partial<ParsedRequest['parsed']> = {}, options: ParsedRequest['options'] = {}): ParsedRequest => ({
      query: {},
      options,
      parsed: {
        fields: [],
        paramsFilter: [],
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
    const route = (values: Record<string, unknown>, options: ParsedRequest['options'] = {}) =>
      req({ paramsFilter: Object.entries(values).map(([field, value]) => ({ field, operator: '$eq' as const, value })) }, options);
    const savedByUpdate = () => manager.save.mock.calls[manager.save.mock.calls.length - 1][1];
    const savedByRepo = () => repo.save.mock.calls[repo.save.mock.calls.length - 1][0];

    it('[120.1] selects a persisted embedded column path', async () => {
      const svc = make();
      await svc.getMany(req({ fields: ['name'] }, { query: { persist: ['profile.displayName'] } }));
      expect(builder.select).toHaveBeenCalledWith(['entity.id', 'entity.profile.displayName', 'entity.name']);
    });

    it('[120.2] drops a persisted dotted path that names no column', async () => {
      const svc = make();
      await expect(svc.getMany(req({ fields: ['name'] }, { query: { persist: ['profile.unknown'] } }))).resolves.toEqual([]);
      expect(builder.select).toHaveBeenCalledWith(['entity.id', 'entity.name']);
    });

    it('[120.3] keeps a hidden embedded column hidden when persist names it', async () => {
      const svc = make(true);
      await svc.getMany(req({ fields: ['name'] }, { query: { persist: ['profile.privateNote'] } }));
      expect(builder.select).toHaveBeenCalledWith(['entity.id', 'entity.name']);
    });

    it('[120.4] pins an embedded route column on update over the body value', async () => {
      const svc = make();
      builder.getOne.mockResolvedValue({ id: 5, name: 'Old', profile: { ownerId: 1, displayName: 'Old' } });
      const body: any = { profile: { ownerId: 2, displayName: 'x' } };
      await svc.updateOne(route({ 'profile.ownerId': 1, id: 5 }), body);
      const saved = savedByUpdate();
      expect(saved.profile).toEqual({ ownerId: 1, displayName: 'x' });
      expect(Object.prototype.hasOwnProperty.call(saved, 'profile.ownerId')).toBe(false);
      expect(body.profile).toEqual({ ownerId: 2, displayName: 'x' });
    });

    it('[120.5] fills an embedded route column on create when the body has no embedded object', async () => {
      const svc = make();
      await svc.createOne(route({ 'profile.ownerId': 1 }), { name: 'P' } as any);
      const saved = savedByRepo();
      expect(saved.profile).toEqual({ ownerId: 1 });
      expect(Object.prototype.hasOwnProperty.call(saved, 'profile.ownerId')).toBe(false);
      // createMany pins each row the same way.
      await svc.createMany(route({ 'profile.ownerId': 1 }), { bulk: [{ name: 'A' }, { name: 'B', 'profile.ownerId': 2 }] } as any);
      expect(savedByRepo()).toEqual([{ name: 'A', profile: { ownerId: 1 } }, { name: 'B', profile: { ownerId: 1 } }]);
    });

    it('[120.6] fills only a missing embedded route column on replace with allowParamsOverride', async () => {
      const svc = make();
      const options = { routes: { replaceOneBase: { allowParamsOverride: true } } } as any;
      builder.getOne.mockResolvedValue({ id: 5, name: 'Old', profile: { ownerId: 1 } });
      await svc.replaceOne(route({ 'profile.ownerId': 1, id: 5 }, options), { profile: { displayName: 'x' } } as any);
      expect(savedByRepo().profile).toEqual({ ownerId: 1, displayName: 'x' });
      await svc.replaceOne(route({ 'profile.ownerId': 1, id: 5 }, options), { profile: { ownerId: 0 } } as any);
      expect(savedByRepo().profile).toEqual({ ownerId: 0 });
      await svc.replaceOne(route({ 'profile.ownerId': 1, id: 5 }, options), { profile: { ownerId: null } } as any);
      expect(savedByRepo().profile).toEqual({ ownerId: null });
    });

    it('[120.7] keeps a null embedded object in a mutation response when its columns are selected', async () => {
      const svc = make();
      builder.getOne.mockResolvedValue({ id: 5, name: 'C', profile: null });
      const options = { routes: { updateOneBase: { returnShallow: false } } } as any;
      expect(await svc.updateOne(route({ id: 5 }, options), { name: 'C' } as any)).toEqual({ id: 5, name: 'C', profile: null });
    });

    it('[120.8] removes a null embedded object from a mutation response when no column of it is selected', async () => {
      const svc = make();
      builder.getOne.mockResolvedValue({ id: 5, name: 'C', profile: null });
      const options = {
        routes: { updateOneBase: { returnShallow: false } },
        query: { exclude: ['profile.ownerId', 'profile.teamId', 'profile.displayName', 'profile.privateNote'] },
      } as any;
      const response: any = await svc.updateOne(route({ id: 5 }, options), { name: 'C' } as any);
      expect(response).toEqual({ id: 5, name: 'C' });
      expect(Object.prototype.hasOwnProperty.call(response, 'profile')).toBe(false);
    });

    it('[120.9] keeps stored embedded values on update when the body has no embedded object', async () => {
      const svc = make();
      const stored = { id: 5, name: 'Old', profile: { ownerId: 1, displayName: 'Alice' } };
      builder.getOne.mockResolvedValue(stored);
      await svc.updateOne(route({ 'profile.ownerId': 1, id: 5 }), { name: 'New' } as any);
      expect(savedByUpdate()).toEqual({ id: 5, name: 'New', profile: { ownerId: 1, displayName: 'Alice' } });
      // The stored entity's embedded object is copied, not changed in place.
      expect(stored.profile).toEqual({ ownerId: 1, displayName: 'Alice' });
    });

    it('[120.10] pins two route columns of one embedded object', async () => {
      const svc = make();
      await svc.createOne(route({ 'profile.teamId': 3, 'profile.ownerId': 1 }), { profile: { displayName: 'x' } } as any);
      expect(savedByRepo().profile).toEqual({ teamId: 3, ownerId: 1, displayName: 'x' });
    });

    it('[120.11] ignores a flat dotted key or a non-object embedded value in the body', async () => {
      const svc = make();
      await svc.createOne(route({ 'profile.ownerId': 1 }), { 'profile.ownerId': 2, profile: null } as any);
      const saved = savedByRepo();
      expect(saved.profile).toEqual({ ownerId: 1 });
      expect(Object.prototype.hasOwnProperty.call(saved, 'profile.ownerId')).toBe(false);
      for (const profile of ['text', 7, ['a'], new Date(0)]) {
        await svc.createOne(route({ 'profile.ownerId': 1 }), { profile } as any);
        expect(savedByRepo().profile).toEqual({ ownerId: 1 });
      }
    });

    it('[120.11] refuses a route path segment that could reach an object prototype', () => {
      const svc: any = make();
      for (const path of ['__proto__.ownerId', 'profile.constructor', 'prototype.x', 'profile..ownerId']) {
        expect(() => svc.setPath({}, path, 1)).toThrow();
      }
      expect(({} as any).ownerId).toBeUndefined();
      // A path of any depth is written on copies of each object on the path.
      const body = { a: { b: { keep: true } } };
      expect(svc.setPath(body, 'a.b.c', 1)).toEqual({ a: { b: { keep: true, c: 1 } } });
      expect(body).toEqual({ a: { b: { keep: true } } });
    });
  });

  describe('PostgREST projection defense-in-depth (#178)', () => {
    class MockAuthor {
      id!: number;
      name!: string;
      internalNote = 'note';
      profile?: { bio: string };
      get label() {
        return `${this.name}!`;
      }
    }

    class MockPost {
      id!: number;
      title!: string;
      body!: string;
      secret = 'init';
      profile?: { displayName?: string; privateNote?: string } | null;
      author?: MockAuthor;
      comments?: { id: number; text: string }[];
      get upperTitle() {
        return this.title.toUpperCase();
      }
    }

    const authorMetadata = {
      name: 'MockAuthor',
      columns: [
        { propertyName: 'id', propertyPath: 'id', databaseName: 'id', isSelect: true },
        { propertyName: 'name', propertyPath: 'name', databaseName: 'name', isSelect: true },
        { propertyName: 'internalNote', propertyPath: 'internalNote', databaseName: 'internalNote', isSelect: false },
      ],
      primaryColumns: [{ propertyName: 'id', isGenerated: true }],
      relations: [{ propertyName: 'profile', inverseEntityMetadata: { name: 'Profile', columns: [], primaryColumns: [], relations: [] } }],
    };

    const makeService = (queryOptions: Record<string, any> = {}) => {
      const builder: any = {
        select: jest.fn().mockReturnThis(),
        addSelect: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        orWhere: jest.fn().mockReturnThis(),
        leftJoin: jest.fn().mockReturnThis(),
        leftJoinAndSelect: jest.fn().mockReturnThis(),
        innerJoin: jest.fn().mockReturnThis(),
        innerJoinAndSelect: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        addOrderBy: jest.fn().mockReturnThis(),
        limit: jest.fn().mockReturnThis(),
        offset: jest.fn().mockReturnThis(),
        take: jest.fn().mockReturnThis(),
        skip: jest.fn().mockReturnThis(),
        escape: (value: string) => `"${value}"`,
        getOne: jest.fn(),
        getMany: jest.fn(),
        getCount: jest.fn().mockResolvedValue(1),
      };
      const repo: any = {
        target: MockPost,
        createQueryBuilder: jest.fn().mockReturnValue(builder),
        metadata: {
          name: 'MockPost',
          columns: [
            { propertyName: 'id', propertyPath: 'id', databaseName: 'id', isSelect: true },
            { propertyName: 'title', propertyPath: 'title', databaseName: 'title', isSelect: true },
            { propertyName: 'body', propertyPath: 'body', databaseName: 'body', isSelect: true },
            { propertyName: 'secret', propertyPath: 'secret', databaseName: 'secret', isSelect: false },
            { propertyName: 'displayName', propertyPath: 'profile.displayName', databaseName: 'profileDisplayName', isSelect: true },
            { propertyName: 'privateNote', propertyPath: 'profile.privateNote', databaseName: 'profilePrivateNote', isSelect: true },
          ],
          primaryColumns: [{ propertyName: 'id', isGenerated: true }],
          relations: [
            { propertyName: 'author', isManyToOne: true, isOneToOne: false, inverseEntityMetadata: authorMetadata },
            { propertyName: 'comments', isManyToOne: false, isOneToOne: false, inverseEntityMetadata: { name: 'Comment', columns: [], primaryColumns: [], relations: [] } },
          ],
          findRelationWithPropertyPath: (name: string) =>
            name === 'author' ? { propertyName: 'author', isManyToOne: true, isOneToOne: false, inverseEntityMetadata: authorMetadata } : undefined,
        },
      };
      const svc = new TypeOrmCrudService<MockPost>(repo as Repository<MockPost>, { query: queryOptions });
      return { svc, builder };
    };

    const req = (parsed: Partial<ParsedRequest['parsed']> = {}, query?: ParsedRequest['query']): ParsedRequest => ({
      ...(query !== undefined ? { query } : {}),
      options: {},
      parsed: {
        dialect: 'postgrest',
        fields: [],
        paramsFilter: [],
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

    it('strips excluded columns that remain on a hydrated row while preserving the entity prototype', async () => {
      const { svc, builder } = makeService({ exclude: ['body'] });
      const row = Object.assign(new MockPost(), { id: 10, title: 'First', body: 'leaked' });
      builder.getOne.mockResolvedValue(row);

      const result: any = await svc.getOne(req({ fields: [], join: [] }));
      expect(result).toBeInstanceOf(MockPost);
      expect(result.upperTitle).toBe('FIRST');
      expect(result).not.toHaveProperty('body');
    });

    it('strips select:false class or hook values on root and non-restricted child entities', async () => {
      const { svc, builder } = makeService({ join: { author: { eager: false } } });
      const author = Object.assign(new MockAuthor(), { id: 1, name: 'Ada', internalNote: 'from-hook' });
      const row = Object.assign(new MockPost(), { id: 10, title: 'First', body: 'ok', secret: 'from-class', author });
      builder.getOne.mockResolvedValue(row);

      const result: any = await svc.getOne(req({ fields: [], rootSelect: 'wildcard', join: [{ field: 'author' }] }));
      expect(result).toBeInstanceOf(MockPost);
      expect(result).not.toHaveProperty('secret');
      expect(result.author).toBeInstanceOf(MockAuthor);
      expect(result.author.label).toBe('Ada!');
      expect(result.author).not.toHaveProperty('internalNote');
    });

    it('strips unrequested relations including sortOnly relations left on hydrated rows', async () => {
      const { svc, builder } = makeService({ join: { author: { eager: false } } });
      const author = Object.assign(new MockAuthor(), { id: 1, name: 'Ada', profile: { bio: 'Bio' } });
      const row = Object.assign(new MockPost(), {
        id: 10,
        title: 'First',
        body: 'ok',
        author,
        comments: [{ id: 1, text: 'hi' }],
      });
      builder.getOne.mockResolvedValue(row);

      const result: any = await svc.getOne(req({ fields: [], join: [{ field: 'author', sortOnly: true }] }));
      expect(result).toBeInstanceOf(MockPost);
      expect(result).not.toHaveProperty('author');
      expect(result).not.toHaveProperty('comments');
    });

    it('deletes a nested embedded object only when excluding its leaf leaves it empty', async () => {
      const { svc, builder } = makeService({ exclude: ['profile.privateNote'] });
      const rowEmpty = Object.assign(new MockPost(), { id: 10, title: 'First', body: 'ok', profile: { privateNote: 'only' } });
      const rowPartial = Object.assign(new MockPost(), { id: 11, title: 'Second', body: 'ok', profile: { displayName: 'Ada', privateNote: 'hidden' } });
      const rowNull = Object.assign(new MockPost(), { id: 12, title: 'Third', body: 'ok', profile: null });
      const rowAlreadyEmpty = Object.assign(new MockPost(), { id: 13, title: 'Fourth', body: 'ok', profile: {} });
      builder.getMany.mockResolvedValue([rowEmpty, rowPartial, rowNull, rowAlreadyEmpty]);

      const rows: any = await svc.getMany(req({ fields: [], rootSelect: 'wildcard', join: [] }));
      expect(rows[0]).not.toHaveProperty('profile');
      expect(rows[1].profile).toEqual({ displayName: 'Ada' });
      expect(rows[2].profile).toBeNull();
      expect(rows[3].profile).toEqual({});
    });

    it('handles null, undefined, primitives, and prototype-safe paths in projectPostgrest', () => {
      const { svc } = makeService({ exclude: ['__proto__.polluted', 'profile.constructor', 'body'] });
      const projected = (svc as any).projectPostgrest([null, undefined, 'x', 42, { id: 1, body: 'drop' }], req());
      expect(projected).toEqual([null, undefined, 'x', 42, { id: 1 }]);
      expect(({} as any).polluted).toBeUndefined();
    });

    it('excludes select:false columns from join allow when no relation columns are requested', async () => {
      const { svc, builder } = makeService({ join: { author: { allow: ['name', 'internalNote'], eager: true } } });
      const author = Object.assign(new MockAuthor(), { id: 1, name: 'Ada', internalNote: 'leaked-by-addSelect' });
      const row = Object.assign(new MockPost(), { id: 10, title: 'First', body: 'ok', author });
      builder.getMany.mockResolvedValue([row]);

      const eagerRows: any = await svc.getMany(req({ fields: [], join: [] }));
      expect(eagerRows[0].author).toEqual({ name: 'Ada' });
      expect(eagerRows[0].author).not.toHaveProperty('internalNote');

      const author2 = Object.assign(new MockAuthor(), { id: 1, name: 'Ada', internalNote: 'leaked-by-addSelect' });
      const row2 = Object.assign(new MockPost(), { id: 10, title: 'First', body: 'ok', author: author2 });
      builder.getOne.mockResolvedValue(row2);

      const wildcardRow: any = await svc.getOne(req({ fields: [], rootSelect: 'wildcard', join: [{ field: 'author' }] }));
      expect(wildcardRow.author).toEqual({ name: 'Ada' });
      expect(wildcardRow.author).not.toHaveProperty('internalNote');
    });
  });
});
