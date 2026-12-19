@issue-137
Feature: Read a check expression with many adjacent escape words in polynomial time
  As a developer who writes a .apsorc schema with a "checks" list
  I want CHECK_UNKNOWN_COLUMN to read many adjacent escape words quickly
  So that lintSchema does not stop on a long check expression and gives the same issues as before

  @api @critical @positive
  Scenario: [137.1] Read a check expression with 40 adjacent escape words in less than one second
    When checkExpressionColumns runs on "code = " followed by 26 words "escape" with the keywords "like" and "is"
    Then the call returns in less than 1000 ms
    And the resolved names are "code" and then "escape" 26 times, in that order
    When checkExpressionColumns runs on "code = " followed by 40 words "escape" with the keywords "like" and "is"
    Then the call returns in less than 1000 ms
    And the resolved names are "code" and then "escape" 40 times, in that order
    When checkExpressionColumns runs on "code LIKE 'a' || " followed by 40 words "escape" and " ESCAPE esc" with the keywords "like" and "is"
    Then the call returns in less than 1000 ms
    And the resolved names are "code", then "escape" 40 times, then "esc", in that order

  @api @regression @edge-case
  Scenario: [137.6] Read a check expression with 2000 adjacent escape words in less than one second
    When checkExpressionColumns runs on "code = " followed by 2000 words "escape" with the keywords "like" and "is"
    Then the call returns in less than 1000 ms
    And the call returns 2001 column references

  @api @critical @negative
  Scenario: [137.7] Report a check expression with 40 adjacent escape words through lintSchema in less than one second
    Given a schema with entity "Grant" with a text field "code" and a text field "esc"
    And entity "Grant" has "checks": [{"name": "grant_many", "expression": "code = " followed by 40 words "escape"}]
    When lintSchema runs on the schema
    Then the call returns in less than 1000 ms
    And exactly 1 issue has rule "CHECK_UNKNOWN_COLUMN" with entity "Grant"
    And that issue has field "escape"

  @api @regression @positive
  Scenario: [137.2] Skip the ESCAPE word of a LIKE pattern that follows an earlier ESCAPE clause
    Given a schema with entity "Grant" with a text field "code" and a text field "esc"
    And entity "Grant" has "checks" with these expressions:
      | expression                                                  |
      | code LIKE 'a!%' ESCAPE '!' AND esc LIKE 'b#%' ESCAPE '#'    |
      | code LIKE 'a!%' ESCAPE esc AND esc LIKE 'b#%' ESCAPE code   |
    When lintSchema runs on the schema
    Then no issue has rule "CHECK_UNKNOWN_COLUMN"

  @api @regression @negative
  Scenario: [137.3] Report each escape word as a column when no LIKE pattern comes before
    When checkExpressionColumns runs on "code = escape escape escape escape" with the keywords "like" and "is"
    Then the resolved names are "code", "escape", "escape", "escape" and "escape", in that order
    Given a schema with entity "Grant" with a text field "code" and a text field "esc"
    And entity "Grant" has "checks": [{"name": "grant_escapes", "expression": "code = escape escape escape escape"}]
    When lintSchema runs on the schema
    Then exactly 1 issue has rule "CHECK_UNKNOWN_COLUMN" with entity "Grant"
    And that issue has field "escape"

  @api @regression @edge-case
  Scenario: [137.4] Read a column named escape after a compound LIKE pattern
    When checkExpressionColumns runs on "code LIKE 'a' || escape escape escape ESCAPE esc" with the keywords "like" and "is"
    Then the written names are "code", "escape", "escape", "ESCAPE" and "esc", in that order
    And the resolved names are "code", "escape", "escape", "escape" and "esc", in that order
    And no reference is quoted

  @api @regression @edge-case
  Scenario: [137.5] Return a second ESCAPE word as a column when an earlier ESCAPE clause ends the LIKE pattern
    When checkExpressionColumns runs on "code LIKE 'a!%' ESCAPE esc ESCAPE esc" with the keywords "like" and "is"
    Then the written names are "code", "esc", "ESCAPE" and "esc", in that order
    And no reference is quoted
    When checkExpressionColumns runs on "code LIKE 'a!%' ESCAPE esc || escape ESCAPE esc" with the keywords "like" and "is"
    Then the written names are "code", "esc", "escape", "ESCAPE" and "esc", in that order
    And no reference is quoted
