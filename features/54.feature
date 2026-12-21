@issue-54
Feature: PostgREST array and range operators cs, cd and ov
  As a developer who calls a generated Apso API with PostgREST filters
  I want the cs, cd and ov operators on array and range columns
  So that I can filter rows by array membership and range overlap

  Background:
    Given the crud-parity app serves "/listings" and "/scoped-listings" over the seeded "listings" table
    And the "listings" rows are:
      | id | authorId | tags         | period  |
      | 1  | 1        | {red,blue}   | [1,10)  |
      | 2  | 2        | {red}        | [5,15)  |
      | 3  | 1        | {}           | [20,30) |
      | 4  | 2        | {blue,green} | [12,18) |
      | 5  | 1        | {green}      | [30,40) |

  @api @smoke @positive
  Scenario: [54.1] Return rows whose array column contains all listed values with cs
    When I GET "/listings?tags=cs.{red,blue}&order=id.asc"
    Then the response status is 200
    And the response ids are [1]

  @api @critical @positive
  Scenario: [54.2] Return rows whose array column is contained in the listed values with cd
    When I GET "/listings?tags=cd.{red,blue}&order=id.asc"
    Then the response status is 200
    And the response ids are [1, 2, 3]

  @api @critical @positive
  Scenario: [54.3] Return rows whose array column overlaps the listed values with ov
    When I GET "/listings?tags=ov.{blue,green}&order=id.asc"
    Then the response status is 200
    And the response ids are [1, 4, 5]

  @api @regression @positive
  Scenario: [54.4] Return rows whose range column overlaps a range literal with ov
    When I GET "/listings?period=ov.[8,13)&order=id.asc"
    Then the response status is 200
    And the response ids are [1, 2, 4]
    When I GET "/listings?period=ov.[10,12)&order=id.asc"
    Then the response status is 200
    And the response ids are [2]

  @api @regression @positive
  Scenario: [54.5] Negate an array operator with not.cs
    When I GET "/listings?tags=not.cs.{red}&order=id.asc"
    Then the response status is 200
    And the response ids are [3, 4, 5]

  @api @regression @positive
  Scenario: [54.6] Apply cs inside an or=() group
    When I GET "/listings?or=(tags.cs.{red,blue},id.eq.5)&order=id.asc"
    Then the response status is 200
    And the response ids are [1, 5]

  @api @regression @positive
  Scenario: [54.7] Return the same rows for the nestjsx s= form of the contains operator
    When I GET "/listings?s={\"tags\":{\"$cs\":[\"red\"]}}&sort=id,ASC"
    And I GET "/listings?tags=cs.{red}&order=id.asc"
    Then both responses have status 200
    And both responses have ids [1, 2]

  @api @critical @negative
  Scenario: [54.8] Reject a cs value that is not an array or range literal with status 400
    When I GET "/listings?tags=cs.red"
    Then the response status is 400
    And the error says "cs"
    And no SQL error text is in the response body

  @api @regression @edge-case
  Scenario: [54.9] Match an empty array literal with cd
    When I GET "/listings?tags=cd.{}&order=id.asc"
    Then the response status is 200
    And the response ids are [3]

  @api @critical @security
  Scenario: [54.10] Bind a cs value with SQL text as a parameter and return no extra rows
    When I GET "/listings?tags=cs.{\"red') OR 1=1; DROP TABLE listings; --\"}"
    Then the response status is 200
    And the response is an empty array
    When I GET "/listings?order=id.asc"
    Then the response ids are [1, 2, 3, 4, 5]

  @api @critical @security
  Scenario: [54.11] Keep the auth filter on a request that uses ov
    Given "/scoped-listings" has the CrudAuth filter authorId = 1
    When I GET "/scoped-listings?tags=ov.{red,blue,green}&order=id.asc"
    Then the response status is 200
    And the response ids are [1, 5]
    And no row has authorId 2

  @api @regression @negative
  Scenario: [54.12] Reject a range literal that Postgres cannot read as int4range with status 400
    When I GET "/listings?period=ov.[a,b)"
    Then the response status is 400
    And the error says "Invalid filter value or operator for the column type"

  @api @regression @edge-case
  Scenario: [54.13] Match no rows for ov with the empty range literal
    When I GET "/listings?period=ov.empty&order=id.asc"
    Then the response status is 200
    And the response is an empty array

  @api @regression @positive
  Scenario: [54.14] Return rows whose range column contains a range literal with cs
    When I GET "/listings?or=(period.cs.\"[6,8)\",id.eq.5)&order=id.asc"
    Then the response status is 200
    And the response ids are [1, 2, 5]
