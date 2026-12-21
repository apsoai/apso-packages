@issue-100
Feature: Envelope format, blind index and KMS provider interface in @apso/field-encryption
  As a developer who stores PII or PHI in an Apso service
  I want pure functions that encrypt a field, make a blind index and wrap a per-tenant data key
  So that later @apso/field-encryption children can store encrypted fields and still find rows by exact match

  @api @smoke @positive
  Scenario: [100.1] Decrypt a value encrypted with the same data key
    Given data key "tenantA" is 32 random bytes
    When encryptValue runs on "123-45-6789" with data key "tenantA" and key version 3
    Then the result has 5 colon-separated parts
    And part 1 is "v1" and part 2 is "3"
    And the result does not contain "123-45-6789"
    When decryptValue runs on that result with data key "tenantA"
    Then the result is "123-45-6789"

  @api @regression @positive
  Scenario: [100.2] Use a new IV for each encryption of the same value
    Given data key "tenantA" is 32 random bytes
    When encryptValue runs 2 times on "123-45-6789" with data key "tenantA" and key version 1
    Then the 2 results are different
    And part 3 of each result decodes from base64url to 12 bytes
    And part 5 of each result decodes from base64url to 16 bytes

  @api @critical @positive
  Scenario: [100.3] Produce the same blind index for the same value and index key
    Given index key "tenantA" is 32 random bytes
    When blindIndex runs 2 times on "123-45-6789" with index key "tenantA" and key version 2
    Then the 2 results are equal
    And the result matches /^b1:2:[0-9a-f]{64}$/
    And the result is the HMAC-SHA-256 of "123-45-6789" with index key "tenantA" as lowercase hex, after "b1:2:"

  @api @critical @security
  Scenario: [100.4] Produce a different blind index for the same value with another tenant's index key
    Given index key "tenantA" and index key "tenantB" are 2 different sets of 32 random bytes
    When blindIndex runs on "123-45-6789" with index key "tenantA" and key version 1
    And blindIndex runs on "123-45-6789" with index key "tenantB" and key version 1
    Then the 2 results are different

  @api @regression @positive
  Scenario: [100.5] Tell an encrypted envelope from a plaintext string
    Given data key "tenantA" is 32 random bytes
    And envelope "E" is the result of encryptValue on "Jane" with data key "tenantA" and key version 1
    Then isEncrypted on envelope "E" is true
    And isEncrypted on "Jane" is false
    And isEncrypted on "a:b:c:d:e" is false
    And isEncrypted on "v2:1:AAAAAAAAAAAAAAAA:AA:AAAAAAAAAAAAAAAAAAAAAA" is false
    And isEncrypted on "" is false
    And isEncrypted on null is false
    And isEncrypted on envelope "E" with part 2 changed to "01" is false
    And isEncrypted on envelope "E" with part 5 changed to its padded base64 form is false

  @api @critical @negative
  Scenario: [100.6] Reject a ciphertext whose auth tag was changed
    Given data key "tenantA" is 32 random bytes
    And envelope "E" is the result of encryptValue on "Jane" with data key "tenantA" and key version 1
    When part 5 of envelope "E" is changed to a different 16-byte value
    And decryptValue runs on the changed envelope with data key "tenantA"
    Then it throws a FieldEncryptionError containing "authentication failed"
    And the error message does not contain "Jane"

  @api @critical @security
  Scenario: [100.7] Reject an envelope whose key version was changed
    Given data key "tenantA" is 32 random bytes
    And envelope "E" is the result of encryptValue on "Jane" with data key "tenantA" and key version 1
    When part 2 of envelope "E" is changed to "2"
    And decryptValue runs on the changed envelope with data key "tenantA"
    Then it throws a FieldEncryptionError containing "authentication failed"

  @api @critical @negative
  Scenario: [100.8] Reject an envelope with an unknown format prefix
    Given data key "tenantA" is 32 random bytes
    And envelope "E" is the result of encryptValue on "Jane" with data key "tenantA" and key version 1
    When part 1 of envelope "E" is changed to "v2"
    And decryptValue runs on the changed envelope with data key "tenantA"
    Then it throws a FieldEncryptionError containing "unknown envelope format"
    When decryptValue runs on "Jane" with data key "tenantA"
    Then it throws a FieldEncryptionError containing "unknown envelope format"

  @api @critical @security
  Scenario: [100.9] Fail to decrypt the ciphertext of one tenant with the data key of another tenant
    Given data key "tenantA" and data key "tenantB" are 2 different sets of 32 random bytes
    And envelope "E" is the result of encryptValue on "123-45-6789" with data key "tenantA" and key version 1
    When decryptValue runs on envelope "E" with data key "tenantB"
    Then it throws a FieldEncryptionError containing "authentication failed"
    And the error message does not contain "123-45-6789"

  @api @regression @negative
  Scenario: [100.10] Reject a data key that is not 32 bytes and a key version that is not a positive integer
    When encryptValue runs on "Jane" with a 16-byte data key and key version 1
    Then it throws a FieldEncryptionError containing "data key must be 32 bytes"
    When blindIndex runs on "Jane" with a 16-byte index key and key version 1
    Then it throws a FieldEncryptionError containing "index key must be 32 bytes"
    When encryptValue runs on "Jane" with a 32-byte data key and key version 0, 1.5, NaN, Infinity or 9007199254740992
    Then each call throws a FieldEncryptionError containing "key version must be a positive integer"
    When encryptValue runs on "Jane" with a 32-character string as the data key and key version 1
    Then it throws a FieldEncryptionError containing "data key must be 32 bytes"

  @api @regression @edge-case
  Scenario: [100.11] Encrypt an empty string and read it back
    Given data key "tenantA" is 32 random bytes
    When encryptValue runs on "" with data key "tenantA" and key version 1
    Then part 4 of the result is ""
    And isEncrypted on the result is true
    When decryptValue runs on that result with data key "tenantA"
    Then the result is ""

  @api @smoke @positive
  Scenario: [100.12] Wrap and unwrap a data key with the local dev provider
    Given NODE_ENV is "development"
    And FIELD_ENCRYPTION_LOCAL_KEY is the base64 of 32 random bytes
    And data key "tenantA" is 32 random bytes
    When LocalDevKmsProvider wraps data key "tenantA"
    Then the wrapped key is a string that does not contain the base64 of data key "tenantA"
    When LocalDevKmsProvider unwraps the wrapped key
    Then the result is a Buffer equal to data key "tenantA"

  @api @critical @security
  Scenario: [100.13] Refuse to start the local dev provider in production
    Given NODE_ENV is "production"
    And FIELD_ENCRYPTION_LOCAL_KEY is the base64 of 32 random bytes
    When a LocalDevKmsProvider is constructed
    Then it throws a FieldEncryptionError containing "LocalDevKmsProvider must not run in production"

  @api @critical @negative
  Scenario: [100.14] Refuse to start the local dev provider without a valid master key
    Given NODE_ENV is "development"
    And FIELD_ENCRYPTION_LOCAL_KEY is unset
    When a LocalDevKmsProvider is constructed
    Then it throws a FieldEncryptionError containing "FIELD_ENCRYPTION_LOCAL_KEY"
    Given FIELD_ENCRYPTION_LOCAL_KEY is the base64 of 16 random bytes
    When a LocalDevKmsProvider is constructed
    Then it throws a FieldEncryptionError containing "FIELD_ENCRYPTION_LOCAL_KEY"
    Given FIELD_ENCRYPTION_LOCAL_KEY is the base64 of 32 random bytes with "!" added at the end
    When a LocalDevKmsProvider is constructed
    Then it throws a FieldEncryptionError containing "FIELD_ENCRYPTION_LOCAL_KEY"

  @api @regression @positive
  Scenario: [100.15] Ship the package with the domain-events layout and no runtime dependencies
    Given typescript/packages/field-encryption/package.json
    Then its "name" is "@apso/field-encryption"
    And it has no "dependencies", no "optionalDependencies" and no "peerDependencies" other than the two optional KMS SDKs
    And its "license" is "Apache-2.0"
    And src/index.ts exports encryptValue, decryptValue, isEncrypted, blindIndex, LocalDevKmsProvider and FieldEncryptionError
    And typescript/package.json lists "packages/field-encryption" in workspaces and "-w @apso/field-encryption" in the build script

  @api @critical @negative
  Scenario: [100.16] Reject an envelope with a truncated auth tag
    Given data key "tenantA" is 32 random bytes
    And envelope "E" is the result of encryptValue on "Jane" with data key "tenantA" and key version 1
    When part 5 of envelope "E" is changed to the base64url of its first 12 bytes
    And decryptValue runs on the changed envelope with data key "tenantA"
    Then it throws a FieldEncryptionError containing "malformed envelope"

  @api @regression @negative
  Scenario: [100.17] Reject an envelope with a malformed part and a data key of the wrong length
    Given data key "tenantA" is 32 random bytes
    And envelope "E" is the result of encryptValue on "Jane" with data key "tenantA" and key version 1
    When decryptValue runs on envelope "E" with part 2 changed to "01", "+1" or "x"
    Then each call throws a FieldEncryptionError containing "malformed envelope"
    When decryptValue runs on envelope "E" with part 3 changed to contain "+", "/" or "="
    Then each call throws a FieldEncryptionError containing "malformed envelope"
    When decryptValue runs on envelope "E" with a 16-byte data key
    Then it throws a FieldEncryptionError containing "data key must be 32 bytes"

  @api @critical @positive
  Scenario: [100.18] Match an independent AES-256-GCM decrypt with the version header as AAD
    Given data key "tenantA" is 32 random bytes
    When encryptValue runs on "Zoë 東京" with data key "tenantA" and key version 7
    And the test decrypts parts 3, 4 and 5 with its own crypto.createDecipheriv("aes-256-gcm") and AAD "v1:7"
    Then the result is "Zoë 東京"

  @api @regression @edge-case
  Scenario: [100.19] Make a blind index from the exact value and reject a bad index key or key version
    Given index key "tenantA" is 32 random bytes
    When blindIndex runs on "Jane", "jane" and " Jane" with index key "tenantA" and key version 1
    Then the 3 results are different
    When blindIndex runs on "Jane" with index key "tenantA" and key version 0, 1.5, NaN or 9007199254740992
    Then each call throws a FieldEncryptionError containing "key version must be a positive integer"
    When blindIndex runs on "Jane" with a 32-character string as the index key and key version 1
    Then it throws a FieldEncryptionError containing "index key must be 32 bytes"

  @api @critical @negative
  Scenario: [100.20] Reject a changed wrapped key and a wrong master key in the local dev provider
    Given NODE_ENV is "development"
    And FIELD_ENCRYPTION_LOCAL_KEY is the base64 of 32 random bytes
    And data key "tenantA" is 32 random bytes
    When LocalDevKmsProvider wraps data key "tenantA" 2 times
    Then the 2 wrapped keys are different
    And each wrapped key starts with "ldk1:"
    When the tag part of a wrapped key is changed and LocalDevKmsProvider unwraps it
    Then it rejects with a FieldEncryptionError containing "authentication failed"
    When a LocalDevKmsProvider with a different FIELD_ENCRYPTION_LOCAL_KEY unwraps a wrapped key
    Then it rejects with a FieldEncryptionError containing "authentication failed"
    When LocalDevKmsProvider unwraps "kms1:AAAA:AAAA:AAAA"
    Then it rejects with a FieldEncryptionError containing "unknown wrapped key format"
