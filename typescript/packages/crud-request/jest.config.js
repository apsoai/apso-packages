const path = require('path');

// Resolve the local @apso/* packages from their source, so the tests pass
// with or without a prior build (apsoai/apso-packages#112).
const PKGS = path.resolve(__dirname, '..');
const LOCAL = ['crud-core', 'crud-request', 'crud-typeorm', 'postgrest-request'];
const moduleNameMapper = {};
const paths = {};
for (const name of LOCAL) {
  const src = path.join(PKGS, name, 'src', 'index.ts');
  moduleNameMapper[`^@apso/${name}$`] = src;
  paths[`@apso/${name}`] = [src];
}

/** @type {import('ts-jest').JestConfigWithTsJest} */
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  rootDir: 'src',
  testMatch: ['**/*.spec.ts', '**/*.test.ts'],
  setupFiles: ['reflect-metadata'],
  moduleNameMapper,
  transform: {
    '^.+\\.ts$': [
      'ts-jest',
      {
        tsconfig: {
          experimentalDecorators: true,
          emitDecoratorMetadata: true,
          types: ['node', 'jest', 'reflect-metadata'],
          paths,
        },
      },
    ],
  },
};
