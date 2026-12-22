const KMSClient = jest.fn().mockImplementation(() => ({ send: jest.fn() }));
const KeyManagementServiceClient = jest.fn().mockImplementation(() => ({ encrypt: jest.fn(), decrypt: jest.fn() }));

jest.mock(
  '@aws-sdk/client-kms',
  () => ({ KMSClient, EncryptCommand: jest.fn(), DecryptCommand: jest.fn() }),
  { virtual: true },
);
jest.mock('@google-cloud/kms', () => ({ KeyManagementServiceClient }), { virtual: true });

import { randomBytes } from 'crypto';
import { createKmsProvider } from './kms-provider-factory';
import { AwsKmsProvider } from './aws-kms-provider';
import { GcpKmsProvider } from './gcp-kms-provider';
import { LocalDevKmsProvider } from './local-dev-kms-provider';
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

beforeEach(() => {
  KMSClient.mockClear();
  KeyManagementServiceClient.mockClear();
});

describe('createKmsProvider', () => {
  it('[101.3] selects the provider from FIELD_ENCRYPTION_KMS_PROVIDER', () => {
    const aws = createKmsProvider({
      env: {
        FIELD_ENCRYPTION_KMS_PROVIDER: 'aws',
        FIELD_ENCRYPTION_AWS_KMS_KEY_ID: 'alias/apso-test',
        AWS_REGION: 'us-east-1',
      },
    });
    expect(aws).toBeInstanceOf(AwsKmsProvider);
    expect(KMSClient).toHaveBeenCalledTimes(1);
    expect(KMSClient).toHaveBeenCalledWith({ region: 'us-east-1' });

    const gcp = createKmsProvider({
      env: { FIELD_ENCRYPTION_KMS_PROVIDER: 'gcp', FIELD_ENCRYPTION_GCP_KMS_KEY_NAME: KEY_NAME },
    });
    expect(gcp).toBeInstanceOf(GcpKmsProvider);
    expect(KeyManagementServiceClient).toHaveBeenCalledTimes(1);

    const local = createKmsProvider({
      env: {
        FIELD_ENCRYPTION_KMS_PROVIDER: 'local',
        NODE_ENV: 'development',
        FIELD_ENCRYPTION_LOCAL_KEY: randomBytes(32).toString('base64'),
      },
    });
    expect(local).toBeInstanceOf(LocalDevKmsProvider);
  });

  it('[101.6] rejects an unknown provider name', () => {
    const err = expectThrow(
      () => createKmsProvider({ env: { FIELD_ENCRYPTION_KMS_PROVIDER: 'vault' } }),
      'unknown KMS provider "vault"',
    );
    expect(err.message).toContain('aws, gcp, local');
    for (const name of ['toString', 'constructor', '__proto__', 'hasOwnProperty']) {
      expectThrow(() => createKmsProvider({ env: { FIELD_ENCRYPTION_KMS_PROVIDER: name } }), 'unknown KMS provider');
    }
    expectThrow(() => createKmsProvider({ env: {} }), 'FIELD_ENCRYPTION_KMS_PROVIDER');
    expectThrow(() => createKmsProvider({ env: { FIELD_ENCRYPTION_KMS_PROVIDER: '' } }), 'FIELD_ENCRYPTION_KMS_PROVIDER');
  });

  it('[101.7] rejects a provider configuration without a key', () => {
    expectThrow(
      () => createKmsProvider({ env: { FIELD_ENCRYPTION_KMS_PROVIDER: 'aws' } }),
      'FIELD_ENCRYPTION_AWS_KMS_KEY_ID',
    );
    expectThrow(
      () => createKmsProvider({ env: { FIELD_ENCRYPTION_KMS_PROVIDER: 'gcp' } }),
      'FIELD_ENCRYPTION_GCP_KMS_KEY_NAME',
    );
    expect(KMSClient).not.toHaveBeenCalled();
    expect(KeyManagementServiceClient).not.toHaveBeenCalled();
  });
});
