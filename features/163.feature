@issue-163
Feature: Preserve the PostgREST author scope check
  As an apso-packages maintainer
  I want fixed scope results in a kept spec
  So that removing the dialect comparison suite preserves access coverage

  Background:
    Given the crud-parity app uses the seeded pglite schema
    And "/pg-scoped-posts" has the auth filter authorId 1
    And its controller accepts PostgREST only

  @api @smoke @positive
  Scenario: [163.1] Return the signed-in author's rows with a PostgREST query
    When I GET "/pg-scoped-posts?select=id&order=id.asc"
    Then the response status is 200
    And the response ids are [1, 4]

  @api @critical @negative @security
  Scenario: [163.2] Exclude another author's rows when the query requests them
    When I GET "/pg-scoped-posts?select=id&authorId=eq.2&order=id.asc"
    Then the response status is 200
    And the response body is []
    When I GET "/pg-scoped-posts?select=id&or=(authorId.neq.1,authorId.eq.1)&order=id.asc"
    Then the response status is 200
    And the response ids are [1, 4]
