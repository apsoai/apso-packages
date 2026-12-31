const path = require('path');

// Resolve @apso/sdk from its source, so the tests pass with or without a prior build.
const SDK = path.resolve(__dirname, '../sdk/src/index.ts');

/** @type {import('ts-jest').JestConfigWithTsJest} */
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  rootDir: 'src',
  testMatch: ['**/*.spec.ts', '**/*.test.ts'],
  setupFiles: ['reflect-metadata'],
  moduleNameMapper: { '^@apso/sdk$': SDK },
  transform: {
    '^.+\\.ts$': [
      'ts-jest',
      {
        tsconfig: {
          experimentalDecorators: true,
          emitDecoratorMetadata: true,
          types: ['node', 'jest', 'reflect-metadata'],
          paths: { '@apso/sdk': [SDK] },
        },
        // The SDK is type-checked by its own tsconfig (it needs the DOM lib).
        diagnostics: { exclude: ['**/packages/sdk/**'] },
      },
    ],
  },
};
