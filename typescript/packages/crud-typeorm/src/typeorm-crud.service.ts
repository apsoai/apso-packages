/**
 * TypeORM CRUD Service Implementation
 *
 * This service provides a drop-in replacement for TypeOrmCrudService from nestjsx/crud
 * with enhanced features and bug fixes (including the duplicate field selection issue).
 */

import { BadRequestException, ConflictException, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { Brackets, EntityManager, IsNull, Not, Repository, SelectQueryBuilder, EntityTarget, ObjectLiteral, WhereExpressionBuilder } from 'typeorm';
import {
  CrudService,
  ParsedRequest,
  GetManyResponse,
  GetOneResponse,
  CreateOneResponse,
  CreateManyResponse,
  UpdateOneResponse,
  ReplaceOneResponse,
  DeleteOneResponse,
  RecoverOneResponse,
  DeepPartial,
  CreateManyDto,
  CrudServiceOptions,
  FilterCondition,
  SortCondition,
  JoinCondition,
  ParsedRequestParams,
  QueryOptions
} from '@apso/crud-core';

/** A name the request may put into SQL text: a plain identifier. */
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Path segments setPath() never writes: they reach an object prototype, or name no key. */
const UNSAFE_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype', '']);

/** A value a dotted path can step into: a plain object, not null, an array or a Date. */
const isRecord = (value: unknown): value is Record<string, any> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date);

/** The own property `key` of `value`, or undefined. */
const ownValue = (value: unknown, key: string): any =>
  isRecord(value) && Object.prototype.hasOwnProperty.call(value, key) ? value[key] : undefined;

@Injectable()
export class TypeOrmCrudService<T extends ObjectLiteral> implements CrudService<T> {
  protected repository: Repository<T>;
  protected entity: EntityTarget<T>;
  protected options: CrudServiceOptions;

  /**
   * nestjsx/crud exposes the underlying repository as `repo`; autogen
   * service overrides (updateOne/replaceOne) use it directly.
   */
  protected get repo(): Repository<T> {
    return this.repository;
  }

  /**
   * Repository passthroughs nestjsx/crud's TypeOrmCrudService exposes;
   * hand-written services call these directly.
   */
  public findOne(options?: any): Promise<T | null> {
    return this.repository.findOne(options);
  }

  public find(options?: any): Promise<T[]> {
    return this.repository.find(options);
  }

  constructor(repository: Repository<T>, options?: Partial<CrudServiceOptions>) {
    this.repository = repository;
    this.entity = repository.target as EntityTarget<T>;
    this.options = {
      entity: this.entity as any,
      query: {
        alwaysPaginate: false,
        limit: 20,
        maxLimit: 100,
        cache: 0,
      },
      validation: {
        transform: true,
        whitelist: true,
        forbidNonWhitelisted: true,
      },
      ...options,
    };
  }

  async getMany(req: ParsedRequest): Promise<GetManyResponse<T>> {
    const queryBuilder = this.repository.createQueryBuilder('entity');

    // Root selection FIRST: .select() replaces the column list, so it must
    // run before applyJoins' leftJoinAndSelect appends the relation columns,
    // otherwise `fields=` would wipe the joined data (#40). WHERE and ORDER
    // BY still need the aliases applyJoins registers.
    this.applySelect(queryBuilder, req);
    const aliases = this.applyJoins(queryBuilder, req);
    this.applyWhere(queryBuilder, req, aliases);
    this.applySort(queryBuilder, req, aliases);
    this.applyCache(queryBuilder, req);

    const isPostgrest = req.parsed.dialect === 'postgrest';
    const paginated = this.decidePagination(req);

    // PostgREST always returns a bare JSON array (200), regardless of
    // limit/offset — it never wraps rows in the nestjsx {data,count,...}
    // envelope. So the postgrest path takes the bare-array branch even when
    // offset is present; limit/offset just window the array. This is gated on
    // the dialect, so nestjsx pagination is untouched (#58).
    if (!paginated || isPostgrest) {
      // Not paginated: bare array, no COUNT round-trip (nestjsx behavior).
      // A requested limit still applies to the bare array.
      if (isPostgrest) {
        this.applyPagination(queryBuilder, req, aliases.size > 0);
        const { limit, offset } = this.window(req);
        // limit=0 asks for no rows (a count-only request). TypeORM reads
        // LIMIT 0 as "no limit", so the row query is skipped instead.
        const rows = limit === 0 ? [] : await this.execute(queryBuilder, true);
        // The total comes from the SAME query builder, so it is counted under
        // the same WHERE as the rows: auth filter, controller filter, caller
        // filters, inner embeds. It can never include a row the caller cannot
        // read. Counted when asked for (Prefer: count=...), and also when the
        // caller sent no limit and the default page came back full, so a
        // default page size never hides that there are more rows.
        const defaultedAndFull = req.query?.limit === undefined && rows.length >= limit;
        const total =
          req.parsed.count || defaultedAndFull
            ? await this.run(() => queryBuilder.getCount(), true)
            : undefined;
        req.range = { offset, rows: rows.length, total };
        return this.applyFieldAliases(this.projectPostgrest(rows, req), req);
      } else if (req.query?.limit !== undefined || this.options.query?.limit) {
        const maxLimit = this.options.query?.maxLimit || 100;
        const actualLimit = Math.min(
          req.parsed.limit || this.options.query?.limit || 20,
          maxLimit
        );
        if (aliases.size > 0) queryBuilder.take(actualLimit);
        else queryBuilder.limit(actualLimit);
      }
      return this.execute(queryBuilder, false);
    }

    this.applyPagination(queryBuilder, req, aliases.size > 0);
    const [data, total] = await queryBuilder.getManyAndCount();

    const limit = req.parsed.limit || this.options.query?.limit || 20;
    // nestjsx derives the page number from offset when page isn't explicitly
    // in the query (?offset=2&limit=2 reports page=2). parsed.page defaults
    // to 1, so key off the raw query to know if page was actually sent — #32.
    const offset = req.parsed.offset || 0;
    const pageExplicit = req.query?.page !== undefined && req.query?.page !== null;
    const page = pageExplicit
      ? (req.parsed.page || 1)
      : (limit > 0 ? Math.floor(offset / limit) + 1 : 1);
    const pageCount = Math.ceil(total / limit);

    return {
      data,
      count: data.length,
      total,
      page,
      pageCount,
    };
  }

  /**
   * nestjsx pagination decision: envelope + LIMIT only when the request
   * asked for a page/offset/limit or the service forces pagination.
   */
  protected decidePagination(req: ParsedRequest): boolean {
    const optQuery: any = req.options?.query ?? this.options.query;
    if (optQuery?.alwaysPaginate) return true;
    // nestjsx: only page/offset trigger the envelope; a bare ?limit= does
    // not (it just caps the bare array).
    const q = req.query || {};
    return q.page !== undefined || q.offset !== undefined;
  }

  /**
   * Run getMany's query. In the PostgREST path an unknown filter/select column
   * surfaces as Postgres error 42703 (undefined_column); PostgREST answers that
   * with a 400, not a 500. Catch it here and rethrow as a BadRequestException.
   * The nestjsx path never reaches unknown columns (it silently drops them,
   * #42), so this is dialect-scoped and does not change nestjsx behavior (#60).
   */
  protected async execute(
    queryBuilder: SelectQueryBuilder<T>,
    isPostgrest: boolean,
  ): Promise<T[]> {
    return this.run(() => queryBuilder.getMany(), isPostgrest);
  }

  /**
   * Run one query. In the PostgREST path a caller mistake that only Postgres
   * can see is a 400, not a 500: an unknown column (42703), an operator the
   * column type does not have (42883, `active=like.x` on a boolean), or a
   * value that does not parse as the column type (class 22, `age=eq.abc`).
   */
  protected async run<R>(query: () => Promise<R>, isPostgrest: boolean): Promise<R> {
    if (!isPostgrest) return query();
    try {
      return await query();
    } catch (e: any) {
      // TypeORM wraps the driver error; the pg code lives on the error or its
      // .driverError.
      const code = String(e?.code ?? e?.driverError?.code ?? '');
      if (code === '42703') {
        throw new BadRequestException(
          this.undefinedColumnMessage(e) ?? 'Unknown column in query',
        );
      }
      if (code === '42883' || code.startsWith('22')) {
        throw new BadRequestException(
          `Invalid filter value or operator for the column type: ${e?.driverError?.message ?? e?.message}`,
        );
      }
      throw e;
    }
  }

