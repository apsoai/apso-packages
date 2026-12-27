/**
 * Core interfaces for CRUD request parsing and handling
 *
 * These interfaces define the structure of parsed CRUD requests,
 * compatible with nestjsx/crud but with enhanced type safety.
 */

import type { RouteOptions } from './crud-controller.interface';

export interface CrudRequestQuery {
  fields?: string[];
  filter?: FilterCondition[];
  or?: FilterCondition[];
  search?: SearchCondition;
  sort?: SortCondition[];
  join?: JoinCondition[];
  limit?: number;
  offset?: number;
  page?: number;
  cache?: number;
}

export interface FilterCondition {
  field: string;
  operator: FilterOperator;
  value: any;
}

export interface SearchCondition {
  [key: string]: any;
}

export interface SortCondition {
  field: string;
  order: 'ASC' | 'DESC';
  /** PostgREST nulls placement; omitted = engine/DB default. */
  nulls?: 'NULLS FIRST' | 'NULLS LAST';
}

export interface JoinCondition {
  field: string;
  select?: string[];
  alias?: string;
  on?: FilterCondition[];
  /** PostgREST `rel!inner(...)`: parents with no matching embedded row are dropped. */
  embedInner?: boolean;
  /** Join for ordering without including the relation in the response. */
  sortOnly?: boolean;
}

export type FilterOperator =
  | '$eq'        // equals
  | '$ne'        // not equals
  | '$gt'        // greater than
  | '$lt'        // less than
  | '$gte'       // greater than or equal
  | '$lte'       // less than or equal
  | '$starts'    // starts with
  | '$ends'      // ends with
  | '$cont'      // contains
  | '$excl'      // excludes
  | '$in'        // in array
  | '$notin'     // not in array
  | '$isnull'    // is null
  | '$notnull'   // is not null
  | '$between'   // between two values
  | '$eqL'       // equals (case insensitive)
  | '$neL'       // not equals (case insensitive)
  | '$startsL'   // starts with (case insensitive)
  | '$endsL'     // ends with (case insensitive)
  | '$contL'     // contains (case insensitive)
  | '$exclL'     // excludes (case insensitive)
  | '$inL'       // in array (case insensitive)
  | '$notinL'    // not in array (case insensitive)
  | '$like'      // raw LIKE (caller supplies % wildcards; PostgREST like)
  | '$ilike'     // raw case-insensitive LIKE (PostgREST ilike)
  | '$nlike'     // raw NOT LIKE (PostgREST not.like)
  | '$nilike'    // raw case-insensitive NOT LIKE (PostgREST not.ilike)
  | '$cs'        // array or range contains (@>, PostgREST cs)
  | '$cd'        // array or range is contained in (<@, PostgREST cd)
  | '$ov'        // array or range overlaps (&&, PostgREST ov)
  | '$ncs'       // NOT (@>), PostgREST not.cs
  | '$ncd'       // NOT (<@), PostgREST not.cd
  | '$nov';      // NOT (&&), PostgREST not.ov

/**
 * The `parsed` shape of a request. nestjsx/crud-request names this
 * `ParsedRequestParams`; consumers (e.g. an overridden getSelect) import
 * that name, so it is exported as an alias below.
 */
export interface ParsedRequestParams {
  fields: string[];
  paramsFilter: FilterCondition[];
  authPersist?: any;
  /** Set by CrudAuth insertOnly: a create may only add rows. */
  authInsertOnly?: boolean;
  classTransformOptions?: any;
  search: SearchCondition;
  filter: FilterCondition[];
  or: FilterCondition[];
  join: JoinCondition[];
  sort: SortCondition[];
  limit: number;
  offset: number;
  page: number;
  /**
   * The request's `cache` parameter. Undefined when the request did not
   * send one (as in nestjsx); `cache=0` skips the query result cache.
   */
  cache: number;
  /**
   * Which parser produced this request. Only the PostgREST parser sets it;
   * the nestjsx parser leaves it undefined. The engine reads it to apply
   * PostgREST-specific response semantics (bare-array pagination, embedded
   * filters that keep parents, `select=alias:col` renaming, 42703 -> 400)
   * without ever changing nestjsx behavior. See #57-#60.
   */
  dialect?: 'nestjsx' | 'postgrest';
  /**
   * PostgREST root column selection intent emitted by `@apso/postgrest-request`.
   * `'wildcard'` marks top-level `*`; `'none'` marks an embed-only selection
   * with no root columns; `undefined` marks a default read or a request whose
   * explicit `fields` list is non-empty.
   */
  rootSelect?: 'wildcard' | 'none';
  /**
   * PostgREST `select=alias:column` renames, keyed by the real column name.
   * The engine renames the corresponding output key from `column` to `alias`
   * on the root row. Only the PostgREST parser sets this (#57).
   */
  fieldAliases?: Record<string, string>;
  /**
   * PostgREST `Prefer: count=exact|planned|estimated`, set by the interceptor.
   * The engine then counts the rows the same WHERE matches.
   */
  count?: 'exact' | 'planned' | 'estimated';
}

