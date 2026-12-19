# Run `node --test features/112.test.cjs` from a clean checkout.
# The tests remove package dist directories and install dependencies with npm ci.
@issue-112
Feature: Workspace tests run without a prior build
  As a maintainer of apso-packages
  I want `npm test` in `typescript/` to pass on a clean install
  So that the factory and contributors can trust the test check on main

  Background:
    Given a clean checkout of the PR branch
    And I run "npm ci" in "typescript/"

  @e2e @smoke @positive
  Scenario: [112.1] Pass npm test with no dist directories
    Given no package in "typescript/packages/" has a "dist" directory
    When I run "npm test" in "typescript/"
    Then the exit code is 0
    And the output has no "TS2307" error for "@apso/crud-core"

  @e2e @critical @positive
  Scenario: [112.2] Pass npm test after a build
    Given I run "npm run build" in "typescript/"
    When I run "npm test" in "typescript/"
    Then the exit code is 0

  @e2e @critical @negative
  Scenario: [112.3] Fail npm test when one spec assertion fails
    Given "typescript/packages/crud-request/src" has a spec with the assertion "expect(1).toBe(2)"
    When I run "npm test" in "typescript/"
    Then the exit code is not 0
    And the output matches "1 failed"

  @e2e @regression @negative
  Scenario Outline: [112.4] Fail a suite when a spec misuses a type from @apso/crud-core
    Given no package in "typescript/packages/" has a "dist" directory
    And "typescript/packages/<package>/src" has a spec with the line "const s: string = DEFAULT_PAGE_SIZE;"
    And that spec imports "DEFAULT_PAGE_SIZE" from "@apso/crud-core"
    When I run "npm test -w @apso/<package>" in "typescript/"
    Then the exit code is not 0
    And the output has "TS2322"

    Examples:
      | package           |
      | crud              |
      | crud-request      |
      | crud-typeorm      |
      | postgrest-request |

  @e2e @regression @edge-case
  Scenario Outline: [112.5] Pass each dependent suite alone with no dist directories
    Given no package in "typescript/packages/" has a "dist" directory
    When I run "npm test -w @apso/<package>" in "typescript/"
    Then the exit code is 0

    Examples:
      | package           |
      | crud-request      |
      | crud-typeorm      |
      | postgrest-request |
      | crud              |
