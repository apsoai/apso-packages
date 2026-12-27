# @apso/crud

## What This Is

Drop-in replacement for `@nestjsx/crud` with the same query format and decorator patterns, built from scratch by Mavric. Not a fork. Licensed Apache-2.0.

The purpose is two-fold: own the dependency (no third-party risk), and extend it with aggregate query capabilities that nestjsx/crud never offered.

## Package Architecture

```
@apso/crud                  Main package, re-exports everything
  @apso/crud-core           Interfaces, types, constants (no runtime deps)
  @apso/postgrest-request   Client-safe PostgREST HTTP query parser (query string to typed object)
  @apso/crud-typeorm        TypeORM query builder (typed object to SQL)
```

All four packages are published together at version `2.0.0`. They share the same version.

## Current State

### Working (parity with nestjsx/crud)

- 8 CRUD operations: getMany, getOne, createOne, createMany, updateOne, replaceOne, deleteOne, recoverOne
- @Crud decorator with route generation and Swagger docs
- Soft delete recovery (#105): `PATCH /:id/recover` exists only when `query.softDelete` is `true`. `recoverOne` finds the row with deleted rows included, inside the caller's auth filter, restores it and answers 200 with the row, or 404 when no row matches. A row that is not deleted is left as it is: its `@UpdateDateColumn` and `@VersionColumn` values do not change (#118). If the entity metadata read fails, `recoverOne` stops with that error and writes no row (#134). `deleteOne` still hard-deletes when `query.softDelete` is true, so a row reaches the recover route only when the service soft-deletes it.
- Before/after hooks on all operations
- 16 filter operators: $eq, $ne, $gt, $gte, $lt, $lte, $starts, $ends, $cont, $excl, $in, $notin, $isnull, $notnull, $between, plus case-insensitive variants ($eqL, $contL, etc.)
- Array and range operators (#54): $cs (`@>`), $cd (`<@`) and $ov (`&&`), with the negations $ncs, $ncd and $nov (`NOT (...)`). PostgREST sends them as `cs.{a,b}`, `cd.{a,b}`, `ov.[1,5)` and `not.cs.{a}`. The value is an array, an array literal `{a,b}`, a range literal such as `[a,b)`, or `empty`. It is always a bound parameter. Any other value is a 400 that names the operator.
- Field selection with dedup fix (nestjsx/crud issue #777)
- Sorting (ORDER BY)
- Joins (LEFT JOIN with field selection and conditions)
- Pagination (limit, offset, page, maxLimit enforcement)
- class-validator / class-transformer integration
- PostgREST-only query syntax (`2.0.0`): every request is parsed by `PostgrestRequestParser` (`@apso/postgrest-request`). Dialect selection, the `dialects` option, `setAcceptedDialects`, and `X-Crud-Dialect` header handling have been removed. Legacy nestjsx-only query parameters (`fields`, `filter`, `join`, `sort`, `s`, `per_page`, `page`, `cache`, and non-parenthesised `or`) return HTTP 400 naming their PostgREST equivalent.

### Not Implemented (blocks v2 template migration)

**Search conditions (`s` parameter):**
- `applySearchConditions()` in typeorm-crud.service.ts:343 is a no-op with console.warn
- Must support nested AND/OR conditions in the nestjsx/crud `$and`/`$or` format
- Used by frontends that build complex filter UIs

### Not Implemented (extended capabilities beyond nestjsx/crud)

**Aggregate queries:**
- COUNT, SUM, AVG, MIN, MAX as query operations
- New endpoint or query parameter for aggregate mode
- Return shape: `{ data: [{ field: value, count: N }], total: N }`

**GROUP BY:**
- Group results by one or more fields
- Combined with aggregate functions: `?groupBy=status&aggregate=count`
- Must support multiple group levels

**HAVING:**
- Filter on aggregate results: `?having=count,$gte,5`
- Only valid when GROUP BY is active

**Extended operators:**
- `$like` / `$ilike` (explicit LIKE/ILIKE without wrapping)
- `$any` / `$all` (Postgres array operators)
- `$jsonb` (Postgres JSONB path queries)
- `$distinct` (SELECT DISTINCT)

## Dependency Chain

These packages block the v1-to-v2 service template migration:

```
1. Implement search conditions + recoverOne     (parity)
2. Initialize git repos for all 4 CRUD packages
3. Publish to npm under @apso scope
4. Convert file: references in service-template-ts to npm versions
```

Steps 1-3 must happen before the CLI can switch to the v2 template. Aggregate/GROUP BY features can ship after the initial publish.

## Build and Test

```bash
# Each package builds independently
cd packages/crud && npm run build
cd packages/crud-core && npm run build
cd packages/postgrest-request && npm run build
cd packages/crud-typeorm && npm run build

# Tests
cd packages/crud && npm test
cd packages/crud-typeorm && npm test
cd packages/postgrest-request && npm test
```

## Key Files

- `crud-core/src/interfaces/crud-request.interface.ts` -- CrudRequestQuery, FilterOperator types (extend here for new operators)
- `crud-typeorm/src/typeorm-crud.service.ts` -- TypeORM query builder (implement new SQL generation here)
- `postgrest-request/src/postgrest-parser.ts` -- Client-safe PostgREST HTTP query parser (parse new parameters here)
- `crud/src/crud-controller.base.ts` -- Base controller with hooks (add new endpoints here)
- `crud/src/nestjsx-params.ts` -- Guard rejecting nestjsx-only query parameters with 400 and PostgREST equivalents
