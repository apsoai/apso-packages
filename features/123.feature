@issue-123
Feature: Reject a non-string input to encryptValue and blindIndex in @apso/field-encryption
  As a developer who stores PII or PHI in an Apso service
  I want encryptValue and blindIndex to reject a value that is not a string with a FieldEncryptionError
  So that a bad runtime input does not leak into an error message or produce a wrong ciphertext or index

  @api @smoke @positive
  Scenario: [123.1] Encrypt and blind index a string after the type check is added
    Given data key "tenantA" is 32 random bytes
    And index key "tenantA" is 32 random bytes
    When encryptValue runs on "123-45-6789" with data key "tenantA" and key version 1
    And decryptValue runs on that result with data key "tenantA"
    Then the result is "123-45-6789"
    When blindIndex runs on "" with index key "tenantA" and key version 1
    Then the result matches /^b1:1:[0-9a-f]{64}$/

  @api @critical @negative
  Scenario: [123.2] Reject a plaintext that is not a string in encryptValue
    Given data key "tenantA" is 32 random bytes
    When encryptValue runs with data key "tenantA" and key version 1 on 123456789, null, undefined, true, {}, new String("Jane"), Buffer.from("Jane") or new Uint8Array([74, 97, 110, 101])
    Then each call throws a FieldEncryptionError containing "plaintext must be a string"
    And each error message is exactly "plaintext must be a string"

  @api @critical @security
  Scenario: [123.3] Keep a non-string plaintext and Node error text out of the encryptValue error
    Given data key "tenantA" is 32 random bytes
    When encryptValue runs on 123456789 with data key "tenantA" and key version 1
    Then it throws a FieldEncryptionError containing "plaintext must be a string"
    And the error message does not contain "123456789"
    And the error message does not contain "ERR_INVALID_ARG_TYPE"
    And the error message does not contain "Received"

  @api @critical @negative
  Scenario: [123.4] Reject a value that is not a string in blindIndex
    Given index key "tenantA" is 32 random bytes
    When blindIndex runs with index key "tenantA" and key version 1 on 123456789, null, undefined, true, {}, new String("Jane"), Buffer.from("Jane") or new Uint8Array([74, 97, 110, 101])
    Then each call throws a FieldEncryptionError containing "value must be a string"
    And each error message is exactly "value must be a string"

  @api @critical @security
  Scenario: [123.5] Keep a non-string value and Node error text out of the blindIndex error
    Given index key "tenantA" is 32 random bytes
    When blindIndex runs on 123456789 with index key "tenantA" and key version 1
    Then it throws a FieldEncryptionError containing "value must be a string"
    And the error is not a TypeError
    And the error message does not contain "123456789"
    And the error message does not contain "ERR_INVALID_ARG_TYPE"
    And the error message does not contain "Received"
