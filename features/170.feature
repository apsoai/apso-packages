@issue-170
Feature: PostgREST relation ordering and filtered inner embeds
  As an API caller
  I want permitted relation queries to follow the TypeScript contract
  So that sorting preserves response fields and access rules

  Background:
    Given the crud-parity app accepts only the PostgREST dialect

  @api @smoke @positive
  Scenario: [170.1] Order by a permitted to-one relation without returning it
    Given post 1 belongs to author 1 named "Alice"
    And post 2 belongs to author 2 named "Bob"
    And the join allowlist of "/posts" permits author
    When I GET "/posts?select=id&id=in.(1,2)&order=author(name).desc,id.asc"
    Then the response status is 200
    And the response body is [{"id":2},{"id":1}]

  @api @critical @negative
  Scenario: [170.2] Reject an inner embed without an embedded filter
    When I GET "/posts?select=id,comments!inner(id)&order=id.asc"
    Then the response status is 400
    And the error message identifies the unfiltered inner embed "comments"

  @api @regression @positive
  Scenario: [170.3] Preserve supported filtered inner embeds
    When I GET "/posts?select=id,comments!inner(id)&comments.likes=gt.5&limit=2&order=id.asc" with header Prefer "count=exact"
    Then the response status is 206
    And the response ids are [1, 2]
    And the Content-Range header is "0-1/4"
    And each returned post has a nonempty comments array

  @api @critical @security @negative
  Scenario: [170.4] Reject ordering through a forbidden relation
    Given the join allowlist of "/excluded-authors" has only profile
    When I GET "/excluded-authors?select=id&order=posts(title).asc"
    Then the response status is 400
    And the error message identifies the forbidden relation "posts"

  @api @critical @negative
  Scenario: [170.5] Reject ordering by an unknown relation column
    When I GET "/posts?select=id&order=author(missingColumn).asc"
    Then the response status is 400
    And the error message identifies the unknown column "missingColumn"

  @api @critical @negative
  Scenario: [170.6] Reject ordering through an unknown relation
    Given the join allowlist of "/metadata-posts" includes missingRelation
    And the Post metadata has no relation named missingRelation
    When I GET "/metadata-posts?select=id&order=missingRelation(name).asc"
    Then the response status is 400
    And the error message identifies the unknown relation "missingRelation"

  @api @critical @security @negative
  Scenario: [170.7] Reject ordering by a forbidden relation column
    Given the join allowlist of "/limited-posts" permits author with allow ["name"]
    When I GET "/limited-posts?select=id&order=author(email).asc"
    Then the response status is 400
    And the error message identifies the forbidden column "email"

  @api @regression @edge-case @negative
  Scenario: [170.8] Reject ordering through a to-many relation
    When I GET "/posts?select=id&order=comments(likes).asc"
    Then the response status is 400
    And the error message identifies the unsupported to-many relation "comments"

  @api @regression @edge-case @negative
  Scenario: [170.9] A root filter does not qualify an inner embed
    When I GET "/posts?select=id,comments!inner(id)&id=eq.1"
    Then the response status is 400
    And the error message identifies the unfiltered inner embed "comments"

  @api @regression @edge-case @positive
  Scenario: [170.10] Preserve a parent with a null to-one relation
    Given the isolated optional-author fixture has post 7 with no author
    And post 1 belongs to author 1 named "Alice"
    When I GET "/optional-author-posts?select=id&id=in.(1,7)&order=author(name).asc.nullslast,id.asc"
    Then the response status is 200
    And the response body is [{"id":1},{"id":7}]

  @api @regression @positive
  Scenario: [170.11] Preserve selection and auth scope during relation ordering
    Given "/scoped-posts" has the auth filter authorId 1
    When I GET "/scoped-posts?select=id,author(name)&order=author(name).desc,id.asc" with header Prefer "count=exact"
    Then the response status is 200
    And the response ids are [1, 4]
    And each returned post has an author object with name "Alice"
    And the Content-Range header is "0-1/2"

  @api @regression @positive
  Scenario: [170.12] Order through a permitted one-to-one relation
    Given the isolated author fixture has author 1 with profile bio "Alpha"
    And author 2 has profile bio "Beta"
    When I GET "/authors?select=id&id=in.(1,2)&order=profile(bio).desc,id.asc"
    Then the response status is 200
    And the response body is [{"id":2},{"id":1}]
