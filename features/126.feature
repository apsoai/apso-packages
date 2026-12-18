@issue-126
Feature: Report a check expression that names a column the entity does not have
  As a developer who writes a .apsorc schema with a "checks" list
  I want lintSchema to report a check expression that names an unknown column
  So that I correct the check before the database refuses the constraint

  @api @smoke @positive
  Scenario: [126.1] Report no issue when every column in a check expression exists on the entity
    Given a schema with entity "Stay" with a date field "start_date" and a nullable date field "end_date"
    And entity "Stay" has "checks": [{"name": "stay_end_after_start", "expression": "end_date IS NULL OR end_date >= start_date"}]
    When lintSchema runs on the schema
    Then no issue has rule "CHECK_UNKNOWN_COLUMN"

  @api @critical @negative
  Scenario: [126.2] Report an error when a check expression names a column the entity does not have
    Given a schema with entity "Stay" with a date field "start_date" and a nullable date field "end_date"
    And entity "Stay" has "checks": [{"name": "stay_end_after_start", "expression": "end_date >= begin_date AND begin_date IS NOT NULL"}]
    When lintSchema runs on the schema
    Then exactly 1 issue has rule "CHECK_UNKNOWN_COLUMN" with entity "Stay"
    And that issue has severity "error" and field "begin_date"
    And its message contains "Stay", "stay_end_after_start" and "begin_date"

  @api @regression @edge-case
  Scenario: [126.3] Ignore string literals, type casts, SQL keywords and function names in a check expression
    Given a schema with entity "Grant" with a text field "grant_type", a text field "code", a boolean field "active" and a nullable timestamptz field "revoked_at"
    And entity "Grant" has "checks" with these expressions:
      | expression                                                                                   |
      | (grant_type = 'facility') = (revoked_at IS NOT NULL)                                         |
      | lower(code) <> 'missing_column' AND code <> 'it''s' AND code <> E'it\\'s ghost'              |
      | code <> $$ghost$$ AND code <> $tag$ghost$tag$ /* ghost /* nested */ ghost */ AND active -- ghost |
      | code::varchar(40) IS DISTINCT FROM CAST(grant_type AS text) AND code::pg_catalog.text <> ''  |
      | revoked_at::timestamp(3) without time zone > timestamp with time zone '2020-01-01'           |
      | revoked_at AT TIME ZONE 'UTC' > now() OR EXTRACT(YEAR FROM revoked_at) > 2000                |
      | pg_catalog.lower (code) COLLATE "C" <> 'x' AND char_length(code) BETWEEN 1 AND 120           |
      | grant_type IN ('facility', 'org') AND NOT active IS UNKNOWN AND 1.5e-3 > 0                   |
      | revoked_at AT TIME ZONE code > now() AND revoked_at AT TIME ZONE ('UTC') > now()              |
    When lintSchema runs on the schema
    Then no issue has rule "CHECK_UNKNOWN_COLUMN"

  @api @regression @edge-case
  Scenario: [126.4] Accept a relationship key column in a check expression
    Given a schema with entities "Stay", "Facility" and "Bed"
    And relationships "Stay" ManyToOne "Facility", "Stay" ManyToOne "Facility" with "to_name": "dischargeFacility", "nullable": true and "joinColumnName": "discharge_facility_id", and "Stay" OneToOne "Bed"
    And entity "Stay" has "checks": [{"name": "stay_keys", "expression": "\"facilityId\" IS NOT NULL AND discharge_facility_id IS DISTINCT FROM \"facilityId\" AND \"bedId\" IS NOT NULL"}]
    When lintSchema runs on the schema
    Then no issue has rule "CHECK_UNKNOWN_COLUMN"

  @api @regression @edge-case
  Scenario: [126.5] Accept the primary key, created_at and updated_at in a check expression
    Given a schema with entity "Stay" with "created_at": true and "updated_at": true
    And entity "Stay" has "checks": [{"name": "stay_times", "expression": "id IS NOT NULL AND updated_at >= created_at"}]
    When lintSchema runs on the schema
    Then no issue has rule "CHECK_UNKNOWN_COLUMN"

  @api @regression @edge-case
  Scenario: [126.6] Name the check by its position when the check has no name
    Given a schema with entity "Stay" with a date field "start_date" and a nullable date field "end_date"
    And entity "Stay" has "checks": [{"name": "stay_end_after_start", "expression": "end_date >= start_date"}, {"expression": "ghost > 0"}, {"name": "", "expression": "phantom > 0"}]
    When lintSchema runs on the schema
    Then exactly 2 issues have rule "CHECK_UNKNOWN_COLUMN" with entity "Stay"
    And the first issue has field "ghost" and its message contains "check #2"
    And the second issue has field "phantom" and its message contains "check #3"
    And no message contains "undefined"

  @api @regression @negative
  Scenario: [126.7] Report an unquoted camelCase column that Postgres folds to lower case
    Given a schema with entity "Stay" with a date field "startDate" and a nullable date field "endDate"
    And entity "Stay" has "checks": [{"name": "stay_order", "expression": "\"endDate\" >= startDate"}]
    When lintSchema runs on the schema
    Then exactly 1 issue has rule "CHECK_UNKNOWN_COLUMN" with entity "Stay"
    And that issue has field "startDate"
    And its message contains "startdate" and tells the user to write "\"startDate\"" in double quotes

  @api @regression @negative
  Scenario: [126.8] Report a relationship property name that is not a column
    Given a schema with entities "Order" and "Customer"
    And relationship "Order" ManyToOne "Customer"
    And entity "Order" has "checks": [{"name": "order_customer", "expression": "customer IS NOT NULL"}]
    When lintSchema runs on the schema
    Then exactly 1 issue has rule "CHECK_UNKNOWN_COLUMN" with entity "Order"
    And that issue has field "customer"

  @api @regression @edge-case
  Scenario: [126.9] Offer no automatic fix for the new rule
    Given a schema with entity "Stay" with a date field "start_date"
    And entity "Stay" has "checks": [{"name": "stay_ck", "expression": "begin_date IS NOT NULL"}]
    When lintSchema runs on the schema
    Then the "CHECK_UNKNOWN_COLUMN" issue has fixable false
    When fixSchema runs on the schema
    Then the fixed schema still has the check "stay_ck" with expression "begin_date IS NOT NULL" on entity "Stay"
    And no applied issue has rule "CHECK_UNKNOWN_COLUMN"

  @api @regression @edge-case
  Scenario: [126.10] Skip a malformed checks list without an error
    Given a schema with entity "Stay" with "checks": "end_date > start_date"
    And a second schema with entity "Stay" with "checks": [{"name": "no_expression"}, {"name": "number", "expression": 42}, null]
    When lintSchema runs on each schema
    Then lintSchema does not throw
    And no issue in either schema has rule "CHECK_UNKNOWN_COLUMN"

  @api @regression @negative
  Scenario: [126.11] Report created_at and updated_at when the entity does not create them
    Given a schema with entity "Stay" with no "created_at" or "updated_at" and no field with either name
    And entity "Stay" has "checks": [{"name": "stay_times", "expression": "updated_at >= created_at"}]
    When lintSchema runs on the schema
    Then exactly 2 issues have rule "CHECK_UNKNOWN_COLUMN" with entity "Stay"
    And their fields are "updated_at" and "created_at", in that order

  @api @regression @negative
  Scenario: [126.12] Report id when a field is the primary key
    Given a schema with entity "Stay" with a text field "code" with "primary": true
    And entity "Stay" has "checks": [{"name": "stay_id", "expression": "id IS NOT NULL AND code <> ''"}]
    When lintSchema runs on the schema
    Then exactly 1 issue has rule "CHECK_UNKNOWN_COLUMN" with entity "Stay"
    And that issue has field "id"

  @api @regression @negative
  Scenario: [126.13] Report the default foreign key name when joinColumnName replaces it
    Given a schema with entities "Stay" and "Facility"
    And relationship "Stay" ManyToOne "Facility" with "to_name": "dischargeFacility", "nullable": true and "joinColumnName": "discharge_facility_id"
    And entity "Stay" has "checks": [{"name": "stay_discharge", "expression": "\"dischargeFacilityId\" IS NOT NULL"}]
    When lintSchema runs on the schema
    Then exactly 1 issue has rule "CHECK_UNKNOWN_COLUMN" with entity "Stay"
    And that issue has field "dischargeFacilityId"

  @api @regression @edge-case
  Scenario: [126.14] Report each missing column once in each check, in the order it occurs
    Given a schema with entity "Stay" with a date field "start_date"
    And entity "Stay" has "checks": [{"name": "first_ck", "expression": "ghost_b > 0 AND ghost_a > 0 AND ghost_b < 9"}, {"name": "second_ck", "expression": "ghost_b > 1"}]
    When lintSchema runs on the schema
    Then exactly 3 issues have rule "CHECK_UNKNOWN_COLUMN" with entity "Stay"
    And their fields are "ghost_b", "ghost_a" and "ghost_b", in that order
    And the third message contains "second_ck"

  @api @regression @negative
  Scenario: [126.15] Report a column of another entity and a quoted keyword column
    Given a schema with entity "Stay" with a date field "start_date" and entity "Facility" with an integer field "capacity"
    And entity "Stay" has "checks": [{"name": "stay_other", "expression": "capacity > 0 AND \"order\" > 0"}]
    When lintSchema runs on the schema
    Then exactly 2 issues have rule "CHECK_UNKNOWN_COLUMN" with entity "Stay"
    And their fields are "capacity" and "order", in that order
