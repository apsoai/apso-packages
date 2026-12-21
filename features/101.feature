@issue-101
Feature: AWS KMS and GCP KMS providers in @apso/field-encryption
  As a developer who stores PII or PHI in an Apso service
  I want KmsProvider implementations for AWS KMS and GCP KMS and a factory that selects one from configuration
  So that a service wraps its per-tenant data keys with a cloud master key and installs only the SDK of its own cloud

  @api @smoke @positive
  Scenario: [101.1] Wrap and unwrap a data key through the AWS KMS provider
    Given a mocked "@aws-sdk/client-kms" module whose KMSClient returns a fixed CiphertextBlob for EncryptCommand
    And data key "tenantA" is 32 random bytes
    When AwsKmsProvider with key id "alias/apso-test" wraps data key "tenantA"
    Then the EncryptCommand input has KeyId "alias/apso-test" and Plaintext equal to data key "tenantA"
    And the wrapped key is "awskms1:" followed by the unpadded base64url of the CiphertextBlob
    When AwsKmsProvider unwraps the wrapped key and the mocked DecryptCommand returns data key "tenantA" as Plaintext
    Then the DecryptCommand input has KeyId "alias/apso-test" and the CiphertextBlob bytes
    And the result is a Buffer equal to data key "tenantA"

  @api @smoke @positive
  Scenario: [101.2] Wrap and unwrap a data key through the GCP KMS provider
    Given a mocked "@google-cloud/kms" module whose KeyManagementServiceClient encrypt returns a fixed ciphertext
    And data key "tenantA" is 32 random bytes
    When GcpKmsProvider with key name "projects/p/locations/global/keyRings/r/cryptoKeys/k" wraps data key "tenantA"
    Then the encrypt request has name "projects/p/locations/global/keyRings/r/cryptoKeys/k" and plaintext equal to data key "tenantA"
    And the wrapped key is "gcpkms1:" followed by the unpadded base64url of the ciphertext
    When GcpKmsProvider unwraps the wrapped key and the mocked decrypt returns data key "tenantA" as plaintext
    Then the decrypt request has the same name and the ciphertext bytes
    And the result is a Buffer equal to data key "tenantA"

  @api @critical @positive
  Scenario: [101.3] Select the provider from FIELD_ENCRYPTION_KMS_PROVIDER
    Given mocked "@aws-sdk/client-kms" and "@google-cloud/kms" modules
    When createKmsProvider runs with env FIELD_ENCRYPTION_KMS_PROVIDER "aws", FIELD_ENCRYPTION_AWS_KMS_KEY_ID "alias/apso-test" and AWS_REGION "us-east-1"
    Then the result is an AwsKmsProvider
    And the mocked KMSClient was constructed with region "us-east-1"
    When createKmsProvider runs with env FIELD_ENCRYPTION_KMS_PROVIDER "gcp" and FIELD_ENCRYPTION_GCP_KMS_KEY_NAME "projects/p/locations/global/keyRings/r/cryptoKeys/k"
    Then the result is a GcpKmsProvider
    When createKmsProvider runs with env FIELD_ENCRYPTION_KMS_PROVIDER "local", NODE_ENV "development" and a valid FIELD_ENCRYPTION_LOCAL_KEY
    Then the result is a LocalDevKmsProvider

  @api @critical @negative
  Scenario: [101.4] Report a clear error when the chosen provider's SDK is not installed
    Given "@aws-sdk/client-kms" and "@google-cloud/kms" throw MODULE_NOT_FOUND when required
    When createKmsProvider runs with env FIELD_ENCRYPTION_KMS_PROVIDER "aws" and FIELD_ENCRYPTION_AWS_KMS_KEY_ID "alias/apso-test"
    Then it throws a FieldEncryptionError containing "npm install @aws-sdk/client-kms"
    When createKmsProvider runs with env FIELD_ENCRYPTION_KMS_PROVIDER "gcp" and FIELD_ENCRYPTION_GCP_KMS_KEY_NAME "projects/p/locations/global/keyRings/r/cryptoKeys/k"
    Then it throws a FieldEncryptionError containing "npm install @google-cloud/kms"

  @api @regression @negative
  Scenario: [101.10] Report a broken SDK apart from a missing SDK
    Given "@aws-sdk/client-kms" throws a TypeError with the message "boom" when required
    When createKmsProvider runs with env FIELD_ENCRYPTION_KMS_PROVIDER "aws" and FIELD_ENCRYPTION_AWS_KMS_KEY_ID "alias/apso-test"
    Then it throws a FieldEncryptionError containing "failed to load '@aws-sdk/client-kms'"
    And the error message does not contain "npm install"
    And the error "cause" is the TypeError

  @api @critical @negative @security
  Scenario: [101.5] Surface the KMS error when unwrap is denied
    Given a mocked AWS KMSClient whose DecryptCommand rejects with an error named "AccessDeniedException"
    When AwsKmsProvider unwraps "awskms1:AAAA"
    Then it rejects with a FieldEncryptionError containing "AWS KMS unwrap failed: AccessDeniedException"
    And the error "cause" is the AccessDeniedException error
    And the error message does not contain the text of the AccessDeniedException message
    Given a mocked GCP KeyManagementServiceClient whose decrypt rejects with an error with code 7
    When GcpKmsProvider unwraps "gcpkms1:AAAA"
    Then it rejects with a FieldEncryptionError containing "GCP KMS unwrap failed: PERMISSION_DENIED"
    And the error "cause" is the code 7 error
    Given a mocked AWS KMSClient whose DecryptCommand rejects with null, with the string "x" or with an error named "Bad name: 123-45-6789"
    When AwsKmsProvider unwraps "awskms1:AAAA"
    Then each call rejects with a FieldEncryptionError containing "AWS KMS unwrap failed: UNKNOWN"

  @api @regression @negative
  Scenario: [101.6] Reject an unknown provider name
    When createKmsProvider runs with env FIELD_ENCRYPTION_KMS_PROVIDER "vault"
    Then it throws a FieldEncryptionError containing 'unknown KMS provider "vault"'
    And the error message contains "aws, gcp, local"
    When createKmsProvider runs with env FIELD_ENCRYPTION_KMS_PROVIDER "toString", "constructor" or "__proto__"
    Then each call throws a FieldEncryptionError containing "unknown KMS provider"
    When createKmsProvider runs with env FIELD_ENCRYPTION_KMS_PROVIDER unset
    Then it throws a FieldEncryptionError containing "FIELD_ENCRYPTION_KMS_PROVIDER"

  @api @regression @negative
  Scenario: [101.7] Reject a provider configuration without a key
    Given mocked "@aws-sdk/client-kms" and "@google-cloud/kms" modules
    When createKmsProvider runs with env FIELD_ENCRYPTION_KMS_PROVIDER "aws" and FIELD_ENCRYPTION_AWS_KMS_KEY_ID unset
    Then it throws a FieldEncryptionError containing "FIELD_ENCRYPTION_AWS_KMS_KEY_ID"
    When createKmsProvider runs with env FIELD_ENCRYPTION_KMS_PROVIDER "gcp" and FIELD_ENCRYPTION_GCP_KMS_KEY_NAME unset
    Then it throws a FieldEncryptionError containing "FIELD_ENCRYPTION_GCP_KMS_KEY_NAME"

  @api @regression @edge-case
  Scenario: [101.8] Reject a wrapped key of another format without a KMS call
    Given a mocked AWS KMSClient and a mocked GCP KeyManagementServiceClient
    When AwsKmsProvider unwraps "gcpkms1:AAAA" or "ldk1:AAAA:AAAA:AAAA"
    Then it rejects with a FieldEncryptionError containing "unknown wrapped key format"
    When GcpKmsProvider unwraps "awskms1:AAAA"
    Then it rejects with a FieldEncryptionError containing "unknown wrapped key format"
    When AwsKmsProvider unwraps "awskms1:" or "awskms1:AA+/"
    Then it rejects with a FieldEncryptionError containing "malformed wrapped key"
    And the mocked clients received no call
    When AwsKmsProvider or GcpKmsProvider wraps a 16-byte data key or a 32-character string
    Then each call rejects with a FieldEncryptionError containing "data key must be 32 bytes"
    And the mocked clients received no call

  @api @regression @positive
  Scenario: [101.9] Load the cloud SDKs only when a provider is constructed
    Given typescript/packages/field-encryption/package.json
    Then its "peerDependencies" has exactly "@aws-sdk/client-kms" and "@google-cloud/kms"
    And its "peerDependenciesMeta" marks each of the 2 packages "optional": true
    And it has no "dependencies" and no "optionalDependencies"
    Given "@aws-sdk/client-kms" and "@google-cloud/kms" throw MODULE_NOT_FOUND when required
    When src/index.ts is imported
    Then the import does not throw
    And src/index.ts exports AwsKmsProvider, GcpKmsProvider and createKmsProvider

  @api @regression @edge-case
  Scenario: [101.11] Reject an empty KMS response
    Given a mocked AWS KMSClient whose EncryptCommand returns no CiphertextBlob
    When AwsKmsProvider wraps a 32-byte data key
    Then it rejects with a FieldEncryptionError containing "AWS KMS wrap failed: empty ciphertext"
    Given a mocked AWS KMSClient whose DecryptCommand returns a 16-byte Plaintext or no Plaintext
    When AwsKmsProvider unwraps "awskms1:AAAA"
    Then each call rejects with a FieldEncryptionError containing "AWS KMS unwrap failed: data key must be 32 bytes"
    Given a mocked GCP client whose encrypt returns an empty ciphertext and whose decrypt returns a 16-byte plaintext
    When GcpKmsProvider wraps a 32-byte data key
    Then it rejects with a FieldEncryptionError containing "GCP KMS wrap failed: empty ciphertext"
    When GcpKmsProvider unwraps "gcpkms1:AAAA"
    Then it rejects with a FieldEncryptionError containing "GCP KMS unwrap failed: data key must be 32 bytes"
