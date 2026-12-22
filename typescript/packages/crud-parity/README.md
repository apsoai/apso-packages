# @apso/crud-parity

Private PostgREST-only integration suite for `@apso/crud`. Each spec boots an in-process NestJS 9 app over seeded PGlite data. Tests cover reads, mutations, joins, query options, authentication and author scoping using fixed expected results.

## Run

From this directory, install and run the standalone package.

```bash
npm ci --legacy-peer-deps
npm run build
npm test
npm ls @nestjsx/crud @nestjsx/crud-request @nestjsx/crud-typeorm @nestjsx/util --all
```

The final command should show an empty tree and can exit with status 1. The suite has no `@nestjsx/` dependencies or reference app. Dependency and import checks in `test/reference-removal.spec.ts` prevent their return. The matrix import check runs before Jest and prevents imports of the removed matrix.

## Wiring

- This package stays outside the `typescript/` npm workspace. It needs NestJS 9 while other packages use NestJS 10. Install it separately with `--legacy-peer-deps` to keep its runtime dependencies consistent.
- Jest `moduleNameMapper` and TypeScript paths load `@apso/crud`, its supporting packages, SDK and MCP from sibling source directories in this repository. Shared NestJS, TypeORM and RxJS modules resolve from this package's install to avoid duplicate runtime instances.
- `--experimental-vm-modules` in the test script supports PGlite's dynamic imports under Jest. No external database is required.
- Each HTTP suite enables only the PostgREST dialect. Tests also assert rejection of unsupported query syntax, join allowlists and access rules.
- `test/postgrest.spec.ts` writes `postgrest-report.json` for conformance results and issue filing.

The workspace's `npm test` excludes this package. Run the commands above explicitly when changing this suite or its source dependencies.
