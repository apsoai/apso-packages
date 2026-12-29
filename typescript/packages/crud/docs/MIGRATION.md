# Migrating to `@apso/crud` 2.0.0

`@apso/crud` `2.0.0` is a NestJS CRUD framework that preserves `@nestjsx/crud` controller, decorator, and TypeORM service patterns while using **PostgREST as its only query syntax**. Every read request is parsed by `PostgrestRequestParser` (`@apso/postgrest-request`). Legacy nestjsx query parameters (`fields`, `filter`, `join`, `sort`, `s`, `per_page`, `page`, `cache`, and non-parenthesised `or`) return HTTP 400 naming their PostgREST equivalent.

See [POSTGREST_SYNTAX.md](./POSTGREST_SYNTAX.md) for the complete supported PostgREST read syntax, headers, and HTTP 400 rules.

## Upgrading from `@apso/crud` 1.x to 2.0.0 (major release)

In `2.0.0`, `@apso/crud` accepts PostgREST as its only query syntax. All dialect selection APIs, the `dialects` option, the `X-Crud-Dialect` header, and the `@apso/crud-request` parser re-exports are removed.

Key behavioral changes in `2.0.0`:

1. Every route parses queries with `PostgrestRequestParser` (`@apso/postgrest-request`).
2. Legacy nestjsx query parameters return HTTP 400 with their PostgREST equivalent (see [POSTGREST_SYNTAX.md](./POSTGREST_SYNTAX.md#legacy-nestjsx-query-parameters-http-400)).
3. `getMany` always returns a bare JSON array with `Range-Unit: items` and `Content-Range` headers (and HTTP 206 for partial counted pages). It never returns the `{ data, count, total, page, pageCount }` envelope.
4. `getOne` OpenAPI metadata documents the entity schema directly (`$ref: #/components/schemas/<Entity>`).
5. `Accept: application/vnd.pgrst.*` on reads and `Range` combined with `limit`/`offset` return HTTP 400.

### Removed exports, options, headers, and packages

| Removed in 2.0.0 | Replacement |
|---|---|
| `detectDialect` | None. Every request uses `PostgrestRequestParser`; remove dialect detection calls. |
| `resolveDialect` | None. Every request uses PostgREST; remove dialect resolution calls. |
| `setAcceptedDialects` | None. Remove start-up calls; every `@Crud` controller accepts PostgREST only. |
| `ALL_DIALECTS` | None. Only the PostgREST query syntax exists. |
| `Dialect` | None. Remove type imports. |
| `CrudRequestParser` | `PostgrestRequestParser` from `@apso/postgrest-request` (also re-exported from `@apso/crud`). |
| `createRequestParser` | `createPostgrestParser` from `@apso/postgrest-request` (also re-exported from `@apso/crud`). |
| `parseRequest` | `parsePostgrest` from `@apso/postgrest-request` (also re-exported from `@apso/crud`). |
| `@Crud` `dialects` option | None. Remove `dialects` from `@Crud({ ... })` options; every controller accepts PostgREST only. |
| `X-Crud-Dialect` header | None. Stop sending or reading `X-Crud-Dialect`; the server ignores it on requests and does not emit it on responses. |
| `@apso/crud-request` | `@apso/postgrest-request` for client-safe PostgREST parsing, and `@apso/crud-core` (or `@apso/crud`) for shared types (`ParsedRequestParams`, `SCondition`). |

### Upgrade checklist from 1.x to 2.0.0

1. Upgrade `@apso/crud`, `@apso/crud-core`, `@apso/crud-typeorm`, and `@apso/postgrest-request` together to `^2.0.0`.
2. Remove `@apso/crud-request` from `package.json` and update imports to `@apso/postgrest-request` or `@apso/crud-core`.
3. Remove all calls to `setAcceptedDialects`, `detectDialect`, and `resolveDialect`, and remove `dialects` from `@Crud(...)` options.
4. Remove `X-Crud-Dialect` header handling from clients and tests.
5. Update clients that still send nestjsx query parameters (`fields`, `filter`, `join`, `sort`, `s`, `per_page`, `page`, `cache`, or non-parenthesised `or`) to PostgREST syntax (see [POSTGREST_SYNTAX.md](./POSTGREST_SYNTAX.md)).
6. Update list consumers to read a bare JSON array plus `Content-Range` (with `Prefer: count=exact` when totals are needed).

## Migrating from `@nestjsx/crud` 4.5.0 to `@apso/crud` 2.0.0

Controller decorators, service inheritance, and DTO wiring remain compatible with `@nestjsx/crud` 4.5.0. Client HTTP read queries must use PostgREST syntax (see [POSTGREST_SYNTAX.md](./POSTGREST_SYNTAX.md)).

### TL;DR

1. Replace the `@nestjsx/*` packages in `package.json` with `@apso/*` `^2.0.0`.
2. Swap package imports in controllers, services, and types.
3. Replace deep imports from `@nestjsx/crud/lib/*` with public `@apso/crud` imports.
4. Update HTTP read callers and tests from nestjsx query parameters to PostgREST syntax and bare JSON array responses.
5. Build and run your tests.

### 1. Packages

```diff
 // package.json
-  "@nestjsx/crud": "4.5.0",
-  "@nestjsx/crud-request": "4.5.0",
-  "@nestjsx/crud-typeorm": "4.5.0",
+  "@apso/crud": "^2.0.0",
+  "@apso/crud-core": "^2.0.0",
+  "@apso/crud-typeorm": "^2.0.0",
+  "@apso/postgrest-request": "^2.0.0",
```

`@apso/crud-core` provides the shared, framework-agnostic interfaces and types. `@apso/postgrest-request` is client-safe (no NestJS or TypeORM dependency) and parses PostgREST query strings.

#### Peer dependencies

`@apso/crud` `2.0.0` supports NestJS 9, 10, and 11 (`@nestjs/common` and `@nestjs/core` `^9.0.0 || ^10.0.0 || ^11.0.0`, `typeorm` `^0.3.20`, `reflect-metadata` `^0.1.13 || ^0.2.0`).

### 2. Imports

Replace package specifiers across your source tree:

| From | To |
|---|---|
| `@nestjsx/crud` | `@apso/crud` |
| `@nestjsx/crud-typeorm` | `@apso/crud-typeorm` |
| `@nestjsx/crud-request` (types such as `ParsedRequestParams`, `SCondition`) | `@apso/crud-core` (or `@apso/crud`) |
| `@nestjsx/crud-request` (query parsing) | `@apso/postgrest-request` (`PostgrestRequestParser`, `createPostgrestParser`, `parsePostgrest`) |

```bash
# macOS/BSD sed; use sed -i on GNU
grep -rl '@nestjsx/' src | xargs sed -i '' \
  -e 's|@nestjsx/crud-typeorm|@apso/crud-typeorm|g' \
  -e 's|@nestjsx/crud-request|@apso/crud-core|g' \
  -e 's|@nestjsx/crud|@apso/crud|g'
```

Replace the longer specifiers before `@nestjsx/crud`.

#### Public exported surface

- **From `@apso/crud`:** `Crud`, `oneRowRoute`, `CrudController`, `CrudControllerBase`, `CrudAuth`, `CrudRequest`, `Override`, `ParsedRequest`, `ParsedBody`, `CreateManyDto`, `BaseRouteName`, `CrudValidationGroups`, `QueryOptions`, `CrudRequestInterceptor`, `extractParsedRequest`, `PostgrestRequestParser`, `createPostgrestParser`, `parsePostgrest`, `TypeOrmCrudService`, and core types/constants from `@apso/crud-core`.
- **From `@apso/crud-typeorm`:** `TypeOrmCrudService` with protected members `repo`, `getSelect(parsed, options)`, and repository passthroughs `findOne` and `find`.
- **From `@apso/crud-core`:** `ParsedRequestParams`, `SCondition`, `QueryOptions`, `CrudControllerOptions`, `FilterCondition`, `SortCondition`, `JoinCondition`, `SearchCondition`.
- **From `@apso/postgrest-request`:** `PostgrestRequestParser`, `createPostgrestParser`, `parsePostgrest`.

The standard controller pattern works without structural changes:

```typescript
@Crud({ model: { type: Post }, params: { id: { field: 'id', type: 'number', primary: true } } })
@Controller('posts')
export class PostController implements CrudController<Post> {
  constructor(public service: PostService) {}
  get base(): CrudController<Post> { return this; }

  @Override('getOneBase')
  get(@ParsedRequest() req: CrudRequest) {
    return this.base.getOneBase(req);
  }
}
```

```typescript
@Injectable()
export class PostService extends TypeOrmCrudService<Post> {
  constructor(@InjectRepository(Post) repo: Repository<Post>) { super(repo); }

  getSelect(query: ParsedRequestParams, options: QueryOptions) {
    return [...new Set(super.getSelect(query, options))];
  }
}
```

### 3. Deep imports

Replace internal `@nestjsx/crud/lib/*` imports with public `@apso/crud` imports:

```diff
-import { CRUD_OPTIONS_METADATA } from '@nestjsx/crud/lib/constants';
+import { CRUD_OPTIONS_METADATA } from '@apso/crud';
```

`@apso/crud` re-exports `CRUD_OPTIONS_METADATA`, `CRUD_CONTROLLER_METADATA`, and `PARSED_CRUD_REQUEST_KEY` from its public entry.

### 4. Build and test

```bash
npm install
npm run build
npm test
```

Update any read-query assertions to PostgREST syntax and bare JSON array list responses.

## Key behaviors in `@apso/crud` 2.0.0

### Composite primary keys

Single-row routes derive their path from `params` entries marked `primary: true`, in declaration order. One primary param named `id` (or none) produces `/:id`. Two produce `/:bucket/:windowStart`:

```typescript
@Crud({
  model: { type: RateLimit },
  params: {
    bucket: { field: 'bucket', type: 'string', primary: true },
    windowStart: { field: 'windowStart', type: 'string', primary: true },
  },
})
@Controller('rate-limits')
export class RateLimitController {}
// GET, PATCH, PUT, DELETE /rate-limits/:bucket/:windowStart
```

Each segment belongs to the `WHERE` clause, so the route acts on the row matching the full key or returns HTTP 404.

### Create never replaces an existing row

A single or bulk create that names an existing primary key returns HTTP 409 and leaves the existing row unchanged. A bulk create with duplicate keys also returns HTTP 409 and saves no rows. Use `PATCH` or `PUT` to update an existing row. Nested related rows named by key still update when the relation uses `cascade`.

### Missing parent relation returns HTTP 422

A create or update whose relation references a non-existent parent row returns HTTP 422:

```json
{ "code": "PARENT_NOT_FOUND", "message": "The Author of this row does not exist. Create it first." }
```

### `@CrudAuth` `insertOnly` and caller-supplied keys under `persist`

- `insertOnly: (req) => boolean` marks a limited caller scoped outside `persist` (for example through a parent row). On create, database-generated primary keys are dropped from the body.
- When `persist` pins a field, create drops database-generated primary keys and keeps caller-supplied key columns (such as a slug, non-default UUID, or composite key). Existing keys (including soft-deleted rows and rows outside the caller filter) return HTTP 409. A relation object sent for a key column is mapped on create and dropped on update.

### Mutations and `timestamp` UTC handling

- `PATCH` and `PUT` ignore primary key values in the request body so a row identity never changes.
- Bulk create rejects an empty array with HTTP 400 and `{ "message": ["bulk should not be empty"] }`.
- On create and replace, `@apso/crud` stores and echoes the exact UTC instant sent by the client rather than shifting it by the server local timezone (`apsoai/apso-packages#44`).
- A `timestamp` column without time zone accepts an ISO instant with a zone so returned values match on subsequent lookups regardless of server timezone.

## See also

- [POSTGREST_SYNTAX.md](./POSTGREST_SYNTAX.md) — supported PostgREST read syntax, headers, and HTTP 400 rules.
- [migration-example.md](./migration-example.md) — illustrative controller and service migration example.
