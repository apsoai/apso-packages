import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';
import { FieldEncryptionError } from './errors';
import { KmsProvider } from './kms-provider';
import { assertKey, decodeBase64url, IV_LENGTH, TAG_LENGTH } from './validation';

const FORMAT = 'ldk1';
const ALGORITHM = 'aes-256-gcm';
const ENV_KEY = 'FIELD_ENCRYPTION_LOCAL_KEY';

export interface LocalDevKmsProviderOptions {
  env?: NodeJS.ProcessEnv;
}

/**
 * A KmsProvider for local development and tests only. It wraps data keys with
 * the master key in FIELD_ENCRYPTION_LOCAL_KEY (standard base64 of 32 bytes).
 * It refuses to start when NODE_ENV is "production".
 */
export class LocalDevKmsProvider implements KmsProvider {
  private readonly masterKey: Buffer;

  constructor(options: LocalDevKmsProviderOptions = {}) {
    const env = options.env ?? process.env;
    if (env.NODE_ENV === 'production') {
      throw new FieldEncryptionError('LocalDevKmsProvider must not run in production');
    }
    const raw = env[ENV_KEY];
    const decoded = typeof raw === 'string' ? Buffer.from(raw, 'base64') : undefined;
    if (!decoded || decoded.toString('base64') !== raw || decoded.length !== 32) {
      throw new FieldEncryptionError(`${ENV_KEY} must be the base64 of 32 bytes`);
    }
    this.masterKey = decoded;
  }

  async wrapKey(dataKey: Buffer): Promise<string> {
    assertKey(dataKey, 'data key');
    const iv = randomBytes(IV_LENGTH);
    const cipher = createCipheriv(ALGORITHM, this.masterKey, iv, { authTagLength: TAG_LENGTH });
    cipher.setAAD(Buffer.from(FORMAT, 'utf8'));
    const ciphertext = Buffer.concat([cipher.update(dataKey), cipher.final()]);
    const tag = cipher.getAuthTag();
    return [FORMAT, iv.toString('base64url'), ciphertext.toString('base64url'), tag.toString('base64url')].join(':');
  }

  async unwrapKey(wrappedKey: string): Promise<Buffer> {
    const parts = typeof wrappedKey === 'string' ? wrappedKey.split(':') : [];
    if (parts.length !== 4 || parts[0] !== FORMAT) {
      throw new FieldEncryptionError('unknown wrapped key format');
    }
    const iv = decodeBase64url(parts[1], IV_LENGTH);
    const ciphertext = decodeBase64url(parts[2]);
    const tag = decodeBase64url(parts[3], TAG_LENGTH);
    if (!iv || !ciphertext || !tag) {
      throw new FieldEncryptionError('malformed wrapped key');
    }
    try {
      const decipher = createDecipheriv(ALGORITHM, this.masterKey, iv, { authTagLength: TAG_LENGTH });
      decipher.setAAD(Buffer.from(FORMAT, 'utf8'));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {
      throw new FieldEncryptionError('authentication failed');
    }
  }
}
