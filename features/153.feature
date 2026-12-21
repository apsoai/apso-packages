@issue-153
Feature: parity-harness runs @apso/crud with PostgREST only
  As an apso-packages maintainer
  I want the parity harness to test only the @apso/crud app with PostgREST
  So that the harness no longer depends on @nestjsx/crud

  @api @smoke @positive
  Scenario: [153.1] Embed an allowlisted relation on an app that accepts PostgREST only
    Given the harness boots one @apso/crud app after setAcceptedDialects(['postgrest'])
    When AuthorService.getMany runs the PostgREST embed "select=id,posts(id,title)" with the join allowlist "posts"
    Then each returned author has a "posts" array

  @api @critical @security
  Scenario: [153.2] Refuse a PostgREST embed when the join allowlist is empty
    Given the harness boots one @apso/crud app after setAcceptedDialects(['postgrest'])
    When AuthorService.getMany runs the PostgREST embed "select=id,posts(id,title)" with an empty join allowlist
    Then the call throws BadRequestException
    And the error says "'posts' cannot be embedded here. Embeddable relations: none."

  @api @critical @security
  Scenario: [153.3] Refuse a PostgREST embed of a relation that the join allowlist omits
    Given the harness boots one @apso/crud app after setAcceptedDialects(['postgrest'])
    When AuthorService.getMany runs the PostgREST embed "select=id,posts(id,title)" with the join allowlist "posts.comments"
    Then the call throws BadRequestException
    And the error says "'posts' cannot be embedded here. Embeddable relations: posts.comments."

  @api @critical @security
  Scenario: [153.4] Refuse a nested embed outside the scoped controller allowlist over HTTP
    Given the harness boots one @apso/crud app after setAcceptedDialects(['postgrest'])
    When I GET "/scoped-authors?select=id,posts(id,comments(id))"
    Then the response status is 400
    And the error says "'posts.comments' cannot be embedded here. Embeddable relations: posts."

  @api @critical @negative
  Scenario: [153.5] Fail the check when the harness package.json lists an @nestjsx/ package
    Given the file "typescript/parity-harness/package.json"
    When the test reads its "dependencies" and "devDependencies" keys
    Then no key starts with "@nestjsx/"
    And no file in "typescript/parity-harness/src" imports a module that starts with "@nestjsx/"

  @api @regression @negative
  Scenario: [153.6] Return 400 for an empty bulk create on the @apso/crud app
    Given the harness boots one @apso/crud app after setAcceptedDialects(['postgrest'])
    When I POST "/authors/bulk" with body {"bulk": []}
    Then the response status is 400
    And the response body is {"statusCode": 400, "message": ["bulk should not be empty"], "error": "Bad Request"}

  @api @regression @negative
  Scenario: [153.7] Return 400 for a nestjsx join query on the PostgREST-only app
    Given the harness boots one @apso/crud app after setAcceptedDialects(['postgrest'])
    When I GET "/authors?join=posts"
    Then the response status is 400
    And the error starts with "The 'join' query parameter is nestjsx syntax"

  @api @regression @positive
  Scenario: [153.8] Echo a created author on the @apso/crud app
    Given the harness boots one @apso/crud app after setAcceptedDialects(['postgrest'])
    When I POST "/authors" with body {"name": "Eve", "email": "eve@example.com", "age": 33, "active": true, "plan": "Pro"}
    Then the response status is 201
    And the response body is that body with the number "id"

  @api @regression @positive
  Scenario: [153.9] Echo a replaced author on the @apso/crud app
    Given the harness boots one @apso/crud app after setAcceptedDialects(['postgrest'])
    When I PUT "/authors/1" with body {"name": "Ada Updated", "email": "ada2@example.com", "age": 37, "active": false, "plan": "Team"}
    Then the response status is 200
    And the response body is that body with "id" 1

  @api @regression @positive
  Scenario: [153.10] Echo a bulk-created author on the @apso/crud app
    Given the harness boots one @apso/crud app after setAcceptedDialects(['postgrest'])
    When I POST "/authors/bulk" with body {"bulk": [{"name": "Zed", "email": "zed@example.com", "age": 40, "active": true, "plan": "Free"}]}
    Then the response status is 201
    And the response body is an array of 1 row that matches the bulk row with the number "id"

  @api @regression @positive
  Scenario: [153.11] Return embedded posts over HTTP on the PostgREST-only app
    Given the harness boots one @apso/crud app after setAcceptedDialects(['postgrest'])
    When I GET "/authors?select=id,posts(id,title)&limit=2"
    Then the response status is 200
    And the response body is [{"id": 1, "posts": [{"id": 1, "title": "Intro to CRUD"}, {"id": 2, "title": "Advanced Joins"}]}, {"id": 2, "posts": [{"id": 3, "title": "Draft thoughts"}]}]
