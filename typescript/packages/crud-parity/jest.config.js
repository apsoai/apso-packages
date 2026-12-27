/**
 * PostgREST suite with one @apso/crud Nest app and PGlite database per spec.
 * Local @apso packages resolve to source. Shared runtime dependencies resolve
 * to this standalone install to preserve NestJS and TypeORM identity.
 */
const path = require('path');
const fs = require('fs');

// Local monorepo CRUD packages.
const PKGS = path.resolve(__dirname, '..');

// Nest 9 (matching platform/server) conflicts with the workspace's Nest 10
// (domain-events), so npm nests this package's copies locally. Resolve each
// mapped module from the package-local node_modules first, then the
// workspace root.
const LOCAL_NM = path.resolve(__dirname, 'node_modules');
const ROOT_NM = path.resolve(__dirname, '../../node_modules');
const nm = (mod) => (fs.existsSync(path.join(LOCAL_NM, mod)) ? path.join(LOCAL_NM, mod) : path.join(ROOT_NM, mod));
const WS_NM = ROOT_NM;

module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/test'],
  testTimeout: 180000,
  // The SDK is type-checked by its own tsconfig (it needs the DOM lib).
  transform: { '^.+\\.ts$': ['ts-jest', { tsconfig: '<rootDir>/tsconfig.json', diagnostics: { exclude: ['**/packages/sdk/**'] } }] },
  moduleNameMapper: {
    '^@apso/crud$': `${PKGS}/crud/src/index.ts`,
    '^@apso/crud-core$': `${PKGS}/crud-core/src/index.ts`,
    '^@apso/crud-request$': `${PKGS}/crud-request/src/index.ts`,
    '^@apso/crud-typeorm$': `${PKGS}/crud-typeorm/src/index.ts`,
    '^@apso/postgrest-request$': `${PKGS}/postgrest-request/src/index.ts`,
    // test/sdk.spec.ts skips until the SDK's entity()/get() speak PostgREST (its own PR).
    '^@apso/sdk$': `${PKGS}/sdk/src/index.ts`,
    // @apso/mcp joins the repo in its own PR; test/mcp.spec.ts skips until then.
    '^@apso/mcp$': `${PKGS}/mcp/src/index.ts`,
    '^@modelcontextprotocol/sdk/(.*)$': `${nm('@modelcontextprotocol/sdk')}/dist/cjs/$1`,
    '^typeorm$': nm('typeorm'),
    '^@nestjs/platform-express$': nm('@nestjs/platform-express'),
    '^@nestjs/common$': nm('@nestjs/common'),
    '^@nestjs/core$': nm('@nestjs/core'),
    '^@nestjs/typeorm$': nm('@nestjs/typeorm'),
    '^@nestjs/swagger$': nm('@nestjs/swagger'),
    '^@nestjs/testing$': nm('@nestjs/testing'),
    '^rxjs$': nm('rxjs'),
    '^rxjs/(.*)$': `${nm('rxjs')}/$1`,
    '^class-transformer$': nm('class-transformer'),
    '^class-validator$': nm('class-validator'),
    '^reflect-metadata$': nm('reflect-metadata'),
  },
};
