@issue-154
Feature: crud-parity specs use PostgREST queries and one @apso/crud app
  As a maintainer of @apso/crud
  I want each kept crud-parity spec to send PostgREST queries to the @apso/crud app alone
  So that the suite still proves access rules after the nestjsx dialect and the reference app go

  Background:
    Given the crud-parity app built by buildApsoModule over the seeded pglite schema
    And the app calls setAcceptedDialects(['postgrest']) before app.init()
    And the suite calls setAcceptedDialects() in afterAll

  @api @smoke @positive
  Scenario: [154.1] Run each kept spec against an app that accepts PostgREST only
    When I GET "/posts?views=eq.250&order=id.asc"
    Then the response status is 200
    And the response ids are [2, 5]
    When I GET "/posts?filter=views||$eq||250"
    Then the response status is 400
    And the error message contains "'filter' query parameter is nestjsx syntax"
    And no file in "typescript/packages/crud-parity/test" except "parity.spec.ts" imports "../src/app-nestjsx"
    And each kept spec file that boots an app calls setAcceptedDialects(['postgrest']) and setAcceptedDialects()

  @api @critical @security
  Scenario: [154.2] Return only the rows of the signed-in author when a PostgREST filter names a different author
    Given "/scoped-posts" has the auth filter authorId 1
    When I GET "/scoped-posts?select=id&authorId=eq.2&order=id.asc"
    Then the response status is 200
    And the response body is []
    When I GET "/scoped-posts?select=id&or=(authorId.eq.2,authorId.eq.1)&order=id.asc"
    Then the response status is 200
    And the response ids are [1, 4]

  @api @critical @security
  Scenario: [154.3] Refuse a PostgREST embed of a relation outside the join allowlist
    Given the join allowlist of "/excluded-authors" has only profile
    And the Author entity has the relation posts
    When I GET "/excluded-authors?select=id,posts(id)&order=id.asc"
    Then the response status is 400
    When I GET "/excluded-authors?select=id,profile(bio)&order=id.asc"
    Then the response status is 200
    And the response ids are [1, 2, 3]

  @api @critical @negative
  Scenario: [154.4] Leave a row unchanged when the PostgREST condition of a conditional update does not match
    Given a new comment with likes 0 and text "unused"
    When I PATCH "/comments/<id>?likes=eq.0" with likes 1 and text "first"
    Then the response status is 200
    When I PATCH "/comments/<id>?likes=eq.0" with likes 2 and text "second"
    Then the response status is 404
    And the stored comment has likes 1 and text "first"

  @api @regression @edge-case
  Scenario: [154.5] Read a composite-key row at its two-segment route with a PostgREST select
    Given "/rate-limits" has the composite key bucket and windowStart
    And rate limit "b" at window "2026-01-01T00:00:00.000Z" has hits 1
    When I GET "/rate-limits/b/2026-01-01T00%3A00%3A00.000Z?select=hits" with no X-Crud-Dialect header
    Then the response status is 200
    And the response body is {"bucket":"b","windowStart":"2026-01-01T00:00:00.000Z","hits":1}

  @api @regression @positive
  Scenario: [154.6] Recover a soft-deleted row and read it with a PostgREST query
    Given memo 1 has authorId 1 and text "mine"
    And memo 1 is soft-deleted through the repository
    When I GET "/memos/1?select=id,text"
    Then the response status is 404
    When I PATCH "/memos/1/recover"
    Then the response status is 200
    When I GET "/memos/1?select=id,text"
    Then the response status is 200
    And the response body is {"id":1,"text":"mine"}

  @api @regression @positive
  Scenario: [154.7] Return the fixed expected status or row list for each access case in the PostgREST matrix
    Given no case in ACCESS_PARITY has a nestjsx field
    When I GET "/secure-posts?select=id" with no x-test-auth header
    Then the response status is 401
    When I GET "/secure-posts?select=id,author(name)&order=id.asc" with header x-test-auth "letmein"
    Then the response status is 200
    And the response ids are [1, 2, 3, 4, 5, 6]
    When I GET "/scoped-posts?select=id&order=id.asc"
    Then the response status is 200
    And the response ids are [1, 4]
    When I GET "/scoped-posts?select=id&authorId=eq.2&order=id.asc"
    Then the response status is 200
    And the response body is []
