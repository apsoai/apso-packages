// Simulate a service that did not install the optional KMS SDKs. A throwing
// jest.mock factory makes require(pkg) throw as Node does when the module is
// absent. Same pattern as domain-events/src/destinations/lazy-deps.spec.ts.

const moduleNotFound = (name: string) => {
  const err = new Error(`Cannot find module '${name}'`) as Error & { code?: string };
  err.code = 'MODULE_NOT_FOUND';
  throw err;
};

jest.mock('@aws-sdk/client-kms', () => moduleNotFound('@aws-sdk/client-kms'), { virtual: true });
jest.mock('@google-cloud/kms', () => moduleNotFound('@google-cloud/kms'), { virtual: true });

import { readFileSync } from 'fs';
import { join } from 'path';
import { createKmsProvider } from './kms-provider-factory';
import { FieldEncryptionError } from './errors';

function expectThrow(fn: () => unknown, text: string): FieldEncryptionError {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(FieldEncryptionError);
  expect((caught as Error).message).toContain(text);
  return caught as FieldEncryptionError;
}


const KEY_NAME = 'projects/p/locations/global/keyRings/r/cryptoKeys/k';

describe('optional KMS SDKs', () => {
  it("[101.4] reports a clear error when the chosen provider's SDK is not installed", () => {
    expectThrow(
      () =>
        createKmsProvider({
          env: { FIELD_ENCRYPTION_KMS_PROVIDER: 'aws', FIELD_ENCRYPTION_AWS_KMS_KEY_ID: 'alias/apso-test' },
        }),
      'npm install @aws-sdk/client-kms',
    );
    expectThrow(
      () =>
        createKmsProvider({
          env: { FIELD_ENCRYPTION_KMS_PROVIDER: 'gcp', FIELD_ENCRYPTION_GCP_KMS_KEY_NAME: KEY_NAME },
        }),
      'npm install @google-cloud/kms',
    );
  });

  it('[101.10] reports a broken SDK apart from a missing SDK', () => {
    const boom = new TypeError('boom');
    let caught: unknown;
    jest.isolateModules(() => {
      jest.doMock(
        '@aws-sdk/client-kms',
        () => {
          throw boom;
        },
        { virtual: true },
      );
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const isolated = require('./kms-provider-factory') as typeof import('./kms-provider-factory');
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const errors = require('./errors') as typeof import('./errors');
      try {
        isolated.createKmsProvider({
          env: { FIELD_ENCRYPTION_KMS_PROVIDER: 'aws', FIELD_ENCRYPTION_AWS_KMS_KEY_ID: 'alias/apso-test' },
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(errors.FieldEncryptionError);
    });
    const err = caught as Error & { cause?: unknown };
    expect(err.message).toContain("failed to load '@aws-sdk/client-kms'");
    expect(err.message).not.toContain('npm install');
    expect(err.message).not.toContain('boom');
    expect(err.cause).toBe(boom);
  });

  it('[101.9] loads the cloud SDKs only when a provider is constructed', () => {
    const pkg = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8'));
    const optionalPeers = ['@aws-sdk/client-kms', '@google-cloud/kms', '@nestjs/common', 'typeorm'];
    expect(Object.keys(pkg.peerDependencies ?? {}).sort()).toEqual(optionalPeers);
    expect(Object.keys(pkg.peerDependenciesMeta ?? {}).sort()).toEqual(optionalPeers);
    for (const name of optionalPeers) {
      expect(pkg.peerDependenciesMeta[name]).toEqual({ optional: true });
    }
    expect(pkg.dependencies).toBeUndefined();
    expect(pkg.optionalDependencies).toBeUndefined();

    let api: Record<string, unknown> = {};
    expect(() => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      api = require('./index');
    }).not.toThrow();
    for (const name of ['AwsKmsProvider', 'GcpKmsProvider', 'createKmsProvider']) {
      expect(typeof api[name]).toBe('function');
    }
    expect(FieldEncryptionError).toBeDefined();
  });
});
