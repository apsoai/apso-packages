import { createHmac } from 'crypto';
import { assertKey, assertKeyVersion, assertString } from './validation';

/**
 * Returns `b1:<keyVersion>:<hmac>`, where `<hmac>` is HMAC-SHA-256 of the
 * exact UTF-8 value with the index key, as 64 lowercase hex characters.
 * The value is not normalized.
 */
export function blindIndex(value: string, indexKey: Buffer, keyVersion: number): string {
  assertKey(indexKey, 'index key');
  assertKeyVersion(keyVersion);
  assertString(value, 'value');
  const hmac = createHmac('sha256', indexKey).update(value, 'utf8').digest('hex');
  return `b1:${keyVersion}:${hmac}`;
}
