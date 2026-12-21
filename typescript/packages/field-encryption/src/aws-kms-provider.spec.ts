const send = jest.fn();
const KMSClient = jest.fn().mockImplementation(() => ({ send }));

class EncryptCommand {
  readonly kind = 'encrypt';
  constructor(readonly input: Record<string, unknown>) {}
}
class DecryptCommand {
  readonly kind = 'decrypt';
  constructor(readonly input: Record<string, unknown>) {}
}

jest.mock('@aws-sdk/client-kms', () => ({ KMSClient, EncryptCommand, DecryptCommand }), { virtual: true });

import { randomBytes } from 'crypto';
import { AwsKmsProvider } from './aws-kms-provider';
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

beforeEach(() => {
  send.mockReset();
  KMSClient.mockClear();
});

describe('AwsKmsProvider', () => {
  it('[101.1] wraps and unwraps a data key through the AWS KMS provider', async () => {
    const tenantA = randomBytes(32);
    const blob = new Uint8Array(randomBytes(48));
    send.mockResolvedValueOnce({ CiphertextBlob: blob });
    const provider = new AwsKmsProvider({ keyId: 'alias/apso-test' });

    const wrapped = await provider.wrapKey(tenantA);
    const encrypt = send.mock.calls[0][0];
    expect(encrypt).toBeInstanceOf(EncryptCommand);
    expect(encrypt.input.KeyId).toBe('alias/apso-test');
    expect(Buffer.from(encrypt.input.Plaintext).equals(tenantA)).toBe(true);
    expect(wrapped).toBe('awskms1:' + Buffer.from(blob).toString('base64url'));
    expect(wrapped).not.toContain('=');

    send.mockResolvedValueOnce({ Plaintext: new Uint8Array(tenantA) });
    const unwrapped = await provider.unwrapKey(wrapped);
    const decrypt = send.mock.calls[1][0];
    expect(decrypt).toBeInstanceOf(DecryptCommand);
    expect(decrypt.input.KeyId).toBe('alias/apso-test');
    expect(Buffer.from(decrypt.input.CiphertextBlob).equals(Buffer.from(blob))).toBe(true);
    expect(Buffer.isBuffer(unwrapped)).toBe(true);
    expect(unwrapped.equals(tenantA)).toBe(true);
  });

  it('[101.5] surfaces the KMS error when unwrap is denied (AWS)', async () => {
    const provider = new AwsKmsProvider({ keyId: 'alias/apso-test' });
    const denied = Object.assign(new Error('User arn:aws:iam::123:user/x is not authorized secret-detail'), {
      name: 'AccessDeniedException',
    });
    send.mockRejectedValueOnce(denied);
    const err = await expectReject(provider.unwrapKey('awskms1:AAAA'), 'AWS KMS unwrap failed: AccessDeniedException');
    expect((err as { cause?: unknown }).cause).toBe(denied);
    expect(err.message).not.toContain(denied.message);
    expect(err.message).not.toContain('secret-detail');

    for (const rejection of [null, 'x', Object.assign(new Error('m'), { name: 'Bad name: 123-45-6789' })]) {
      send.mockRejectedValueOnce(rejection);
      const e = await expectReject(provider.unwrapKey('awskms1:AAAA'), 'AWS KMS unwrap failed: UNKNOWN');
      expect(e.message).not.toContain('123-45-6789');
    }
  });

  it('[101.8] rejects a wrapped key of another format without a KMS call (AWS)', async () => {
    const provider = new AwsKmsProvider({ keyId: 'alias/apso-test' });
    await expectReject(provider.unwrapKey('gcpkms1:AAAA'), 'unknown wrapped key format');
    await expectReject(provider.unwrapKey('ldk1:AAAA:AAAA:AAAA'), 'unknown wrapped key format');
    await expectReject(provider.unwrapKey('awskms1:'), 'malformed wrapped key');
    await expectReject(provider.unwrapKey('awskms1:AA+/'), 'malformed wrapped key');
    await expectReject(provider.wrapKey(randomBytes(16)), 'data key must be 32 bytes');
    await expectReject(provider.wrapKey('a'.repeat(32) as unknown as Buffer), 'data key must be 32 bytes');
    expect(send).not.toHaveBeenCalled();
  });

  it('[101.11] rejects an empty KMS response (AWS)', async () => {
    const provider = new AwsKmsProvider({ keyId: 'alias/apso-test' });
    send.mockResolvedValueOnce({});
    await expectReject(provider.wrapKey(randomBytes(32)), 'AWS KMS wrap failed: empty ciphertext');
    send.mockResolvedValueOnce({ CiphertextBlob: new Uint8Array(0) });
    await expectReject(provider.wrapKey(randomBytes(32)), 'AWS KMS wrap failed: empty ciphertext');
    send.mockResolvedValueOnce({ Plaintext: new Uint8Array(randomBytes(16)) });
    await expectReject(provider.unwrapKey('awskms1:AAAA'), 'AWS KMS unwrap failed: data key must be 32 bytes');
    send.mockResolvedValueOnce({});
    await expectReject(provider.unwrapKey('awskms1:AAAA'), 'AWS KMS unwrap failed: data key must be 32 bytes');
  });
});