  /** The LIMIT and OFFSET a list request resolves to. */
  protected window(req: ParsedRequest): { limit: number; offset: number } {
    const { limit, offset, page } = req.parsed;
    const maxLimit = this.options.query?.maxLimit || 100;
    const actualLimit =
      limit === 0 && req.parsed.dialect === 'postgrest'
        ? 0
        : Math.min(limit || this.options.query?.limit || 20, maxLimit);
    return { limit: actualLimit, offset: offset || ((page || 1) - 1) * actualLimit };
  }

  /** Extract the offending column from a 42703 error for a helpful 400 body. */
  protected undefinedColumnMessage(e: any): string | undefined {
    const raw: string | undefined = e?.driverError?.message ?? e?.message;
    if (!raw) return undefined;
    // Postgres: `column "foo" does not exist`
    const m = /column "?([\w.]+)"? does not exist/i.exec(raw);
    return m ? `Unknown column '${m[1]}' in query` : raw;
  }

  /**
   * PostgREST `select=alias:column` renames the OUTPUT key. The parser records
   * {column: alias} in parsed.fieldAliases; rename each root row's key from
   * `column` to `alias`, preserving key order. Root-level only (matching
   * PostgREST, which renames the projected column) — #57.
   */
  protected applyFieldAliases(rows: T[], req: ParsedRequest): T[] {
    const aliases = req.parsed.fieldAliases;
    if (!aliases || Object.keys(aliases).length === 0) return rows;
    return rows.map(row => {
      if (!row || typeof row !== 'object') return row;
      const out: Record<string, any> = {};
      for (const [key, value] of Object.entries(row as Record<string, any>)) {
        out[aliases[key] ?? key] = value;
      }
      return out as T;
    });
  }

  /** Remove columns used only for hydration after TypeORM has assembled relations. */
  protected projectPostgrest(rows: T[], req: ParsedRequest): T[] {
    if (!this.rootColumnNames()) return rows;
    const options = this.queryOptions(req);
    const fields = req.parsed.fields ?? [];
    const selectable = new Set(this.selectableColumns());
    const persist = new Set((options.persist ?? []).filter(field => selectable.has(field)));
    const allowed: Record<string, any> = options.join ?? {};
    const requestedJoins = (req.parsed.join ?? []).filter(join => !join.sortOnly);
    const joins = new Map(requestedJoins.map(join => [join.field, join]));
    for (const [path, cfg] of Object.entries(allowed)) {
      if (cfg?.eager && !joins.has(path)) joins.set(path, { field: path });
    }
    const hasExplicitEmbed = requestedJoins.length > 0;
    const embedOnly = !fields.length && (
      req.parsed.rootSelect === 'none' ||
      (req.parsed.rootSelect === undefined && hasExplicitEmbed)
    );
    const explicitRoot = embedOnly || fields.length > 0;
    const nonSelectableColumns = (meta: typeof this.repository.metadata) =>
      meta.columns.filter(column => column.isSelect === false).map(column => column.propertyPath ?? column.propertyName);
    const deletePath = (target: Record<string, any>, segments: string[]): boolean => {
      const [head, ...rest] = segments;
      if (!Object.prototype.hasOwnProperty.call(target, head)) return false;
      if (rest.length === 0) {
        delete target[head];
        return true;
      }
      const next = ownValue(target, head);
      if (!isRecord(next)) return false;
      const deleted = deletePath(next, rest);
      if (deleted && Object.keys(next).length === 0) delete target[head];
      return deleted;
    };
    const deletePaths = (row: Record<string, any>, paths: string[]): void => {
      for (const fieldPath of paths) {
        const segments = fieldPath.split('.');
        if (segments.some(segment => UNSAFE_SEGMENTS.has(segment))) continue;
        deletePath(row, segments);
      }
    };
    const keep = new Set([...this.rootPrimaryKeys(), ...persist]);
    const restrictedRoot = [...new Set([...(options.exclude ?? []), ...nonSelectableColumns(this.repository.metadata)])]
      .filter(path => !keep.has(path));
    const rootKeys = explicitRoot
      ? this.getSelect(req.parsed, options)
        .map(field => field.replace(/^entity\./, ''))
        .filter(field => (!embedOnly || persist.has(field)) && (!fields.length || !this.rootPrimaryKeys().includes(field) || fields.includes(field) || persist.has(field)))
      : restrictedRoot;
    const project = (
      row: any,
      path: string,
      keys: string[],
      explicit: boolean,
      meta: typeof this.repository.metadata,
    ): any => {
      if (Array.isArray(row)) return row.map(value => project(value, path, keys, explicit, meta));
      if (!isRecord(row)) return row;
      const children = [...joins.keys()].filter(child =>
        (path ? child.startsWith(`${path}.`) : true) && child.split('.').length === (path ? path.split('.').length + 1 : 1));
      const allowedChildNames = children
        .filter(child => Boolean(allowed[child]))
        .map(child => child.split('.').pop()!);
      const out = explicit ? { ...row } : row;
      if (explicit) {
        this.keepPaths(out, keys, allowedChildNames);
      } else {
        deletePaths(out, keys);
        const keptChildren = new Set(allowedChildNames);
        for (const relation of meta.relations ?? []) {
          if (!keptChildren.has(relation.propertyName) && Object.prototype.hasOwnProperty.call(out, relation.propertyName)) {
            delete out[relation.propertyName];
          }
        }
      }
      for (const child of children) {
        const name = child.split('.').pop()!;
        if (!Object.prototype.hasOwnProperty.call(out, name)) continue;
        const cfg = allowed[child];
        if (!cfg) { delete out[name]; continue; }
        let childMeta = this.repository.metadata;
        let resolved = true;
        for (const segment of child.split('.')) {
          const relation = childMeta.relations.find(value => value.propertyName === segment);
          if (!relation) { resolved = false; break; }
          childMeta = relation.inverseEntityMetadata;
        }
        if (!resolved) { delete out[name]; continue; }
        const requested = joins.get(child)?.select;
        const childExplicit = requested !== undefined || Boolean(cfg.allow?.length);
        const childKeys = requested !== undefined
          ? (cfg.allow?.length ? requested.filter((column: string) => cfg.allow!.includes(column)) : requested)
          : cfg.allow?.length
            ? childMeta.columns
              .filter(column => column.isSelect !== false)
              .map(column => column.propertyPath ?? column.propertyName)
              .filter(column => cfg.allow!.includes(column))
            : nonSelectableColumns(childMeta);
        out[name] = project(out[name], child, childKeys, childExplicit, childMeta);
      }
      return out;
    };
    return rows.map(row => project(row, '', rootKeys, explicitRoot, this.repository.metadata));
  }

  async getOne(req: ParsedRequest): Promise<GetOneResponse<T>> {
    const queryBuilder = this.repository.createQueryBuilder('entity');

    // Root selection before joins (see getMany / #40).
    this.applySelect(queryBuilder, req);
    const aliases = this.applyJoins(queryBuilder, req);
    this.applyWhere(queryBuilder, req, aliases);
    this.applyCache(queryBuilder, req);

    const isPostgrest = req.parsed.dialect === 'postgrest';
    const entity = await this.run(() => queryBuilder.getOne(), isPostgrest);

    if (!entity) {
      throw new NotFoundException(`${this.entityName()} not found`);
    }

    return isPostgrest ? this.applyFieldAliases(this.projectPostgrest([entity], req), req)[0] : entity;
  }

  async createOne(req: ParsedRequest, dto: DeepPartial<T>): Promise<CreateOneResponse<T>> {
    const body = this.forCreate(req, dto);
    const entity = this.repository.create(body as any);
    // Echo the saved entity as-is. This is an INTENDED divergence from
    // @nestjsx/crud (#44): on a timestamp column, nestjsx re-hydrates the
    // echoed value through the server's local timezone, so a posted UTC
    // instant comes back shifted; @apso/crud echoes the correct UTC instant.
    // We do NOT replicate that timezone bug (Matt's decision, 2026-07-29) —
    // the parity corpus marks #44 as an accepted divergence, not a mismatch.
    const saved = await this.withParents(this.saveNew(req, [body], entity));
    return this.routeOptions(req, 'createOneBase').returnShallow ? saved : this.shapeResponse(req, saved);
  }

