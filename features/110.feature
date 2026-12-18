@issue-110
Feature: Reject two entities that share a table or differ only by letter case
  As a developer generating an Apso service from a .apsorc schema
  I want lintSchema to report two entities that resolve to the same table or folder
  So that apso generate never writes one entity's code over the other's without an error

  @api @smoke @positive
  Scenario: [110.1] Report one error naming both entities and the table for entities Member and member
    Given a schema with entities "Member" and "member" and no "table" on either
    When lintSchema runs on the schema
    Then exactly 1 issue has rule "ENTITY_TABLE_COLLISION"
    And that issue has severity "error" and entity "member"
    And its message contains "Member", "member" and the table "member"
    And its message tells the user to rename one entity
    And its message does not suggest setting "table"

  @api @critical @positive
  Scenario: [110.2] Report the same error for entity Member and entity TeamMember with table "member"
    Given a schema with entity "Member" and entity "TeamMember" with "table": "member"
    When lintSchema runs on the schema
    Then exactly 1 issue has rule "ENTITY_TABLE_COLLISION"
    And that issue has entity "TeamMember"
    And its message contains "Member", "TeamMember" and the table "member"
    And its message tells the user to rename one entity or give one a distinct "table"

  @api @regression @edge-case
  Scenario: [110.3] Compare table names without regard to letter case
    Given a schema with entity "Member" and entity "TeamMember" with "table": "Member"
    When lintSchema runs on the schema
    Then exactly 1 issue has rule "ENTITY_TABLE_COLLISION"
    And that issue has entity "TeamMember"

  @api @regression @edge-case
  Scenario: [110.4] Report names that differ only by letter case even when their tables differ
    Given a schema with entity "Member" and entity "member" with "table": "member_record"
    When lintSchema runs on the schema
    Then exactly 1 issue has rule "ENTITY_TABLE_COLLISION"
    And that issue has severity "error" and entity "member"
    And its message contains "Member" and "member" and says their generated folders collide when letter case is ignored
    And its message does not suggest setting "table"

  @api @critical @negative
  Scenario: [110.5] Report no error from this rule for entities with different table names
    Given a schema with entities "Member" and "TeamMember" and no "table" on either
    When lintSchema runs on the schema
    Then no issue has rule "ENTITY_TABLE_COLLISION"

  @api @regression @edge-case
  Scenario: [110.6] Report only DUPLICATE_ENTITY_NAME for two entities with exactly the same name
    Given a schema with two entities named "Contact"
    When lintSchema runs on the schema
    Then exactly 1 issue has rule "DUPLICATE_ENTITY_NAME" with entity "Contact"
    And no issue has rule "ENTITY_TABLE_COLLISION"

  @api @regression @edge-case
  Scenario: [110.7] Offer no automatic fix for the new rule
    Given a schema with entities "Member" and "member"
    When lintSchema runs on the schema
    Then the "ENTITY_TABLE_COLLISION" issue has fixable false
    When fixSchema runs on the schema
    Then the fixed schema still has entities "Member" and "member"
    And no applied issue has rule "ENTITY_TABLE_COLLISION"
    And lintSchema on the fixed schema still reports "ENTITY_TABLE_COLLISION"

  @api @regression @positive
  Scenario: [110.8] Cover the Member and member case in the codegen naming fixtures
    Given src/fixtures/codegen-naming-cases.json has a case with entities "Member" and "member" and error code "ENTITY_TABLE_COLLISION" on entity "member"
    When the "codegen naming cases" suite in src/schema-lint.spec.ts runs
    Then the first error for that case has rule "ENTITY_TABLE_COLLISION" and entity "member"
    And the "every fixable naming case lints clean after fixSchema" test skips that case as not auto-fixable

  @api @regression @edge-case
  Scenario: [110.9] Report each later entity once against the first entity it collides with
    Given a schema with entity "Member", entity "TeamMember" with "table": "member" and entity "member"
    When lintSchema runs on the schema
    Then exactly 2 issues have rule "ENTITY_TABLE_COLLISION"
    And their entities are "TeamMember" and "member"
    And each message names "Member" as the other entity

  @api @regression @edge-case
  Scenario: [110.10] Report a case variant once when an exact duplicate is also present
    Given a schema with entities "Contact", "Contact" and "contact"
    When lintSchema runs on the schema
    Then exactly 1 issue has rule "DUPLICATE_ENTITY_NAME" with entity "Contact"
    And exactly 1 issue has rule "ENTITY_TABLE_COLLISION" with entity "contact"

  @api @regression @positive
  Scenario: [110.11] Report two differently spelled names that snake_case to the same table
    Given a schema with entities "UserProfile" and "user_profile" and no "table" on either
    When lintSchema runs on the schema
    Then exactly 1 issue has rule "ENTITY_TABLE_COLLISION" with entity "user_profile"
    And its message contains "UserProfile", "user_profile" and the table "user_profile"
    And its message tells the user to rename one entity or give one a distinct "table"
