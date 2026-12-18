/**
 * The only error type this package throws. A message never holds a
 * plaintext, a key, a ciphertext or the text of a Node crypto error.
 */
export class FieldEncryptionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FieldEncryptionError';
    Object.setPrototypeOf(this, FieldEncryptionError.prototype);
  }
}