  async createMany(req: ParsedRequest, dto: CreateManyDto<T>): Promise<CreateManyResponse<T>> {
    // nestjsx validates bulk as a non-empty array (class-validator
    // @ArrayNotEmpty) and 400s an empty payload (#45).
    if (!dto || !Array.isArray(dto.bulk) || dto.bulk.length === 0) {
      throw new BadRequestException(['bulk should not be empty']);
    }
    const bulk = (dto.bulk as any[]).map(item => this.forCreate(req, item));
    const entities = this.repository.create(bulk);
    // Echo the saved entities as-given (same as createOne — #44 timestamp
    // divergence from nestjsx is intended, not replicated).
    return await this.withParents(this.saveNew(req, bulk, entities)) as T[];
  }

  /**
   * Save the rows of a create, which may only add rows, for every caller.
   * save() updates the row a whole primary key names, so a key in the body is
   * looked up first and an existing one answers 409 (apsoai/cli#417). On Postgres the lookup and the save
   * share one snapshot (REPEATABLE READ): a row another request commits in
   * between is not seen by save(), so its INSERT fails on the primary key
   * like any other duplicate.
   * ponytail: on another database the two run in a plain transaction, where
   * a create of the same key that commits in between is still written over.
   */
  // ponytail: only the row itself; a nested row with a key is still updated on a cascade relation.
  protected async saveNew(_req: ParsedRequest, bodies: any[], entities: any): Promise<any> {
    const keys = bodies.map(body => this.chosenKey(body)).filter(Boolean);
    if (keys.length === 0) return this.repository.save(entities);

    const taken = () => new ConflictException(`A ${this.entityName()} with this key already exists`);
    if (new Set(keys.map(key => JSON.stringify(key))).size < keys.length) throw taken();

    const work = async (manager: EntityManager) => {
      for (const key of keys) {
        // save() also matches a soft-deleted row, so the lookup must see it.
        if (await manager.findOne(this.repository.target, { where: key as any, withDeleted: true })) throw taken();
      }
      return manager.save(this.repository.target, entities);
    };
    const manager = this.repository.manager;
    try {
      return await (/postgres/.test(String(manager.connection.options.type))
        ? manager.transaction('REPEATABLE READ', work)
        : manager.transaction(work));
    } catch (e: any) {
      // Another request created the key between the lookup and the INSERT.
      if ((e?.code ?? e?.driverError?.code) === '23505') throw taken();
      throw e;
    }
  }

  /**
   * The result of a write. A link to a row that does not exist (SQLSTATE
   * 23503) answers 422 with its own code and the entity's name, in place of
   * the database's text.
   */
  protected async withParents<R>(write: Promise<R>): Promise<R> {
    try {
      return await write;
    } catch (e: any) {
      const cause = e?.driverError ?? e;
      // The same SQLSTATE says that a row a save removes is still in use.
      if (cause?.code !== '23503' || /still referenced/.test(cause.detail ?? '')) throw e;
      const parent = this.repository.manager.connection.entityMetadatas
        .flatMap(entity => entity.foreignKeys)
        .find(key => key.name === cause.constraint)?.referencedEntityMetadata.name;
      const row = parent ? `The ${parent} of this row` : 'A row that this row links to';
      throw new UnprocessableEntityException({
        statusCode: 422,
        message: `${row} does not exist. Create it first.`,
        error: 'Unprocessable Entity',
        code: 'PARENT_NOT_FOUND',
      });
    }
  }

  /**
   * True when the caller of this create is limited: auth.persist pins at least
   * one field, or CrudAuth insertOnly said so. Its body cannot set a key the
   * database generates.
   */
  protected pins(req: ParsedRequest): boolean {
    if (req.parsed.authInsertOnly) return true;
    const persist = req.parsed.authPersist;
    return Boolean(persist) && typeof persist === 'object' && Object.keys(persist).length > 0;
  }

  /**
   * The primary key a create body names, when it names every key column.
   * With a column missing, save() cannot match an existing row and inserts.
   */
  protected chosenKey(body: any): Record<string, unknown> | undefined {
    if (!body || typeof body !== 'object') return undefined;
    const key: Record<string, unknown> = {};
    for (const pk of this.rootPrimaryKeys()) {
      // save() reads a relation object before the key column it fills.
      const via = this.keyRelations().find(k => k.column === pk && body[k.relation] !== null && typeof body[k.relation] === 'object');
      const value = (via && body[via.relation][via.referenced]) ?? body[pk];
      if (value === undefined || value === null) return undefined;
      if (typeof value === 'object' && !(value instanceof Date)) {
        throw new BadRequestException(`'${pk}' must be a single value`);
      }
      key[pk] = this.asColumnValue(pk, value);
    }
    return key;
  }

  async updateOne(req: ParsedRequest, dto: DeepPartial<T>): Promise<UpdateOneResponse<T>> {
    // A PATCH can carry a condition next to the id (PATCH /tokens/7 with
    // revoked=is.null): it answers 404 when the row does not meet it. The
    // read locks the row and shares a transaction with the save, so of two
    // requests whose update ends the condition, the second waits for the
    // first, reads the row it wrote, and answers 404. Without the lock both
    // read the row before either saved, and both answered 200.
    // ponytail: the lock needs a database session per request. On pglite
    // every request shares one session, so two overlapping requests can
    // still both pass there.
    return this.withParents(this.repository.manager.transaction(async manager => {
      const queryBuilder = manager
        .createQueryBuilder<T>(this.repository.target, 'entity')
        .setLock('pessimistic_write');
      this.applyWhere(queryBuilder, req);

      const entity = await queryBuilder.getOne();
      if (!entity) {
        throw new NotFoundException(`${this.entityName()} not found`);
      }

      // nestjsx strips primary keys from the update body: a client echoing a
      // fetched entity back through PATCH (or sending {id: 999}) must never
      // rewrite the row's identity. The target row is always the fetched one.
      // Route values win over the body unless allowParamsOverride is on;
      // auth.persist wins over both (#106).
      const { allowParamsOverride, returnShallow } = this.routeOptions(req, 'updateOneBase');
      // An embedded object that pinning creates starts from the stored one,
      // so a PATCH without it keeps the stored sibling columns (#120).
      const merged = allowParamsOverride ? dto : this.pinRouteValues(req, dto, entity);
      const body = this.stripPrimaryKeys(this.withAuthPersist(req, merged));
      const saved = await manager.save(this.repository.target, { ...entity, ...body } as any);
      return returnShallow ? saved : this.shapeResponse(req, saved);
    }));
  }

  async replaceOne(req: ParsedRequest, dto: T): Promise<ReplaceOneResponse<T>> {
    const queryBuilder = this.repository.createQueryBuilder('entity');
    this.applyWhere(queryBuilder, req);

    const entity = await queryBuilder.getOne();
    if (!entity) {
      throw new NotFoundException(`${this.entityName()} not found`);
    }

    // Route values win over the body unless allowParamsOverride is on, when
    // they only fill fields the body leaves out; auth.persist wins over both
    // (#106). PUT keeps the target row's identity (from the route), never
    // the body's.
    const { allowParamsOverride, returnShallow } = this.routeOptions(req, 'replaceOneBase');
    const merged = allowParamsOverride
      ? this.fillRouteValues(req, dto)
      : this.pinRouteValues(req, dto);
    const body = this.stripPrimaryKeys(this.withAuthPersist(req, merged));
    // Echo the saved entity; the #44 timestamp divergence is intended (see
    // createOne — we keep the correct UTC instant, not nestjsx's shift).
    const saved = await this.withParents(this.repository.save(
      { ...body, ...this.primaryKeyValues(entity) } as any
    ));
    return returnShallow ? saved : this.shapeResponse(req, saved);
  }

  /** The @Crud options of one route, such as routes.updateOneBase (empty when unset). */
  protected routeOptions(
    req: ParsedRequest,
    route: 'createOneBase' | 'updateOneBase' | 'replaceOneBase',
  ): { allowParamsOverride?: boolean; returnShallow?: boolean } {
    return (req.options?.routes as any)?.[route] ?? {};
  }

  /** The route's parameters (/authors/:authorId/posts/:id) as {field: value}. */
  protected routeValues(req: ParsedRequest): Record<string, any> {
    const out: Record<string, any> = {};
    for (const condition of req.parsed.paramsFilter ?? []) {
      if (condition.operator === '$eq') out[condition.field] = condition.value;
    }
    return out;
  }

