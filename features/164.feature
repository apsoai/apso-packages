@issue-164
Feature: Run the crud-parity suite without the nestjsx reference app
  As an apso-packages maintainer
  I want the crud-parity suite to use @apso/crud with PostgREST only
  So that the suite has no unused reference dependency

  @api @smoke @positive
  Scenario: [164.1] Run the suite app without reference packages
    Given the crud-parity package has no @nestjsx dependency
    And the files "src/app-nestjsx.ts" and "parity-report.json" do not exist
    And the Jest mapper has no @nestjsx entry
    And the standalone lockfile has no installed @nestjsx entry
    And the crud-parity app accepts PostgREST only
    When I GET "/posts?select=id&order=id.asc"
    Then the response status is 200
    And the response ids are [1, 2, 3, 4, 5, 6]

  @api @critical @negative
  Scenario: [164.2] Reject a forbidden suite dependency
    Given the dependency check accepts the current crud-parity manifest
    When a manifest fixture adds "@nestjsx/crud" with version "4.5.0"
    Then the dependency check reports "@nestjsx/crud"
    When a manifest fixture adds "@nestjsx/crud-request" to devDependencies
    Then the dependency check reports "@nestjsx/crud-request"

  @api @critical @negative
  Scenario: [164.3] Reject a reference-app import
    Given the import check accepts all crud-parity src and test files
    When a source fixture imports "../src/app-nestjsx"
    Then the import check reports that fixture
    When a test fixture requires "@nestjsx/crud-typeorm"
    Then the import check reports that fixture

  @api @critical @security
  Scenario: [164.4] Refuse an unauthenticated caller after reference removal
    Given the crud-parity app accepts PostgREST only
    When I GET "/secure-posts?select=id" with no x-test-auth header
    Then the response status is 401
    When I GET "/secure-posts?select=id" with header x-test-auth "wrong"
    Then the response status is 401
    When I GET "/secure-posts?select=id&order=id.asc" with header x-test-auth "letmein"
    Then the response status is 200
    And the response ids are [1, 2, 3, 4, 5, 6]
