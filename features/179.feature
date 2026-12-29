@issue-179
Feature: Portable crud-typeorm test command
  As a maintainer of apso-packages
  I want the @apso/crud-typeorm test script to run Jest without POSIX environment assignment syntax
  So that contributors can run the package tests on any operating system

  Background:
    Given a clean checkout of the PR branch

  @e2e @smoke @positive
  Scenario: [179.1] Run the crud-typeorm test command with experimental VM modules enabled
    Given a temporary package directory with scripts.test copied from "typescript/packages/crud-typeorm/package.json"
    And a stub "node_modules/jest/bin/jest.js" that prints process.execArgv and process.env.NODE_OPTIONS and exits 0
    When I run "npm test" in the temporary package directory with NODE_OPTIONS "--trace-warnings"
    Then the exit code is 0
    And the stub reports "--experimental-vm-modules" in process.execArgv
    And the stub reports process.env.NODE_OPTIONS equal to "--trace-warnings"
    When I run "npm test -w @apso/crud-typeorm" in "typescript/" with NODE_OPTIONS unset
    Then the exit code is 0
    And the output has "postgrest-projection.spec.ts"

  @e2e @critical @negative
  Scenario: [179.2] Return the runner exit status when Jest fails
    Given a temporary package directory with scripts.test copied from "typescript/packages/crud-typeorm/package.json"
    And a stub "node_modules/jest/bin/jest.js" that exits 7
    When I run "npm test" in the temporary package directory
    Then the exit code is 7

  @e2e @regression @positive
  Scenario: [179.3] Forward extra test arguments to Jest
    Given a temporary package directory with scripts.test copied from "typescript/packages/crud-typeorm/package.json"
    And a stub "node_modules/jest/bin/jest.js" that prints process.argv.slice(2) as JSON and exits 0
    When I run npm test with arguments ["--runInBand","--help","--testNamePattern=embeds root fields","src/a file.spec.ts"] in the temporary package directory
    Then the exit code is 0
    And the stub reports argv ["--runInBand","--help","--testNamePattern=embeds root fields","src/a file.spec.ts"]

  @e2e @regression @edge-case
  Scenario: [179.4] Execute the crud-typeorm test script without POSIX environment syntax
    Given a temporary package directory with scripts.test copied from "typescript/packages/crud-typeorm/package.json"
    And a stub "node_modules/jest/bin/jest.js" that prints process.execArgv and process.env.NODE_OPTIONS and exits 0
    When I inspect scripts.test in "typescript/packages/crud-typeorm/package.json"
    Then scripts.test has no POSIX environment variable assignment such as "NODE_OPTIONS="
    And scripts.test has no single-quoted shell argument outside double quotes
    And scripts.test has no "$", "%", "!", or backtick shell expansion tokens
    When I execute the tokenized scripts.test command directly with shell false and NODE_OPTIONS unset in the temporary package directory
    Then the exit code is 0
    And the stub reports "--experimental-vm-modules" in process.execArgv