  /**
   * A mutation body with each route parameter set to the route's value, so
   * PATCH /authors/1/posts/1 with {"authorId": 2} keeps authorId 1. A relation
   * object that fills one of those columns ({"author": {"id": 2}}) is dropped
   * for the same reason.
   */
  protected pinRouteValues<D>(req: ParsedRequest, dto: D, stored?: unknown): D {
    const route = this.routeValues(req);
    const fields = Object.keys(route);
    if (fields.length === 0 || !dto || typeof dto !== 'object') return dto;
    // A dotted field (profile.ownerId) is an embedded column: it is written
    // into the embedded object, because TypeORM ignores a flat dotted key.
    // A flat dotted key in the body is removed for the same reason (#120).
    let out: any = { ...dto };
    for (const field of fields) {
      if (field.includes('.')) {
        delete out[field];
        out = this.setPath(out, field, route[field], stored);
      } else {
        out[field] = route[field];
      }
    }
    this.dropRelationsFor(out, fields);
    return out;
  }

  /**
   * A replace body under allowParamsOverride: each route value fills its
   * field only where the body leaves it undefined. A body value of 0, false,
   * "" or null stays. A dotted field is read and written inside its embedded
   * object (#120).
   */
  protected fillRouteValues<D>(req: ParsedRequest, dto: D): D {
    const route = this.routeValues(req);
    const fields = Object.keys(route);
    if (fields.length === 0 || !dto || typeof dto !== 'object') return dto;
    let out: any = { ...dto };
    for (const field of fields) {
      if (!field.includes('.')) {
        if (out[field] === undefined) out[field] = route[field];
        continue;
      }
      delete out[field];
      if (this.getPath(out, field) === undefined) out = this.setPath(out, field, route[field]);
    }
    return out;
  }

  /** The value at a dotted path of own properties, or undefined when a step is missing or not an object. */
  protected getPath(target: unknown, path: string): any {
    let node: any = target;
    for (const segment of path.split('.')) {
      node = ownValue(node, segment);
      if (node === undefined) return undefined;
    }
    return node;
  }

  /**
   * A copy of `target` with `value` written at a dotted path of any depth.
   * Each object on the path is copied, so the caller's object does not
   * change. A step that is missing, null, a primitive, an array or a Date
   * becomes a new object; when `base` (the stored row) has an object at a
   * missing step, the new object starts as a copy of it. A path with a
   * segment that could reach an object prototype, or an empty segment, is
   * refused with an error.
   */
  protected setPath(target: Record<string, any>, path: string, value: unknown, base?: unknown): Record<string, any> {
    const segments = path.split('.');
    if (segments.some(segment => UNSAFE_SEGMENTS.has(segment))) {
      throw new Error(`Refusing to write the field path '${path}'`);
    }
    const root: Record<string, any> = { ...target };
    let node = root;
    let seed: unknown = base;
    for (const segment of segments.slice(0, -1)) {
      const current = ownValue(node, segment);
      const stored = ownValue(seed, segment);
      const next = isRecord(current)
        ? { ...current }
        : current === undefined && isRecord(stored)
          ? { ...stored }
          : {};
      node[segment] = next;
      node = next;
      seed = stored;
    }
    node[segments[segments.length - 1]] = value;
    return root;
  }

  /** Delete each relation whose join column is one of `fields`: TypeORM saves a relation object in place of its column. */
  protected dropRelationsFor(out: Record<string, any>, fields: string[]): void {
    for (const relation of this.repository.metadata?.relations ?? []) {
      if (relation.joinColumns.some(column => fields.includes(column.propertyName))) {
        delete out[relation.propertyName];
      }
    }
  }

  /**
   * The response of a mutation when returnShallow is off: the saved row with
   * only the keys a read of it returns. Every own key that is neither a
   * column getSelect() picks for this request (so no query.exclude column,
   * and only ?fields= when the request names them) nor a relation property
   * is removed, in place, so the entity keeps its class. nestjsx re-reads the
   * row instead; this issues no second query and keeps the #44 timestamp
   * decision. It does not load eager joins the re-read would return.
   * Without entity metadata the row is returned unchanged.
   */
  protected shapeResponse<R>(req: ParsedRequest, saved: R): R {
    if (!saved || typeof saved !== 'object' || !this.rootColumnNames()) return saved;
    const selected = this.getSelect(req.parsed, this.queryOptions(req)).map(column => column.replace(/^entity\./, ''));
    const relations = (this.repository.metadata?.relations ?? []).map(relation => relation.propertyName);
    this.keepPaths(saved as any, selected, relations);
    return saved;
  }

  /**
   * Delete, in place, every key of `row` that no path in `paths` names. A
   * path such as `profile.displayName` keeps only that key of the embedded
   * `profile` object, so an excluded sibling (`profile.privateNote`) is
   * removed, and an embedded object left with no key is removed too.
   */
  protected keepPaths(row: Record<string, any>, paths: string[], keepWhole: string[] = []): void {
    for (const key of Object.keys(row)) {
      if (keepWhole.includes(key) || paths.includes(key)) continue;
      const nested = paths.filter(path => path.startsWith(`${key}.`)).map(path => path.slice(key.length + 1));
      const value = row[key];
      // A null embedded object stays when the selection names its columns:
      // a read returns it as null too (#120).
      if (nested.length > 0 && value === null) continue;
      if (nested.length === 0 || !value || typeof value !== 'object' || value instanceof Date) {
        delete row[key];
        continue;
      }
      this.keepPaths(value, nested);
      if (Object.keys(value).length === 0) delete row[key];
    }
  }

  /**
   * Merge crud auth.persist fields into a mutation DTO. Persist wins over
   * client-supplied values (nestjsx semantics): the auth layer pins fields
   * like workspaceId regardless of what the request body claims.
   */
  protected withAuthPersist<D>(req: ParsedRequest, dto: D): D {
    const persist = req.parsed.authPersist;
    if (!persist || typeof persist !== 'object') return dto;
    const out: any = { ...dto, ...persist };
    // TypeORM saves a relation object in place of its join column. A relation
    // whose column is pinned is dropped, so the pinned value is the one saved.
    this.dropRelationsFor(out, Object.keys(persist));
    return out;
  }

  /**
   * A create body with auth.persist applied. When persist pins a field, a
   * primary key the database generates is dropped from the body: the caller
   * does not choose it. A key column the caller does supply (a slug, a uuid
   * with no default, a composite key) is kept, and saveNew() makes sure the
   * create adds a row and never writes over the one that already has the key.
   */
  protected forCreate<D>(req: ParsedRequest, dto: D): D {
    // Route values win over the body on create, as nestjsx's
    // prepareEntityBeforeSave writes them (there is no allowParamsOverride
    // for create); auth.persist wins over both.
    const body: any = this.withAuthPersist(req, this.pinRouteValues(req, dto));
    if (!this.pins(req) || !body || typeof body !== 'object') return body;
    const out = { ...body };
    // A relation object sent for a key column becomes that column: save()
    // reads the relation first, so it would otherwise name the row unseen.
    for (const { relation, column, referenced } of this.keyRelations()) {
      if (!Object.prototype.hasOwnProperty.call(out, relation)) continue;
      const value = out[relation];
      const id = value !== null && typeof value === 'object' ? value[referenced] : value;
      if (id !== undefined) out[column] = id;
    }
    for (const { relation } of this.keyRelations()) delete out[relation];
    for (const pk of this.generatedPrimaryKeys()) delete out[pk];
    return out;
  }

  /** Remove the primary key from a mutation body: its columns (nestjsx behavior) and the relations that fill them. */
  protected stripPrimaryKeys<D>(dto: D): D {
    if (!dto || typeof dto !== 'object') return dto;
    const out: any = { ...(dto as any) };
    for (const pk of this.rootPrimaryKeys()) {
      delete out[pk];
    }
    // A relation whose foreign key is a key column names the row too.
    for (const { relation } of this.keyRelations()) {
      delete out[relation];
    }
    return out;
  }

  /** The fetched entity's primary-key field/value map. */
  protected primaryKeyValues(entity: T): Record<string, any> {
    const out: Record<string, any> = {};
    for (const pk of this.rootPrimaryKeys()) {
      out[pk] = (entity as any)[pk];
    }
    return out;
  }

