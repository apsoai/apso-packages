/**
 * The only error type this package throws. A message never holds a
 * plaintext, a key, a ciphertext or the text of a Node crypto error.
 * `cause` keeps the underlying error (for example a KMS SDK error) for logs
 * and debuggers; its text is never copied into the message.
 */
export class FieldEncryptionError extends Error {
  cause?: unknown;

  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = 'FieldEncryptionError';
    if (cause !== undefined) this.cause = cause;
    Object.setPrototypeOf(this, FieldEncryptionError.prototype);
  }
}
