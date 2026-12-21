# @apso/crud-parity

Differential parity suite: `@apso/crud` vs `@nestjsx/crud@4.5.0` (the version platform/server and the templates are pinned to). Tracking issue: apsoai/apso-packages#16, part of #14. Never published.

## How it works

Two minimal NestJS 9 apps (matching platform/server's Nest major) boot in-process over one shared pglite instance with per-app Postgres schemas (`ref` / `cand`) seeded identically. Every case in `src/matrix.ts` (76 read cases: joins incl. nested and eager, all 22 filter operators, or=, s= search, sort, pagination, getOne, guarded routes) runs against both apps; responses are normalized and diffed. The other specs (`test/mutations.spec.ts`, `test/crud-options.spec.ts`, `test/recover.spec.ts` and the rest) boot the @apso/crud app alone with `setAcceptedDialects(['postgrest'])`, send PostgREST queries only and assert fixed values (#154). Each case is its own jest test, and `parity-report.json` is written with every mismatch for issue filing.

## Run

```bash
npm install --legacy-peer-deps   # standalone install, see below
npm test
```

## Wiring notes (temporary until #14 step 1 lands)

- `@apso/crud*` are consumed as SOURCE from the loose local packages (`../../../../apso-crud*`) via jest moduleNameMapper + tsconfig paths. Their nested node_modules are bypassed by force-mapping every shared runtime dep, preventing duplicate typeorm/@nestjs instances. Switch to workspace refs when the packages move into this repo.
- This package is EXCLUDED from the typescript/ npm workspace: it needs Nest 9 (platform/server reality) while domain-events uses Nest 10, and workspace hoisting mixes the trees (Nest renamed internal route-args constants between 9 and 10, which silently nulls @nestjsx/crud's ParsedRequest). Standalone install keeps the tree consistent.
- `--experimental-vm-modules` is required (pglite dynamic import under jest).
- The @apso controllers carry own-prototype forwarding methods as a workaround for apsoai/apso-packages#23; signatures deliberately mirror the library exactly (dto undecorated) so no defect is masked.

## Accepted divergences

- **Timestamps in mutation responses (#44).** On create and replace, nestjsx re-reads the row and returns a posted UTC instant shifted through the server's time zone; @apso/crud returns the instant as posted.
- **query.cache (#106).** nestjsx calls `builder.cache(builder.getQueryAndParameters(), ms)`. TypeORM 0.3 ignores an array as the first argument, so under a DataSource built with `cache: true` nestjsx does not cache. @apso/crud calls `cache(ms)`, which does. `test/crud-options.spec.ts` checks caching (106.4, 106.10) on @apso/crud alone. `cache=0` is nestjsx syntax with no PostgREST form, so 106.5 checks that the app refuses it with a 400 (#154).
- **Primary key under allowParamsOverride (#106).** nestjsx lets a body `id` win when `allowParamsOverride` is on, so PATCH /posts/1 with `{"id": 3}` writes row 3. @apso/crud always takes the primary key from the route; only other route params can be overridden (106.7).
- **Reference 404 under allowParamsOverride (#106).** After writing an overridden route value, nestjsx re-reads with the old route value and answers 404 for the PATCH or PUT it just committed. @apso/crud answers 200 with the saved row. 106.7 compares stored rows.
- **Relation object for a route column (#106).** With `allowParamsOverride` off, @apso/crud drops a body relation whose join column is a route param (`{"author": {"id": 2}}` on /authors/1/posts/1), so the route value is saved. nestjsx saves the relation.
- **Mutation echo without a second read (#106).** With `returnShallow` off, nestjsx re-reads the saved row; @apso/crud removes from the saved row every key a read would not return (`query.exclude` columns, columns outside `?fields=`). The response keys match nestjsx, except that eager `query.join` relations the re-read would load are not loaded.
- **`select: false` columns (#106).** With `query.exclude` or `query.persist` set and no `?fields=`, @apso/crud selects every column except excluded and `select: false` ones; nestjsx would select the `select: false` columns too.

## Current results (2026-07-28)

12/93 pass. Root-cause sub-issues under #14: #23, #25 (getMany envelope), #26 (getOne broken), #27 (fields drops id), #28 (silently ignored operators), #29 ($in/$notin/$between crash), #30 (relation-path queries crash), #31 (config-eager joins), #32 (offset page number), #33 (mutation dto never bound), #34 (s= no-op).