  async deleteOne(req: ParsedRequest): Promise<DeleteOneResponse<T>> {
    await this.repository.manager.transaction(async manager => {
      const queryBuilder = manager.createQueryBuilder<T>(this.repository.target, 'entity');
      this.applyWhere(queryBuilder, req);

      const entity = await queryBuilder.getOne();
      if (!entity) {
        throw new NotFoundException(`${this.entityName()} not found`);
      }

      // This statement decides who deleted the row. Of two requests that
      // delete the same row at the same time, the database lets one DELETE
      // take it; the other removes 0 rows and answers 404. remove() alone
      // never reports that, so both requests used to answer 200 and a caller
      // could not tell whether it was the one that deleted the row.
      const take = manager
        .createQueryBuilder()
        .delete()
        .from(this.repository.target)
        .where(this.primaryKeyValues(entity))
        .callListeners(false);
      // Not every driver reports a row count (typeorm-pglite does not), so
      // ask for the deleted row back where the database can return it.
      if (manager.connection.driver.isReturningSqlSupported('delete')) {
        take.returning(this.rootPrimaryKeys());
      }
      const taken = await take.execute();
      if ((taken.affected ?? taken.raw?.length) === 0) {
        throw new NotFoundException(`${this.entityName()} not found`);
      }

      // Still run remove(): it calls the remove listeners and subscribers
      // with the entity (@apso/domain-events reads it there). Its own DELETE
      // finds no row.
      await manager.remove(entity);
    });
    // nestjsx returns void by default (returnDeleted is options work, #21)
    return undefined;
  }

  /**
   * PATCH /:id/recover (#105). Finds the row the route names, deleted rows
   * included, through the same select, joins and where clause as getOne, so
   * the caller's auth filter limits which rows can be recovered. Restores it
   * by primary key and answers with the row read back. A row that is not
   * deleted answers 200 and is left as it is (nestjsx 4.6 behavior): the
   * restore matches only a row whose delete-date column has a value, so a
   * live row is not written and keeps its @UpdateDateColumn and
   * @VersionColumn values (#118). If the entity metadata read fails, the
   * error rejects the transaction, so no row is restored or read again (#134).
   */
  async recoverOne(req: ParsedRequest): Promise<RecoverOneResponse<T>> {
    const isPostgrest = req.parsed.dialect === 'postgrest';
    const entity = await this.repository.manager.transaction(async manager => {
      const found = await this.findWithDeleted(manager, req, isPostgrest);
      if (!found) {
        throw new NotFoundException(`${this.entityName()} not found`);
      }
      await manager.restore(this.repository.target, this.restoreCriteria(found));
      const recovered = await this.findWithDeleted(manager, req, isPostgrest);
      if (!recovered) {
        throw new NotFoundException(`${this.entityName()} not found`);
      }
      return recovered;
    });
    return isPostgrest ? this.applyFieldAliases(this.projectPostgrest([entity], req), req)[0] : entity;
  }

  /**
   * Criteria for restore(): the row's primary key and, when the entity has a
   * @DeleteDateColumn, a non-null delete date, so a live row is not updated.
   * The decision is made in SQL because the caller's fields can leave the
   * delete-date column out of `found` (#118). The metadata is read first and
   * a read error is not caught: without it the guard would be lost, so the
   * error stops the recover before restore() runs (#134).
   */
  protected restoreCriteria(found: T): Record<string, any> {
    const deleteDateColumn: { propertyName: string } | undefined = this.repository.metadata.deleteDateColumn;
    const criteria = this.primaryKeyValues(found);
    if (deleteDateColumn) criteria[deleteDateColumn.propertyName] = Not(IsNull());
    return criteria;
  }

  /** The row getOne would read, soft-deleted or not. */
  protected findWithDeleted(manager: EntityManager, req: ParsedRequest, isPostgrest: boolean): Promise<T | null> {
    const queryBuilder = manager.createQueryBuilder<T>(this.repository.target, 'entity');
    this.applySelect(queryBuilder, req);
    const aliases = this.applyJoins(queryBuilder, req);
    this.applyWhere(queryBuilder, req, aliases);
    queryBuilder.withDeleted();
    return this.run(() => queryBuilder.getOne(), isPostgrest);
  }

  /**
   * Apply field selection to query builder
   * Fixes the duplicate field selection bug from nestjsx/crud issue #777
   */
  protected applySelect(queryBuilder: SelectQueryBuilder<T>, req: ParsedRequest): void {
    const fields = req.parsed.fields;
    const options = this.queryOptions(req);
    // query.exclude and query.persist shape a read with no ?fields= too, so
    // an excluded column never appears (#106). Without entity metadata the
    // column list is unknown, and the read is left as it was.
    const shaped = Boolean(options.exclude?.length || options.persist?.length) && this.rootColumnNames() !== null;

    if ((fields && fields.length > 0) || shaped) {
      // PostgREST answers an unknown column with a 400. (nestjsx drops it, #42.)
      if (req.parsed.dialect === 'postgrest') {
        const known = this.rootColumnNames();
        const unknown = known && (fields ?? []).find(f => !known.has(f));
        if (unknown) throw new BadRequestException(`Unknown column '${unknown}' in select`);
      }
      const selectFields = this.getSelect(req.parsed, options);
      queryBuilder.select(selectFields);
    }
  }

  /**
   * The query options in force for a request: the service's own, with the
   * controller's @Crud query options (which reach the service on
   * req.options) over them.
   */
  protected queryOptions(req: ParsedRequest): QueryOptions {
    return { ...(this.options.query as QueryOptions), ...(req.options?.query as QueryOptions) };
  }

  /**
   * query.cache: cache the read in TypeORM's query result cache, for that
   * many milliseconds or, for true, TypeORM's default duration. A request
   * that sends cache=0 turns it off, also under a DataSource whose cache is
   * alwaysEnabled. TypeORM caches only when the DataSource sets `cache`.
   * nestjsx passes an array as the cache id, which TypeORM 0.3 ignores, so
   * nestjsx does not cache at all here (accepted divergence, #106).
   */
  protected applyCache(queryBuilder: SelectQueryBuilder<T>, req: ParsedRequest): void {
    const cache = this.queryOptions(req).cache;
    if (!cache) return;
    if (req.parsed.cache === 0) queryBuilder.cache(false);
    else queryBuilder.cache(cache === true ? true : Number(cache));
  }

  /** Entity display name for error messages (nestjsx uses the class name). */
  protected entityName(): string {
    try {
      return this.repository.metadata.name;
    } catch {
      const t = this.entity as any;
      return (t && t.name) || 'Entity';
    }
  }

  /**
   * A value for a `timestamp` column (no time zone) as the driver writes one.
   * An instant sent as text with a zone ("2026-01-01T00:00:00.000Z", which is
   * how a response returns the column) becomes a Date: Postgres would drop the
   * zone from the text, while the driver writes a Date in the server's zone,
   * the same way it wrote the row. Without this a host not on UTC cannot find a
   * row by the value the API returned for it.
   */
  protected asColumnValue(field: string, value: any): any {
    if (field.includes('.')) return value;
    let type: unknown;
    try {
      type = this.repository.metadata.findColumnWithPropertyName(field)?.type;
    } catch {
      return value;
    }
    if (type !== 'timestamp' && type !== 'timestamp without time zone' && type !== 'datetime') return value;
    const instant = (v: any) =>
      typeof v === 'string' && /T\d{2}:\d{2}.*(Z|[+-]\d{2}:?\d{2})$/i.test(v) && !Number.isNaN(Date.parse(v)) ? new Date(v) : v;
    return Array.isArray(value) ? value.map(instant) : instant(value);
  }

  /**
   * To-one relations whose foreign key is part of the primary key: the
   * relation property, the key column it fills, and the property of the
   * related row it takes the value from.
   */
  protected keyRelations(): { relation: string; column: string; referenced: string }[] {
    try {
      return this.repository.metadata.relations
        .filter(relation => relation.isManyToOne || relation.isOneToOneOwner)
        .flatMap(relation =>
          relation.joinColumns
            .filter(column => column.isPrimary && column.referencedColumn)
            .map(column => ({
              relation: relation.propertyName,
              column: column.propertyName,
              referenced: column.referencedColumn!.propertyName,
            })),
        );
    } catch {
      return [];
    }
  }

  /**
   * Primary key columns the database fills in (serial, identity, generated
   * uuid). Every key column counts when the metadata does not say.
   */
  protected generatedPrimaryKeys(): string[] {
    try {
      const columns = this.repository.metadata.primaryColumns;
      if (columns.some(c => typeof c.isGenerated !== 'boolean')) return columns.map(c => c.propertyName);
      return columns.filter(c => c.isGenerated).map(c => c.propertyName);
    } catch {
      return ['id'];
    }
  }

