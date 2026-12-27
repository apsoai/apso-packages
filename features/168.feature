@issue-168
Feature: Resumable encrypted-field backfill and completeness verification in @apso/field-encryption
  As a developer who stores PII or PHI in an Apso service
  I want to backfill plaintext and older-key rows in bounded batches and verify completeness
  So that I can safely rotate keys and remove legacy plaintext storage after every row is current

  @api @smoke @positive
  Scenario: [168.1] Encrypt plaintext rows and update their blind indexes
    Given a NestJS app with FieldEncryptionModule and a Note entity encrypted on "privateText" with a blind index
    And tenant "tenant-a" has 2 raw Note rows "plain-1" and "plain-2" with plaintext privateText "alpha" and "beta" and null privateText_bidx
    When backfillEntity runs for entity "Note" with batchSize 10
    Then the result has scanned 2, updated 2 and batches 1
    And the stored privateText of Note "plain-1" starts with "v1:1:"
    And the stored privateText_bidx of Note "plain-1" starts with "b1:1:"
    And the stored privateText of Note "plain-2" starts with "v1:1:"
    And the stored privateText_bidx of Note "plain-2" starts with "b1:1:"
    And loading Note "plain-1" returns privateText "alpha"
    And loading Note "plain-2" returns privateText "beta"
    And finding Note rows for tenant "tenant-a" with blindIndexFor "alpha" returns "plain-1"

  @api @critical @positive
  Scenario: [168.2] Replace older envelopes with the current tenant key version
    Given a NestJS app with FieldEncryptionModule, cacheTtlMs 60000 and a Note entity encrypted on "privateText" with a blind index
    And tenant "tenant-a" has saved a Note "old-v1" with privateText "first value" under key version 1
    And tenant "tenant-b" has saved a Note "other-v1" with privateText "tenant b value" under key version 1
    When a separate TenantKeyService rotates tenant "tenant-a" to key version 2
    And verifyBackfill runs for entity "Note" while the backfill subscriber holds cached key version 1
    Then the verifyBackfill count is 1
    When backfillEntity runs for entity "Note" with batchSize 10
    Then the result has scanned 2, updated 1 and batches 1
    And the stored privateText of Note "old-v1" starts with "v1:2:"
    And the stored privateText_bidx of Note "old-v1" starts with "b1:2:"
    And loading Note "old-v1" returns privateText "first value"
    And the stored privateText of Note "other-v1" still starts with "v1:1:"
    And the stored privateText_bidx of Note "other-v1" still starts with "b1:1:"
    And loading Note "other-v1" returns privateText "tenant b value"

  @api @critical @positive
  Scenario: [168.3] Report zero remaining rows after a complete backfill
    Given a NestJS app with FieldEncryptionModule and a Note entity encrypted on "privateText" with a blind index
    And tenant "tenant-a" has 1 raw Note row "plain-1" with plaintext privateText "alpha" and null privateText_bidx
    And tenant "tenant-a" has saved a Note "old-v1" with privateText "beta" under key version 1
    When rotateTenantKey runs for tenant "tenant-a"
    And backfillEntity runs for entity "Note" with batchSize 10
    And verifyBackfill runs for entity "Note"
    Then the verifyBackfill count is 0
    And typescript/packages/field-encryption/README.md documents using verifyBackfill result 0, format and version scope, and the cutover steps before removing legacy plaintext storage

  @api @critical @negative
  Scenario: [168.4] Report remaining rows after an interrupted backfill
    Given a NestJS app with FieldEncryptionModule, cacheTtlMs 0 and a Note entity encrypted on "privateText" with a blind index
    And tenant "tenant-a" has 4 raw Note rows "r1", "r2", "r3" and "r4" with plaintext privateText values
    And batch 1 commits before the KMS spy rejects unwrapKey during batch 2
    When backfillEntity runs for entity "Note" with batchSize 2
    Then it throws a FieldEncryptionError
    And rows "r1" and "r2" have stored privateText starting with "v1:1:" and privateText_bidx starting with "b1:1:"
    And rows "r3" and "r4" still hold their original plaintext privateText values
    When verifyBackfill runs for entity "Note"
    Then the verifyBackfill count is 2
    When the KMS recovers and backfillEntity runs again for entity "Note" with batchSize 2
    Then the result has scanned 4, updated 2 and batches 2
    When verifyBackfill runs for entity "Note"
    Then the verifyBackfill count is 0

  @api @regression @edge-case
  Scenario: [168.5] Leave current rows unchanged on a second backfill
    Given a NestJS app with FieldEncryptionModule and a Note entity encrypted on "privateText" with a blind index
    And tenant "tenant-a" has 2 raw Note rows "r1" and "r2" with plaintext privateText "alpha" and "beta"
    When backfillEntity runs for entity "Note" with batchSize 10
    And the stored privateText and privateText_bidx values of "r1" and "r2" are recorded
    And backfillEntity runs again for entity "Note" with batchSize 10
    Then the second result has scanned 2, updated 0 and batches 1
    And the stored privateText and privateText_bidx values of "r1" and "r2" equal the recorded values

  @api @regression @edge-case
  Scenario: [168.6] Process a final batch smaller than batchSize
    Given a NestJS app with FieldEncryptionModule and a Note entity encrypted on "privateText" with a blind index
    And tenant "tenant-a" has 5 raw Note rows "r1", "r2", "r3", "r4" and "r5" with plaintext privateText values
    When backfillEntity runs for entity "Note" with batchSize 2
    Then the result has scanned 5, updated 5 and batches 3
    And every row has stored privateText starting with "v1:1:" and privateText_bidx starting with "b1:1:"
    And verifyBackfill for entity "Note" returns 0

  @api @critical @security
  Scenario: [168.7] Reject a row whose tenant cannot supply its recorded key version
    Given a NestJS app with FieldEncryptionModule and a Note entity encrypted on "privateText" with a blind index
    And tenant "tenant-a" has saved a Note "a-v1" with privateText "secret value" under key version 1
    And tenant "tenant-b" has no data key for version 1 in the store
    And a raw Note row "foreign-v1" exists for tenant "tenant-b" with the stored envelope of Note "a-v1"
    When backfillEntity runs for entity "Note" with batchSize 10
    Then it throws a FieldEncryptionError containing "key version not found"
    And the error message does not contain "secret value"
    And the error message does not contain "tenant-b"
    And the store has 0 "data" rows for tenant "tenant-b"
    And the stored privateText of Note "foreign-v1" equals the stored envelope of Note "a-v1"

  @api @critical @security
  Scenario: [168.8] Reject a row encrypted with another tenant key of the same version
    Given a NestJS app with FieldEncryptionModule and a Note entity encrypted on "privateText" with a blind index
    And tenant "tenant-a" has saved a Note "a-v1" with privateText "secret value" under key version 1
    And tenant "tenant-c" has its own version 1 data and index keys different from tenant "tenant-a"
    And a raw Note row "tampered-c" exists for tenant "tenant-c" with the stored envelope of Note "a-v1"
    When rotateTenantKey runs for tenant "tenant-c"
    And backfillEntity runs for entity "Note" with batchSize 10
    Then it throws a FieldEncryptionError containing "authentication failed"
    And the error message does not contain "secret value"
    And the error message does not contain "tenant-c"
    And the stored privateText of Note "tampered-c" equals the stored envelope of Note "a-v1"

  @api @critical @negative
  Scenario: [168.9] Reject an unregistered entity or invalid batchSize
    Given a NestJS app with FieldEncryptionModule and a Note entity encrypted on "privateText" with a blind index
    When backfillEntity runs for entity "UnknownEntity" with batchSize 10
    Then it throws a FieldEncryptionError containing "Unknown field encryption entity"
    When verifyBackfill runs for entity "UnknownEntity"
    Then it throws a FieldEncryptionError containing "Unknown field encryption entity"
    When backfillEntity runs for entity "Note" with batchSize 0
    Then it throws a FieldEncryptionError containing "batchSize must be a positive integer"
    When backfillEntity runs for entity "Note" with batchSize -1
    Then it throws a FieldEncryptionError containing "batchSize must be a positive integer"
    When backfillEntity runs for entity "Note" with batchSize 1.5
    Then it throws a FieldEncryptionError containing "batchSize must be a positive integer"

  @api @regression @edge-case
  Scenario: [168.10] Leave null fields untouched and count each remaining row once without creating keys
    Given a NestJS app with FieldEncryptionModule and a Profile entity encrypted on "email" and "phone" with blind indexes
    And tenant "tenant-no-key" has 1 raw Profile row "p-null" with null email and null phone
    And tenant "tenant-no-key" has 1 raw Profile row "p-both" with plaintext email "a@example.com" and plaintext phone "555-0100"
    When verifyBackfill runs for entity "Profile"
    Then the verifyBackfill count is 1
    And the store has 0 "data" rows and 0 "index" rows for tenant "tenant-no-key"
    When backfillEntity runs for entity "Profile" with batchSize 10
    Then the result has scanned 2, updated 1 and batches 1
    And the stored email and phone of Profile "p-null" remain null
    And the verifyBackfill count for entity "Profile" is 0

  @api @regression @edge-case
  Scenario: [168.11] Refresh a missing or outdated blind index on a current envelope
    Given a NestJS app with FieldEncryptionModule and a Note entity encrypted on "privateText" with a blind index
    And tenant "tenant-a" has saved a Note "missing-bidx" with privateText "index me" under key version 1
    And the stored privateText of Note "missing-bidx" is recorded
    And a raw SQL update sets privateText_bidx of Note "missing-bidx" to null
    When verifyBackfill runs for entity "Note"
    Then the verifyBackfill count is 1
    When backfillEntity runs for entity "Note" with batchSize 10
    Then the result has scanned 1, updated 1 and batches 1
    And the stored privateText of Note "missing-bidx" equals the recorded envelope
    And the stored privateText_bidx of Note "missing-bidx" starts with "b1:1:"
    And verifyBackfill for entity "Note" returns 0

  @api @critical @negative
  Scenario: [168.12] Reject a malformed v1 envelope instead of encrypting it as plaintext
    Given a NestJS app with FieldEncryptionModule and a Note entity encrypted on "privateText" with a blind index
    And tenant "tenant-a" has 1 raw Note row "damaged" with privateText "v1:1:bad:bad:bad" and null privateText_bidx
    When verifyBackfill runs for entity "Note"
    Then the verifyBackfill count is 1
    When backfillEntity runs for entity "Note" with batchSize 10
    Then it throws a FieldEncryptionError containing "malformed envelope"
    And the stored privateText of Note "damaged" equals "v1:1:bad:bad:bad"
    And the error message does not contain "v1:1:bad:bad:bad"

  @api @critical @edge-case
  Scenario: [168.13] Preserve concurrent updates and roll back a failed batch write
    Given a NestJS app with FieldEncryptionModule and a Note entity encrypted on "privateText" with a blind index
    And tenant "tenant-a" has 1 raw Note row "race" with plaintext privateText "old text"
    And a concurrent save updates Note "race" to "new text" before the backfill UPDATE runs
    When backfillEntity runs for entity "Note" with batchSize 10
    Then the result has scanned 1, updated 0 and batches 1
    And loading Note "race" returns privateText "new text"
    Given tenant "tenant-a" has 2 raw Note rows "tx-1" and "tx-2" with plaintext privateText "one" and "two"
    And the second UPDATE inside the batch transaction throws a database error
    When backfillEntity runs for entity "Note" with batchSize 2
    Then it throws that database error
    And Note "tx-1" and Note "tx-2" still hold their original plaintext privateText values

  @api @regression @edge-case
  Scenario: [168.14] Paginate composite primary keys with mapped columns and include soft-deleted rows
    Given a NestJS app with FieldEncryptionModule and a CompositeNote entity with composite primary key "(groupId, itemId)", mapped column names and a DeleteDateColumn
    And tenant "tenant-a" has 3 raw CompositeNote rows "(g1, 1)", "(g1, 2)" and "(g2, 1)" with plaintext values
    And row "(g1, 2)" has a non-null deleted_at timestamp
    When verifyBackfill runs for entity "CompositeNote"
    Then the verifyBackfill count is 3
    When backfillEntity runs for entity "CompositeNote" with batchSize 2
    Then the result has scanned 3, updated 3 and batches 2
    And row "(g1, 2)" has a stored envelope starting with "v1:1:" and a blind index starting with "b1:1:"
    And verifyBackfill for entity "CompositeNote" returns 0

  @api @regression @edge-case
  Scenario: [168.15] Create a missing index key only after authenticating an encrypted row
    Given a NestJS app with FieldEncryptionModule and a Note entity encrypted on "privateText" with a blind index
    And tenant "tenant-a" has a valid version 1 data key and no index key in the store
    And a raw Note row "no-index-key" exists for tenant "tenant-a" with an envelope encrypted under tenant "tenant-a" data key version 1 and null privateText_bidx
    And tenant "tenant-b" has its own version 1 data key and no index key in the store
    And a raw Note row "bad-auth" exists for tenant "tenant-b" with the same envelope
    When backfillEntity runs for entity "Note" with batchSize 10 for a table containing only "bad-auth"
    Then it throws a FieldEncryptionError containing "authentication failed"
    And the store has 0 "index" rows for tenant "tenant-b"
    When backfillEntity runs for entity "Note" with batchSize 10 for a table containing only "no-index-key"
    Then the result has scanned 1, updated 1 and batches 1
    And the store has 1 "index" row for tenant "tenant-a" with key version 1
    And the stored privateText_bidx of Note "no-index-key" starts with "b1:1:"