/**
 * What a PostgREST list returned, written by the engine onto the request so
 * the interceptor can send `Content-Range` (and 206 for a partial page).
 */
export interface ResultRange {
  /** Zero-based position of the first returned row. */
  offset: number;
  /** Rows returned. */
  rows: number;
  /** Rows the filters match in total, when it was counted. */
  total?: number;
}

export interface ParsedRequest {
  /** PostgREST dialect only: set by the engine after a list query. */
  range?: ResultRange;
  // Optional: nestjsx's CrudRequest is { parsed, options } only. The
  // interceptor still populates query, but consumers may construct a
  // request with just parsed + options.
  query?: CrudRequestQuery;
  options: CrudRequestOptions;
  parsed: ParsedRequestParams;
}

/**
 * nestjsx/crud-request search-condition type. Alias of SearchCondition so
 * consumers importing `SCondition` from @nestjsx/crud-request keep working
 * after the import swap.
 */
export type SCondition = SearchCondition;

/**
 * Access-control options, nestjsx/crud-compatible.
 *
 * `filter` returns a SearchCondition that is ANDed at the TOP level of the
 * final search tree, so user-supplied filter/or/s params can never widen it.
 * `or` (when present) is ORed against the rest of the search tree instead.
 * `persist` returns fields force-set on create/update/replace DTOs.
 * `insertOnly` (Apso) returns true for a caller whose create may only add a
 * row: a key the body names that exists answers 409 instead of being
 * updated. A non-empty `persist` already implies it; this covers a caller
 * scoped some other way, such as through a parent row.
 * `property` selects what is passed to the callbacks (e.g. 'user' passes
 * req.user); when omitted the whole request object is passed.
 */
export interface CrudAuthOptions {
  property?: string;
  filter?: (userOrRequest: any) => SearchCondition | void;
  or?: (userOrRequest: any) => SearchCondition | void;
  persist?: (userOrRequest: any) => Record<string, any> | void;
  insertOnly?: (userOrRequest: any) => boolean;
}

export interface CrudRequestOptions {
  query?: {
    allow?: string[];
    exclude?: string[];
    persist?: string[];
    filter?: any;
    join?: any;
    sort?: any;
    limit?: number;
    maxLimit?: number;
    alwaysPaginate?: boolean;
    /** Milliseconds to cache reads for, or true for TypeORM's default. */
    cache?: number | boolean;
  };
  routes?: {
    only?: string[];
    exclude?: string[];
    // nestjsx allows per-route config keys alongside only/exclude.
    getManyBase?: any;
    getOneBase?: any;
    createOneBase?: Pick<RouteOptions, 'returnShallow'> & Record<string, any>;
    createManyBase?: any;
    updateOneBase?: Pick<RouteOptions, 'allowParamsOverride' | 'returnShallow'> & Record<string, any>;
    replaceOneBase?: Pick<RouteOptions, 'allowParamsOverride' | 'returnShallow'> & Record<string, any>;
    deleteOneBase?: any;
    recoverOneBase?: any;
  };
  params?: {
    [key: string]: {
      field?: string;
      type?: 'number' | 'string' | 'uuid';
      primary?: boolean;
    };
  };
  auth?: CrudAuthOptions;
  /**
   * Query dialects this controller accepts. Default: both (`['nestjsx',
   * 'postgrest']`), or whatever `setAcceptedDialects` set for the app.
   * With `['postgrest']` the dialect is not detected: every request is parsed
   * as PostgREST, a nestjsx parameter (`filter`, `join`, `s`, ...) is a 400
   * that names the PostgREST equivalent, and `X-Crud-Dialect: nestjsx` is a 400.
   */
  dialects?: Array<'nestjsx' | 'postgrest'>;
}

/**
 * nestjsx/crud `QueryOptions`: the per-controller query options object.
 * Exported so consumers that reference it (e.g. an overridden getSelect
 * signature) keep compiling after the import swap.
 */
export interface QueryOptions {
  allow?: string[];
  exclude?: string[];
  persist?: string[];
  filter?: any;
  join?: any;
  sort?: any;
  limit?: number;
  maxLimit?: number;
  alwaysPaginate?: boolean;
  cache?: number | boolean;
}