  /** Primary key property names of the root entity ('id' fallback). */
  protected rootPrimaryKeys(): string[] {
    try {
      return this.repository.metadata.primaryColumns.map(c => c.propertyName);
    } catch {
      return ['id'];
    }
  }

  /**
   * Known column property names of the root entity, or null when metadata is
   * unavailable (mock repositories in unit tests) — null means "don't
   * filter", preserving prior behavior.
   */
  protected rootColumnNames(): Set<string> | null {
    try {
      return new Set(this.repository.metadata.columns.map(c => c.propertyName));
    } catch {
      return null;
    }
  }

  /**
   * nestjsx-compatible protected override point: subclasses override
   * getSelect to adjust column selection (platform/server's autogen
   * services override it for the issue-#777 dedup, which the base now
   * does anyway).
   */
  protected getSelect(
    parsed: ParsedRequestParams,
    options?: QueryOptions
  ): string[] {
    const exclude = new Set(options?.exclude ?? []);
    // nestjsx silently drops unknown field names (clients build field lists
    // dynamically; a stale name must not 500 the endpoint — #42).
    const known = this.rootColumnNames();
    const isColumn = (f: string) => IDENTIFIER.test(f) && (!known || known.has(f));
    const fields = parsed.fields || [];
    // Requested columns minus query.exclude; with no ?fields=, every column
    // minus query.exclude (nestjsx getAllowedColumns). Columns TypeORM hides
    // (select: false) stay out of that default list, so configuring exclude
    // or persist never starts returning one (accepted divergence, #106).
    const columns = fields.length
      ? fields.filter(f => isColumn(f) && !exclude.has(f))
      : this.selectableColumns().filter(f => !exclude.has(f));
    // query.persist and the primary key are added after exclude, as in
    // nestjsx, so a column named in both exclude and persist (or an excluded
    // primary key) is still returned. The primary key comes first and each
    // column once (nestjsx issue #777); column order does not change the row.
    // A persisted column TypeORM hides (select: false) stays hidden unless the
    // request names it in fields.
    const selectable = known ? new Set(this.selectableColumns()) : null;
    // With metadata, a persisted name is kept only when it is a selectable
    // column's property path, so an embedded path (profile.displayName) works
    // (#120). Without metadata the plain-identifier check stays.
    const persist = (options?.persist ?? []).filter(f => (selectable ? selectable.has(f) : isColumn(f)));
    const uniqueFields = [...new Set([...this.rootPrimaryKeys(), ...persist, ...columns])];
    return uniqueFields.map(field => `entity.${field}`);
  }

  /** Root columns a read selects by default (TypeORM skips select: false ones), by property path. */
  protected selectableColumns(): string[] {
    try {
      return this.repository.metadata.columns
        .filter(c => c.isSelect !== false)
        .map(c => c.propertyPath ?? c.propertyName);
    } catch {
      return [];
    }
  }

  /**
   * Apply WHERE conditions to query builder.
   *
   * The parser merges paramsFilter, options filter, query filter/or/s, and
   * the crud auth filter into ONE search tree (parsed.search), exactly like
   * nestjsx/crud. WHERE is built solely from that tree, so an auth filter
   * ANDed at the top can never be widened by user-supplied conditions.
   *
   * paramsFilter is applied as well, in every case, so getOne/update/delete
   * always target the row the route names even when a parser left it out of
   * the tree.
   */
  protected applyWhere(
    queryBuilder: SelectQueryBuilder<T>,
    req: ParsedRequest,
    aliases?: Map<string, string>
  ): void {
    const { search, paramsFilter } = req.parsed;
    const counter = { n: 0 };

    if (search && Object.keys(search).length > 0) {
      queryBuilder.andWhere(new Brackets(qb => this.buildSearch(qb, search, '$and', counter, aliases)));
    }

    // The route's own parameters (/:id) are always ANDed on, whatever the
    // search tree holds: a request for one row acts on that row or on none.
    if (paramsFilter && paramsFilter.length > 0) {
      paramsFilter.forEach(condition => {
        const { clause, params } = this.buildCondition(condition.field, condition.operator, condition.value, counter, aliases);
        queryBuilder.andWhere(clause, params);
      });
    }
  }

