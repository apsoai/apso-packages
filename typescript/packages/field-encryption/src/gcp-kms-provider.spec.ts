const encrypt = jest.fn();
const decrypt = jest.fn();
const KeyManagementServiceClient = jest.fn().mockImplementation(() => ({ encrypt, decrypt }));

jest.mock('@google-cloud/kms', () => ({ KeyManagementServiceClient }), { virtual: true });

import { randomBytes } from 'crypto';
import { GcpKmsProvider } from './gcp-kms-provider';
import { FieldEncryptionError } from './errors';

async function expectReject(p: Promise<unknown>, text: string): Promise<FieldEncryptionError> {
  let caught: unknown;
  try {
    await p;
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(FieldEncryptionError);
  expect((caught as Error).message).toContain(text);
  return caught as FieldEncryptionError;
}

const KEY_NAME = 'projects/p/locations/global/keyRings/r/cryptoKeys/k';

beforeEach(() => {
  encrypt.mockReset();
  decrypt.mockReset();
  KeyManagementServiceClient.mockClear();
});

describe('GcpKmsProvider', () => {
  it('[101.2] wraps and unwraps a data key through the GCP KMS provider', async () => {
    const tenantA = randomBytes(32);
    const ciphertext = randomBytes(64);
    encrypt.mockResolvedValueOnce([{ ciphertext }]);
    const provider = new GcpKmsProvider({ keyName: KEY_NAME });

    const wrapped = await provider.wrapKey(tenantA);
    const encReq = encrypt.mock.calls[0][0];
    expect(encReq.name).toBe(KEY_NAME);
    expect(Buffer.from(encReq.plaintext).equals(tenantA)).toBe(true);
    expect(wrapped).toBe('gcpkms1:' + ciphertext.toString('base64url'));
    expect(wrapped).not.toContain('=');

    decrypt.mockResolvedValueOnce([{ plaintext: new Uint8Array(tenantA) }]);
    const unwrapped = await provider.unwrapKey(wrapped);
    const decReq = decrypt.mock.calls[0][0];
    expect(decReq.name).toBe(KEY_NAME);
    expect(Buffer.from(decReq.ciphertext).equals(ciphertext)).toBe(true);
    expect(Buffer.isBuffer(unwrapped)).toBe(true);
    expect(unwrapped.equals(tenantA)).toBe(true);
  });

  it('[101.5] surfaces the KMS error when unwrap is denied (GCP)', async () => {
    const provider = new GcpKmsProvider({ keyName: KEY_NAME });
    const denied = Object.assign(new Error('7 PERMISSION_DENIED: Permission secret-detail denied'), { code: 7 });
    decrypt.mockRejectedValueOnce(denied);
    const err = await expectReject(provider.unwrapKey('gcpkms1:AAAA'), 'GCP KMS unwrap failed: PERMISSION_DENIED');
    expect((err as { cause?: unknown }).cause).toBe(denied);
    expect(err.message).not.toContain('secret-detail');

    for (const rejection of [null, 'x', Object.assign(new Error('m'), { code: 99 }), new Error('no code')]) {
      decrypt.mockRejectedValueOnce(rejection);
      await expectReject(provider.unwrapKey('gcpkms1:AAAA'), 'GCP KMS unwrap failed: UNKNOWN');
    }
  });

  it('[101.8] rejects a wrapped key of another format without a KMS call (GCP)', async () => {
    const provider = new GcpKmsProvider({ keyName: KEY_NAME });
    await expectReject(provider.unwrapKey('awskms1:AAAA'), 'unknown wrapped key format');
    await expectReject(provider.unwrapKey('gcpkms1:'), 'malformed wrapped key');
    await expectReject(provider.unwrapKey('gcpkms1:AA+/'), 'malformed wrapped key');
    await expectReject(provider.wrapKey(randomBytes(16)), 'data key must be 32 bytes');
    await expectReject(provider.wrapKey('a'.repeat(32) as unknown as Buffer), 'data key must be 32 bytes');
    expect(encrypt).not.toHaveBeenCalled();
    expect(decrypt).not.toHaveBeenCalled();
  });

  it('[101.11] rejects an empty KMS response (GCP)', async () => {
    const provider = new GcpKmsProvider({ keyName: KEY_NAME });
    encrypt.mockResolvedValueOnce([{ ciphertext: Buffer.alloc(0) }]);
    await expectReject(provider.wrapKey(randomBytes(32)), 'GCP KMS wrap failed: empty ciphertext');
    encrypt.mockResolvedValueOnce([{}]);
    await expectReject(provider.wrapKey(randomBytes(32)), 'GCP KMS wrap failed: empty ciphertext');
    decrypt.mockResolvedValueOnce([{ plaintext: randomBytes(16) }]);
    await expectReject(provider.unwrapKey('gcpkms1:AAAA'), 'GCP KMS unwrap failed: data key must be 32 bytes');
    decrypt.mockResolvedValueOnce([{}]);
    await expectReject(provider.unwrapKey('gcpkms1:AAAA'), 'GCP KMS unwrap failed: data key must be 32 bytes');
  });
});
