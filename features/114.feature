@issue-114
Feature: Compare a later entity with the second copy of an exact duplicate entity
  As a developer generating an Apso service from a .apsorc schema
  I want lintSchema to compare each later entity with every earlier entity, exact duplicates included
  So that apso generate never writes one entity's code over a duplicate's table without an error

  @api @critical @positive
  Scenario: [114.1] Report a later entity that shares a table with the second copy of an exact duplicate entity
    Given a schema with entity "Contact" with "table": "contact", entity "Contact" with "table": "contact_archive" and entity "Person" with "table": "contact_archive"
    When lintSchema runs on the schema
    Then exactly 1 issue has rule "DUPLICATE_ENTITY_NAME" with entity "Contact"
    And exactly 1 issue has rule "ENTITY_TABLE_COLLISION" with entity "Person"
    And its message contains "Contact", "Person" and the table "contact_archive"
    And its message tells the user to rename one entity or give one a distinct "table"

  @api @critical @negative
  Scenario: [114.2] Report no ENTITY_TABLE_COLLISION finding for the exact duplicate entity itself
    Given a schema with entity "Contact" with "table": "contact" and entity "Contact" with "table": "contact_archive"
    When lintSchema runs on the schema
    Then exactly 1 issue has rule "DUPLICATE_ENTITY_NAME" with entity "Contact"
    And no issue has rule "ENTITY_TABLE_COLLISION"

  @api @regression @negative
  Scenario: [114.3] Report nothing for a later entity with a distinct table after an exact duplicate
    Given a schema with entity "Contact" with "table": "contact", entity "Contact" with "table": "contact_archive" and entity "Person" with no "table"
    When lintSchema runs on the schema
    Then no issue has rule "ENTITY_TABLE_COLLISION"

  @api @regression @edge-case
  Scenario: [114.4] Report a letter-case variant one time when an exact duplicate comes before it
    Given a schema with entity "Contact" with "table": "contact", entity "Contact" with "table": "contact_archive" and entity "contact" with "table": "contact_archive"
    When lintSchema runs on the schema
    Then exactly 1 issue has rule "DUPLICATE_ENTITY_NAME" with entity "Contact"
    And exactly 1 issue has rule "ENTITY_TABLE_COLLISION" with entity "contact"
    And its message names "Contact" as the other entity
    And its message says their generated folders collide when letter case is ignored
    And its message does not contain the table "contact_archive"

  @api @regression @edge-case
  Scenario: [114.5] Report the second copy of an exact duplicate that shares a table with an earlier entity of a different name
    Given a schema with entity "Person" with "table": "contact_archive", entity "Contact" with "table": "contact" and entity "Contact" with "table": "contact_archive"
    When lintSchema runs on the schema
    Then exactly 1 issue has rule "DUPLICATE_ENTITY_NAME" with entity "Contact"
    And exactly 1 issue has rule "ENTITY_TABLE_COLLISION" with entity "Contact"
    And its message contains "Person", "Contact" and the table "contact_archive"

  @api @regression @edge-case
  Scenario: [114.6] Report a later entity one time when two copies of an exact duplicate share its table
    Given a schema with entities "Contact", "Contact" and "Person" with "table": "contact" on each
    When lintSchema runs on the schema
    Then exactly 1 issue has rule "DUPLICATE_ENTITY_NAME" with entity "Contact"
    And exactly 1 issue has rule "ENTITY_TABLE_COLLISION" with entity "Person"
    And its message contains "Contact", "Person" and the table "contact"