  /**
   * Recursively build WHERE from a nestjsx-shaped search tree:
   *   { $and: [...] } | { $or: [...] } |
   *   { field: primitive } | { field: { $op: value, ... } }
   * Multiple keys on one node are ANDed (nestjsx semantics).
   */
  protected buildSearch(
    qb: WhereExpressionBuilder,
    node: any,
    mode: '$and' | '$or',
    counter: { n: number },
    aliases?: Map<string, string>
  ): void {
    const attach = (fragment: (inner: WhereExpressionBuilder) => void) => {
      const bracket = new Brackets(inner => fragment(inner));
      if (mode === '$or') qb.orWhere(bracket);
      else qb.andWhere(bracket);
    };

    if (node === null || typeof node !== 'object' || Array.isArray(node)) {
      throw new BadRequestException('Invalid search condition');
    }

    for (const [key, value] of Object.entries(node)) {
      if (key === '$and') {
        if (!Array.isArray(value)) throw new BadRequestException('$and expects an array');
        attach(inner => value.forEach((child: any) => this.buildSearch(inner, child, '$and', counter, aliases)));
      } else if (key === '$or') {
        if (!Array.isArray(value)) throw new BadRequestException('$or expects an array');
        attach(inner => value.forEach((child: any) => this.buildSearch(inner, child, '$or', counter, aliases)));
      } else {
        // field condition: primitive => $eq, object => one clause per operator
        attach(inner => {
          if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
            for (const [op, opValue] of Object.entries(value as Record<string, any>)) {
              const { clause, params } = this.buildCondition(key, op, opValue, counter, aliases);
              inner.andWhere(clause, params);
            }
          } else {
            const { clause, params } = this.buildCondition(key, '$eq', value, counter, aliases);
            inner.andWhere(clause, params);
          }
        });
      }
    }
  }

  /**
   * Apply JOIN operations, nestjsx-compatible:
   * - A requested join is honored only when options.query.join is undefined
   *   (no restriction configured) or contains the join path. Unlisted joins
   *   are silently skipped, like nestjsx — the allowlist is the access
   *   boundary the tenant-scope layer depends on.
   * - options.query.join entries with eager:true are always applied, even
   *   when not requested.
   * - Nested paths (a.b.c) chain through parent aliases; a nested join whose
   *   parent is not joined is skipped (nestjsx behavior).
   * - join.select always includes the joined entity's primary key.
   * - options.query.join[path].required => INNER JOIN.
   *
   * Returns the alias registry (join path -> SQL alias) used by WHERE and
   * ORDER BY to resolve dotted fields.
   */
  protected applyJoins(queryBuilder: SelectQueryBuilder<T>, req: ParsedRequest): Map<string, string> {
    const aliases = new Map<string, string>();
    // Controller-level @Crud options travel on the request (nestjsx flow);
    // service construction options are the fallback.
    const allowed: Record<string, any> | undefined =
      (req.options?.query as any)?.join ?? this.options.query?.join;

    // Requested joins, plus eager joins from options
    const requested = new Map<string, JoinCondition>();
    (req.parsed.join || []).forEach(j => requested.set(j.field, j));
    if (allowed) {
      for (const [path, cfg] of Object.entries(allowed)) {
        if (cfg && (cfg as any).eager && (!requested.has(path) || requested.get(path)?.sortOnly)) {
          requested.set(path, { ...requested.get(path), field: path, sortOnly: false });
        }
      }
    }

    // Validate every ordering hop, including already selected/eager relations.
    if (req.parsed.dialect === 'postgrest') {
      for (const sort of req.parsed.sort || []) {
        const segments = sort.field.split('.');
        if (segments.length < 2) continue;
        const column = segments.pop()!;
        let metadata = this.repo.metadata;
        for (let i = 0; i < segments.length; i++) {
          const path = segments.slice(0, i + 1).join('.');
          const cfg = allowed?.[path];
          if (!cfg) throw new BadRequestException(`Relation '${path}' cannot be ordered here.`);
          const relation = metadata.findRelationWithPropertyPath(segments[i]);
          if (!relation) throw new BadRequestException(`Unknown relation '${path}'.`);
          if (!relation.isManyToOne && !relation.isOneToOne) {
            throw new BadRequestException(`Ordering through to-many relation '${path}' is unsupported.`);
          }
          metadata = relation.inverseEntityMetadata;
          if (!requested.has(path)) requested.set(path, { field: path, sortOnly: true });
          if (i === segments.length - 1) {
            if (!metadata.columns.some(c => c.propertyName === column)) {
              throw new BadRequestException(`Unknown column '${column}' in relation '${path}'.`);
            }
            if (cfg.allow?.length && !cfg.allow.includes(column)) {
              throw new BadRequestException(`Column '${column}' cannot be ordered in relation '${path}'.`);
            }
          }
        }
      }
    }

    // Shallow paths before deep so parents exist for children
    const ordered = [...requested.values()].sort(
      (a, b) => a.field.split('.').length - b.field.split('.').length
    );

    const usedAliases = new Set<string>(['entity']);
    const postgrest = req.parsed.dialect === 'postgrest';

    for (let join of ordered) {
      const path = join.field;
      const cfg = allowed ? allowed[path] : undefined;
      // nestjsx only applies joins configured in options.query.join; with no
      // allowlist at all, NO join is honored. Unknown paths are skipped.
      // A PostgREST embed that cannot be honored is a 400 instead: the caller
      // asked for rows shaped by it and must not get them without it.
      if (!cfg) {
        if (postgrest) {
          throw new BadRequestException(
            `'${path}' cannot be embedded here. Embeddable relations: ${Object.keys(allowed || {}).join(', ') || 'none'}.`,
          );
        }
        continue;
      }

      const segments = path.split('.');
      const relationName = segments[segments.length - 1];
      const parentPath = segments.slice(0, -1).join('.');
      const parentAlias = parentPath ? aliases.get(parentPath) : 'entity';
      if (!parentAlias) continue; // parent not joined: skip, like nestjsx

      // Alias: options alias, else last segment, de-collided with full path
      let alias = (cfg && (cfg as any).alias) || (join.alias && IDENTIFIER.test(join.alias) ? join.alias : undefined) || relationName;
      if (usedAliases.has(alias)) {
        alias = segments.join('_');
      }
      usedAliases.add(alias);
      aliases.set(path, alias);

      const relation = `${parentAlias}.${relationName}`;
      // `rel!inner(...)` drops parents that have no (matching) embedded row.
      const required = Boolean((cfg && (cfg as any).required) || join.embedInner);
      if (join.select) {
        const known = this.columnNamesOf(path);
        const isColumn = (f: string) => IDENTIFIER.test(f) && (!known || known.has(f));
        const unknown = join.select.find(f => !isColumn(f));
        // PostgREST answers an unknown embed column with a 400; nestjsx drops
        // unknown field names, as it does for the root entity (#42).
        if (unknown && postgrest) throw new BadRequestException(`Unknown column '${unknown}' in embed '${path}'`);
        if (unknown) join = { ...join, select: join.select.filter(isColumn) };
      }

      // Effective select: requested ∩ allowed (when configured), + PK
      const allowedSelect: string[] | undefined = cfg && (cfg as any).allow;
      let select = join.select && join.select.length > 0 ? join.select : undefined;
      if (select && allowedSelect && allowedSelect.length > 0) {
        select = select.filter(f => allowedSelect.includes(f));
      } else if (!select && allowedSelect && allowedSelect.length > 0) {
        select = [...allowedSelect];
      }

      // PostgREST embedded (default/`!left`) filters shape ONLY the embedded
      // rows: the predicate must live in the JOIN ON clause, not the WHERE, so
      // every parent still returns (non-matching ones with an empty array).
      // A WHERE predicate would drop those parents (the `!inner` behavior). The
      // nestjsx parser never sets join.on, so this branch is postgrest-only and
      // cannot alter nestjsx queries. See #59.
      let onClause: string | undefined;
      let onParams: Record<string, any> | undefined;
      if (join.on && join.on.length > 0) {
        const counter = { n: 1000 + aliases.size * 100 };
        const clauses: string[] = [];
        const merged: Record<string, any> = {};
        join.on.forEach(condition => {
          const col = condition.field.includes('.')
            ? condition.field
            : `${path}.${condition.field}`;
          const { clause, params } = this.buildCondition(col, condition.operator, condition.value, counter, aliases);
          clauses.push(clause);
          Object.assign(merged, params);
        });
        onClause = clauses.join(' AND ');
        onParams = merged;
      }

      if (join.sortOnly) {
        queryBuilder.leftJoin(relation, alias, onClause, onParams);
      } else if (select !== undefined) {
        // Explicit column selection: plain join + selected columns (+ PK)
        if (required) queryBuilder.innerJoin(relation, alias, onClause, onParams);
        else queryBuilder.leftJoin(relation, alias, onClause, onParams);

        const pks = this.primaryKeysOf(path);
        const cols = [...new Set([...pks, ...select])].map(f => `${alias}.${f}`);
        queryBuilder.addSelect(cols);
      } else {
        if (required) queryBuilder.innerJoinAndSelect(relation, alias, onClause, onParams);
        else queryBuilder.leftJoinAndSelect(relation, alias, onClause, onParams);
      }
    }

    return aliases;
  }

  /** Column property names of the entity at the end of a join path, or null without metadata. */
  protected columnNamesOf(joinPath: string): Set<string> | null {
    try {
      let meta = this.repository.metadata;
      for (const segment of joinPath.split('.')) {
        const rel = meta.relations.find(r => r.propertyName === segment);
        if (!rel) return null;
        meta = rel.inverseEntityMetadata;
      }
      return new Set(meta.columns.map(c => c.propertyName));
    } catch {
      return null;
    }
  }

  /**
   * Primary key property names of the entity at the end of a join path.
   * Falls back to ['id'] when metadata is unavailable (e.g. unit tests
   * with mock repositories).
   */
  protected primaryKeysOf(joinPath: string): string[] {
    try {
      let meta = this.repository.metadata;
      for (const segment of joinPath.split('.')) {
        const rel = meta.relations.find(r => r.propertyName === segment);
        if (!rel) return ['id'];
        meta = rel.inverseEntityMetadata;
      }
      return meta.primaryColumns.map(c => c.propertyName);
    } catch {
      return ['id'];
    }
  }

  /**
   * Apply sorting to query builder
   */
  protected applySort(
    queryBuilder: SelectQueryBuilder<T>,
    req: ParsedRequest,
    aliases?: Map<string, string>
  ): void {
    const sort = req.parsed.sort;

    if (sort && sort.length > 0) {
      sort.forEach((sortCondition, index) => {
        let field = this.resolveField(sortCondition.field, aliases);
        const dot = sortCondition.field.lastIndexOf('.');
        const path = sortCondition.field.slice(0, dot);
        if (req.parsed.dialect === 'postgrest' && dot !== -1 && aliases?.has(path)) {
          // TypeORM's distinct-root pagination needs the order value in its
          // subquery. A raw selection supplies it without hydrating a relation.
          let metadata = this.repository.metadata;
          for (const hop of path.split('.')) metadata = metadata.findRelationWithPropertyPath(hop)!.inverseEntityMetadata;
          const column = metadata.columns.find(c => c.propertyName === sortCondition.field.slice(dot + 1))!;
          const alias = aliases.get(path)!;
          const orderAlias = `__apso_relation_order_${index}`;
          queryBuilder.addSelect(
            `${queryBuilder.escape(alias)}.${queryBuilder.escape(column.databaseName)}`,
            orderAlias,
          );
          field = orderAlias;
        }
        const order = sortCondition.order;
        const nulls = sortCondition.nulls; // PostgREST nulls placement

        if (index === 0) {
          queryBuilder.orderBy(field, order, nulls);
        } else {
          queryBuilder.addOrderBy(field, order, nulls);
        }
      });
    } else {
      // No caller sort: order by the primary key so offset paging is stable
      // (without ORDER BY, Postgres returns rows in heap order) (#92).
      this.rootPrimaryKeys().forEach((pk, index) => {
        if (index === 0) queryBuilder.orderBy(`entity.${pk}`, 'ASC');
        else queryBuilder.addOrderBy(`entity.${pk}`, 'ASC');
      });
    }
  }

  /**
   * Apply pagination to query builder.
   *
   * With joins present, limit/offset paginate JOINED ROWS (a one-to-many
   * join multiplies rows), so pages come back short or misaligned. TypeORM's
   * take/skip paginate distinct root entities in that case — nestjsx does
   * the same. Without joins, limit/offset is the cheaper equivalent.
   */
  protected applyPagination(
    queryBuilder: SelectQueryBuilder<T>,
    req: ParsedRequest,
    hasJoins = false
  ): void {
    const { limit: actualLimit, offset: actualOffset } = this.window(req);

    if (hasJoins) {
      queryBuilder.take(actualLimit);
      queryBuilder.skip(actualOffset);
    } else {
      queryBuilder.limit(actualLimit);
      queryBuilder.offset(actualOffset);
    }
  }

  /**
   * Resolve a search/sort field to a SQL identifier.
   * - plain 'col' -> entity.col
   * - 'a.b.col' where 'a.b' is a joined path -> '<aliasOf(a.b)>.col'
   * - '<alias>.col' where alias is 'entity' or a joined path's alias -> unchanged
   *
   * The name comes from the request (a filter, a search tree key, a sort) and
   * ends up in the SQL text, so it must be a column of the entity it points
   * at. Anything else is a 400.
   */
  protected resolveField(field: string, aliases?: Map<string, string>): string {
    const unknown = () => new BadRequestException(`Unknown column '${field}' in query`);
    if (typeof field !== 'string') throw unknown();
    const idx = field.lastIndexOf('.');
    const prefix = idx === -1 ? 'entity' : field.slice(0, idx);
    const col = field.slice(idx + 1);

    // Which entity the prefix points at: '' is the root, otherwise a join path.
    let path: string;
    let alias: string;
    if (prefix === 'entity') {
      path = '';
      alias = 'entity';
    } else if (aliases?.has(prefix)) {
      path = prefix;
      alias = aliases.get(prefix)!;
    } else {
      const joined = [...(aliases ?? [])].find(([, value]) => value === prefix);
      // A dotted column of the root entity itself (an embedded column).
      if (!joined) {
        if (this.queryNamesOf('')?.has(field)) return `entity.${field}`;
        throw unknown();
      }
      path = joined[0];
      alias = prefix;
    }

    const known = this.queryNamesOf(path);
    if (!IDENTIFIER.test(col) || (known && !known.has(col))) throw unknown();
    return `${alias}.${col}`;
  }

  /**
   * The names a query may use for the entity at a join path ('' is the
   * root): each column by property name, property path and database name,
   * and each relation that owns a join column. Null without metadata (mock
   * repositories in unit tests), where only the identifier shape is checked.
   */
  protected queryNamesOf(joinPath: string): Set<string> | null {
    try {
      let meta = this.repository.metadata;
      for (const segment of joinPath ? joinPath.split('.') : []) {
        const rel = meta.relations.find(r => r.propertyName === segment);
        if (!rel) return null;
        meta = rel.inverseEntityMetadata;
      }
      const names = new Set<string>();
      for (const c of meta.columns) {
        names.add(c.propertyName).add(c.propertyPath).add(c.databaseName);
      }
      for (const r of meta.relations) {
        if (r.joinColumns.length > 0) names.add(r.propertyPath);
      }
      return names;
    } catch {
      return null;
    }
  }

  /**
   * Build one SQL condition with correctly bound parameters.
   * LIKE wildcard wrapping happens here (not in the parser), so `filter=`
   * and `s=` behave identically for the same operator.
   */
  protected buildCondition(
    field: string,
    operator: string,
    value: any,
    counter: { n: number },
    aliases?: Map<string, string>
  ): { clause: string; params: Record<string, any> } {
    const col = this.resolveField(field, aliases);
    value = this.asColumnValue(field, value);
    const key = `p${counter.n++}`;
    const p = `:${key}`;

    const requireArray = () => {
      if (!Array.isArray(value) || value.length === 0) {
        throw new BadRequestException(`${operator} expects a non-empty array`);
      }
    };

    switch (operator) {
      case '$eq':      return { clause: `${col} = ${p}`,  params: { [key]: value } };
      case '$ne':      return { clause: `${col} != ${p}`, params: { [key]: value } };
      case '$gt':      return { clause: `${col} > ${p}`,  params: { [key]: value } };
      case '$gte':     return { clause: `${col} >= ${p}`, params: { [key]: value } };
      case '$lt':      return { clause: `${col} < ${p}`,  params: { [key]: value } };
      case '$lte':     return { clause: `${col} <= ${p}`, params: { [key]: value } };
      case '$starts':  return { clause: `${col} LIKE ${p}`,     params: { [key]: `${value}%` } };
      case '$ends':    return { clause: `${col} LIKE ${p}`,     params: { [key]: `%${value}` } };
      case '$cont':    return { clause: `${col} LIKE ${p}`,     params: { [key]: `%${value}%` } };
      case '$excl':    return { clause: `${col} NOT LIKE ${p}`, params: { [key]: `%${value}%` } };
      case '$in':
        requireArray();
        return { clause: `${col} IN (:...${key})`, params: { [key]: value } };
      case '$notin':
        requireArray();
        return { clause: `${col} NOT IN (:...${key})`, params: { [key]: value } };
      case '$isnull':  return { clause: `${col} IS NULL`, params: {} };
      case '$notnull': return { clause: `${col} IS NOT NULL`, params: {} };
      case '$between': {
        requireArray();
        if (value.length !== 2) {
          throw new BadRequestException('$between expects exactly two values');
        }
        const key2 = `p${counter.n++}`;
        return {
          clause: `${col} BETWEEN ${p} AND :${key2}`,
          params: { [key]: value[0], [key2]: value[1] }
        };
      }
      case '$eqL':     return { clause: `LOWER(${col}) = ${p}`,  params: { [key]: String(value).toLowerCase() } };
      case '$neL':     return { clause: `LOWER(${col}) != ${p}`, params: { [key]: String(value).toLowerCase() } };
      case '$startsL': return { clause: `LOWER(${col}) LIKE ${p}`,     params: { [key]: `${String(value).toLowerCase()}%` } };
      case '$endsL':   return { clause: `LOWER(${col}) LIKE ${p}`,     params: { [key]: `%${String(value).toLowerCase()}` } };
      case '$contL':   return { clause: `LOWER(${col}) LIKE ${p}`,     params: { [key]: `%${String(value).toLowerCase()}%` } };
      case '$exclL':   return { clause: `LOWER(${col}) NOT LIKE ${p}`, params: { [key]: `%${String(value).toLowerCase()}%` } };
      case '$inL':
        requireArray();
        // nestjsx L-variant multi-value ops lower only the COLUMN; values
        // are compared as given (#41).
        return {
          clause: `LOWER(${col}) IN (:...${key})`,
          params: { [key]: value }
        };
      case '$notinL':
        requireArray();
        // Values as given, column lowered (#41).
        return {
          clause: `LOWER(${col}) NOT IN (:...${key})`,
          params: { [key]: value }
        };
      case '$like':
        // Raw LIKE — caller supplies the wildcards (PostgREST like, after
        // its * -> % conversion in the parser). No auto-wrapping.
        return { clause: `${col} LIKE ${p}`, params: { [key]: value } };
      case '$ilike':
        // Case-insensitive raw LIKE, portable (LOWER both sides) — PostgREST
        // ilike. Value already has % wildcards from the parser.
        return {
          clause: `LOWER(${col}) LIKE LOWER(${p})`,
          params: { [key]: value }
        };
      case '$nlike':
        return { clause: `${col} NOT LIKE ${p}`, params: { [key]: value } };
      case '$nilike':
        return {
          clause: `LOWER(${col}) NOT LIKE LOWER(${p})`,
          params: { [key]: value }
        };
      case '$cs':
      case '$cd':
      case '$ov':
      case '$ncs':
      case '$ncd':
      case '$nov': {
        // Array and range operators (#54). The value is always a bound
        // parameter; Postgres casts it to the column type.
        const literal = typeof value === 'string' && /^(\{[\s\S]*\}|[[(][\s\S]*,[\s\S]*[\])]|empty)$/i.test(value.trim());
        if (!Array.isArray(value) && !literal) {
          throw new BadRequestException(
            `${operator} expects an array, an array literal {a,b} or a range literal [a,b)`
          );
        }
        const sqlOp = { $cs: '@>', $cd: '<@', $ov: '&&', $ncs: '@>', $ncd: '<@', $nov: '&&' }[operator as '$cs'];
        const clause = `${col} ${sqlOp} ${p}`;
        return {
          clause: operator.startsWith('$n') ? `NOT (${clause})` : clause,
          params: { [key]: typeof value === 'string' ? value.trim() : value }
        };
      }
      default:
        // nestjsx runtime behavior: unknown operators inside a search tree
        // fall through to equality on the value (query-string operators are
        // validated with a 400 at PARSE time; s= trees are not).
        return { clause: `${col} = ${p}`, params: { [key]: value } };
    }
  }
}