import { FieldEncryptionError } from './errors';
import { KmsProvider } from './kms-provider';
import { formatWrappedKey, isNonEmptyBytes, parseWrappedKey, toDataKey } from './kms-wrapped-key';
import { loadOptional } from './lazy-require';
import { assertKey } from './validation';

const FORMAT = 'gcpkms1';
const SDK = '@google-cloud/kms';

/** gRPC status codes 0 to 16 by number. */
const GRPC_STATUS: readonly string[] = [
  'OK',
  'CANCELLED',
  'UNKNOWN',
  'INVALID_ARGUMENT',
  'DEADLINE_EXCEEDED',
  'NOT_FOUND',
  'ALREADY_EXISTS',
  'PERMISSION_DENIED',
  'RESOURCE_EXHAUSTED',
  'FAILED_PRECONDITION',
  'ABORTED',
  'OUT_OF_RANGE',
  'UNIMPLEMENTED',
  'INTERNAL',
  'UNAVAILABLE',
  'DATA_LOSS',
  'UNAUTHENTICATED',
];

export interface GcpKmsProviderOptions {
  /** The crypto key resource name: projects/<p>/locations/<l>/keyRings/<r>/cryptoKeys/<k>. */
  keyName: string;
}

/**
 * A KmsProvider that wraps data keys with a Google Cloud KMS key. It loads
 * '@google-cloud/kms' when it is constructed, so the SDK is an optional peer.
 * The client uses Application Default Credentials.
 * A wrapped key has the format `gcpkms1:<base64url of ciphertext>`.
 */
export class GcpKmsProvider implements KmsProvider {
  private readonly keyName: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly client: any;

  constructor(options: GcpKmsProviderOptions) {
    this.keyName = options.keyName;
    const sdk = loadOptional(SDK, 'gcp');
    this.client = new sdk.KeyManagementServiceClient();
  }

  async wrapKey(dataKey: Buffer): Promise<string> {
    assertKey(dataKey, 'data key');
    let result: unknown;
    try {
      result = await this.client.encrypt({ name: this.keyName, plaintext: dataKey });
    } catch (err) {
      throw new FieldEncryptionError(`GCP KMS wrap failed: ${statusName(err)}`, err);
    }
    const ciphertext = firstResponse(result)?.ciphertext;
    if (!isNonEmptyBytes(ciphertext)) {
      throw new FieldEncryptionError('GCP KMS wrap failed: empty ciphertext');
    }
    return formatWrappedKey(FORMAT, ciphertext);
  }

  async unwrapKey(wrappedKey: string): Promise<Buffer> {
    const ciphertext = parseWrappedKey(FORMAT, wrappedKey);
    let result: unknown;
    try {
      result = await this.client.decrypt({ name: this.keyName, ciphertext });
    } catch (err) {
      throw new FieldEncryptionError(`GCP KMS unwrap failed: ${statusName(err)}`, err);
    }
    return toDataKey(firstResponse(result)?.plaintext, 'GCP KMS unwrap failed');
  }
}

/** The Node client resolves [response, request, rawResponse]. */
function firstResponse(result: unknown): { ciphertext?: unknown; plaintext?: unknown } | undefined {
  const response = Array.isArray(result) ? result[0] : undefined;
  return typeof response === 'object' && response !== null ? response : undefined;
}

/** The gRPC status name of the error code, else UNKNOWN. Never the message text. */
function statusName(err: unknown): string {
  if (typeof err !== 'object' || err === null) return 'UNKNOWN';
  const code = (err as { code?: unknown }).code;
  return typeof code === 'number' && Number.isInteger(code) && code >= 0 && code < GRPC_STATUS.length
    ? GRPC_STATUS[code]
    : 'UNKNOWN';
}
