import { AwsKmsProvider } from './aws-kms-provider';
import { FieldEncryptionError } from './errors';
import { GcpKmsProvider } from './gcp-kms-provider';
import { KmsProvider } from './kms-provider';
import { LocalDevKmsProvider } from './local-dev-kms-provider';

export interface CreateKmsProviderOptions {
  env?: NodeJS.ProcessEnv;
}

const VALID = 'aws, gcp, local';

const PROVIDERS: Record<string, (env: NodeJS.ProcessEnv) => KmsProvider> = {
  aws: (env) =>
    new AwsKmsProvider({ keyId: requireEnv(env, 'FIELD_ENCRYPTION_AWS_KMS_KEY_ID'), region: env.AWS_REGION }),
  gcp: (env) => new GcpKmsProvider({ keyName: requireEnv(env, 'FIELD_ENCRYPTION_GCP_KMS_KEY_NAME') }),
  local: (env) => new LocalDevKmsProvider({ env }),
};

/**
 * Makes the KmsProvider that FIELD_ENCRYPTION_KMS_PROVIDER names: aws, gcp or local.
 * The key variable is checked before the provider loads its SDK.
 */
export function createKmsProvider(options: CreateKmsProviderOptions = {}): KmsProvider {
  const env = options.env ?? process.env;
  const name = env.FIELD_ENCRYPTION_KMS_PROVIDER;
  if (!name) {
    throw new FieldEncryptionError(`FIELD_ENCRYPTION_KMS_PROVIDER must be one of ${VALID}`);
  }
  if (!Object.prototype.hasOwnProperty.call(PROVIDERS, name)) {
    throw new FieldEncryptionError(`unknown KMS provider "${name}"; valid values: ${VALID}`);
  }
  return PROVIDERS[name](env);
}

function requireEnv(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key];
  if (!value) {
    throw new FieldEncryptionError(`${key} must be set when FIELD_ENCRYPTION_KMS_PROVIDER is ${env.FIELD_ENCRYPTION_KMS_PROVIDER}`);
  }
  return value;
}
