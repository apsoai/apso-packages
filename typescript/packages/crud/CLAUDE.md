# @apso/crud

## What This Is

First-party NestJS CRUD framework built by Mavric, licensed Apache-2.0. It keeps `@nestjsx/crud`-compatible controller decorators and TypeORM service patterns while accepting **PostgREST as its only query syntax** (`2.0.0`).

## Package Architecture

```text
@apso/crud                  Main package, re-exports decorators, interceptor, parser, and TypeORM service
  @apso/crud-core           Interfaces, types, constants (no runtime deps)
  @apso/postgrest-request   Client-safe PostgREST HTTP query parser (query string to typed object)
  @apso/crud-typeorm        TypeORM query builder (typed object to SQL)
```

All four packages are published together at version `2.0.0`. They share the same version.

## Current State

### Working

- 8 CRUD operations: `getMany`, `getOne`, `createOne`, `createMany`, `updateOne`, `replaceOne`, `deleteOne`, `recoverOne`
- `@Crud` decorator with route generation and PostgREST OpenAPI/Swagger documentation (`200`/`206` bare JSON array responses with `Content-Range` for `getMany`, entity schema directly for `getOne`)
- Soft delete recovery (#105): `PATCH /:id/recover` exists only when `query.softDelete` is `true`. `recoverOne` finds the row with deleted rows included, inside the caller auth filter, restores it, and answers 200 with the row (or 404 when no row matches). A row that is not deleted stays unchanged (`@UpdateDateColumn` and `@VersionColumn` do not change, #118). If entity metadata read fails, `recoverOne` stops with that error and writes no row (#134). `deleteOne` still hard-deletes when `query.softDelete` is `true`, so a row reaches the recover route only when the service soft-deletes it.
- Before/after hooks on all operations
- PostgREST-only query syntax (`2.0.0`): every request is parsed by `PostgrestRequestParser` (`@apso/postgrest-request`). There is no dialect selection and no `X-Crud-Dialect` header. Legacy nestjsx-only query parameters (`fields`, `filter`, `join`, `sort`, `s`, `per_page`, `page`, `cache`, and non-parenthesised `or`) return HTTP 400 naming their PostgREST equivalent. See [docs/POSTGREST_SYNTAX.md](./docs/POSTGREST_SYNTAX.md).
- Supported PostgREST operators: `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `like`, `ilike`, `in`, `is` (`null`, `unknown`, `not_null`, `true`, `false`), `cs`, `cd`, `ov`, and `not.` negations on every supported operator, plus nested `or=(...)` and `and=(...)` logical groups.
- Array and range operators (#54): `$cs` (`@>`), `$cd` (`<@`), and `$ov` (`&&`), with negations `$ncs`, `$ncd`, and `$nov` (`NOT (...)`). PostgREST sends them as `cs.{a,b}`, `cd.{a,b}`, `ov.[1,5)`, and `not.cs.{a}`. Values must be array literals `{a,b}`, range literals such as `[a,b)`, or `empty`, bound as SQL parameters. Any other value returns HTTP 400.
- Column selection (`select`), top-level renames (`alias:col`), explicit projection without unrequested hydration keys (#169), and duplicate field deduplication
- Sorting (`order` with `.asc`, `.desc`, `.nullsfirst`, `.nullslast`, and embedded to-one sorting)
- Resource embedding (`select=...,rel(...)`, `rel(*)`, `rel!inner(...)` with required embed filter, `query.join` allowlist)
- Pagination and counts (`limit`, `offset`, `Range` header, `Prefer: count=exact|planned|estimated`, `Content-Range`, `Preference-Applied`, `206` partial content, `maxLimit` enforcement)
- `class-validator` / `class-transformer` integration

### Not Implemented (extended capabilities)

**Aggregate queries:**
- `COUNT`, `SUM`, `AVG`, `MIN`, `MAX` as query operations (for row counts today, use `Prefer: count=exact`)

**GROUP BY and HAVING:**
- Grouping and aggregate filtering

**Extended operators:**
- `$any` / `$all` (Postgres array modifiers)
- `$jsonb` (Postgres JSONB path queries)
- `$distinct` (`SELECT DISTINCT`)

## Build and Test

```bash
# Each package builds independently (run from typescript/)
npm run build -w @apso/crud-core
npm run build -w @apso/postgrest-request
npm run build -w @apso/crud-typeorm
npm run build -w @apso/crud

# Tests (run from typescript/)
npm test -w @apso/postgrest-request
npm test -w @apso/crud-typeorm
npm test -w @apso/crud
```

## Documentation

- [docs/POSTGREST_SYNTAX.md](./docs/POSTGREST_SYNTAX.md) — supported PostgREST read syntax, headers, and HTTP 400 rules
- [docs/MIGRATION.md](./docs/MIGRATION.md) — upgrading to `@apso/crud` `2.0.0` and migrating from `@nestjsx/crud`
- [docs/migration-example.md](./docs/migration-example.md) — illustrative controller and service migration example

## Key Files

- `crud-core/src/interfaces/crud-request.interface.ts` — `CrudRequestQuery` and `FilterOperator` types
- `crud-typeorm/src/typeorm-crud.service.ts` — TypeORM query builder and SQL generation
- `postgrest-request/src/postgrest-parser.ts` — Client-safe PostgREST HTTP query parser
- `crud/src/crud-controller.base.ts` — Base controller with hooks
- `crud/src/crud-request.interceptor.ts` — NestJS request interceptor enforcing PostgREST-only queries and headers
- `crud/src/nestjsx-params.ts` — Guard rejecting legacy nestjsx-only query parameters with HTTP 400 and PostgREST equivalents
