import { FieldEncryptionError } from './errors';
import { KmsProvider } from './kms-provider';
import { formatWrappedKey, isNonEmptyBytes, parseWrappedKey, toDataKey } from './kms-wrapped-key';
import { loadOptional } from './lazy-require';
import { assertKey } from './validation';

const FORMAT = 'awskms1';
const SDK = '@aws-sdk/client-kms';
const SAFE_NAME = /^[A-Za-z]{1,64}$/;

export interface AwsKmsProviderOptions {
  /** A key ID, key ARN, alias name or alias ARN of a symmetric KMS key. */
  keyId: string;
  /** The AWS region. When unset, the SDK uses its default region chain. */
  region?: string;
}

/**
 * A KmsProvider that wraps data keys with an AWS KMS key. It loads
 * '@aws-sdk/client-kms' when it is constructed, so the SDK is an optional peer.
 * A wrapped key has the format `awskms1:<base64url of CiphertextBlob>`.
 */
export class AwsKmsProvider implements KmsProvider {
  private readonly keyId: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly sdk: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly client: any;

  constructor(options: AwsKmsProviderOptions) {
    this.keyId = options.keyId;
    this.sdk = loadOptional(SDK, 'aws');
    this.client = new this.sdk.KMSClient({ region: options.region });
  }

  async wrapKey(dataKey: Buffer): Promise<string> {
    assertKey(dataKey, 'data key');
    let response: { CiphertextBlob?: unknown };
    try {
      response = await this.client.send(new this.sdk.EncryptCommand({ KeyId: this.keyId, Plaintext: dataKey }));
    } catch (err) {
      throw new FieldEncryptionError(`AWS KMS wrap failed: ${errorName(err)}`, err);
    }
    const blob = response?.CiphertextBlob;
    if (!isNonEmptyBytes(blob)) {
      throw new FieldEncryptionError('AWS KMS wrap failed: empty ciphertext');
    }
    return formatWrappedKey(FORMAT, blob);
  }

  async unwrapKey(wrappedKey: string): Promise<Buffer> {
    const ciphertext = parseWrappedKey(FORMAT, wrappedKey);
    let response: { Plaintext?: unknown };
    try {
      response = await this.client.send(
        new this.sdk.DecryptCommand({ KeyId: this.keyId, CiphertextBlob: ciphertext }),
      );
    } catch (err) {
      throw new FieldEncryptionError(`AWS KMS unwrap failed: ${errorName(err)}`, err);
    }
    return toDataKey(response?.Plaintext, 'AWS KMS unwrap failed');
  }
}

/** The AWS error name when it is a plain identifier, else UNKNOWN. Never the message text. */
function errorName(err: unknown): string {
  if (typeof err !== 'object' || err === null) return 'UNKNOWN';
  const name = (err as { name?: unknown }).name;
  return typeof name === 'string' && SAFE_NAME.test(name) ? name : 'UNKNOWN';
}
