import { FieldEncryptionError } from './errors';

/**
 * Loads an optional peer SDK with require() at call time, so a service installs
 * only the SDK of the provider it uses. Same pattern as
 * domain-events/src/destinations/sqs.destination.ts load().
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function loadOptional(pkg: string, provider: string): any {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
    return require(pkg);
  } catch (err) {
    if (isMissingModule(err, pkg)) {
      throw new FieldEncryptionError(
        `FIELD_ENCRYPTION_KMS_PROVIDER=${provider} requires '${pkg}'; run npm install ${pkg}`,
        err,
      );
    }
    throw new FieldEncryptionError(`failed to load '${pkg}'`, err);
  }
}

function isMissingModule(err: unknown, pkg: string): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const { code, message } = err as { code?: unknown; message?: unknown };
  return code === 'MODULE_NOT_FOUND' && typeof message === 'string' && message.includes(`'${pkg}'`);
}
