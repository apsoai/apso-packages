@issue-178
Feature: PostgREST projection intent and default entity preservation
  As an API developer using @apso/crud-typeorm and @apso/postgrest-request
  I want parsed requests to carry explicit root selection intent and default reads to preserve entities
  So that embed-only selections hide hydration keys without altering default entity results

  @api @smoke @positive
  Scenario: [178.1] Preserve computed properties and entity prototypes on default reads
    Given a TypeORM Post entity class has an AfterLoad property "summary", a prototype getter "upperTitle", and a RelationId "authorRefId"
    And author 1 has name "Ada" and email "ada@example.com"
    And post 10 has title "First" and authorId 1
    When PostService.getMany runs a direct PostgREST ParsedRequest with no query object, fields [], join [], and no rootSelect
    Then the returned row is an instance of the Post entity class
    And the returned row has "summary" equal to "First!"
    And the returned row has "upperTitle" equal to "FIRST"
    And the returned row has "authorRefId" equal to 1
    When PostService.getOne reads id 10 with the same ParsedRequest
    Then the returned row is an instance of the Post entity class
    And the returned row has "summary" equal to "First!"

  @api @critical @positive
  Scenario: [178.2] Record explicit root selection intent in parsed requests
    When PostgrestRequestParser.parse runs with { select: "*" }
    Then parsed.rootSelect is "wildcard", parsed.fields is [], and req.query has no "select" key
    When PostgrestRequestParser.parse runs with { select: "*,author(name)" }
    Then parsed.rootSelect is "wildcard", parsed.fields is [], parsed.join is [{"field":"author","select":["name"]}], and req.query has no "select" key
    When PostgrestRequestParser.parse runs with { select: "author(name)" }
    Then parsed.rootSelect is "none", parsed.fields is [], parsed.join is [{"field":"author","select":["name"]}], and req.query has no "select" key
    When PostgrestRequestParser.parse runs with { select: "author(*)" }
    Then parsed.rootSelect is "none", parsed.fields is [], parsed.join is [{"field":"author"}], and req.query has no "select" key
    When PostgrestRequestParser.parse runs with { select: "posts(comments(text))" }
    Then parsed.rootSelect is "none", parsed.fields is [], parsed.join is [{"field":"posts","select":[]},{"field":"posts.comments","select":["text"]}], and req.query has no "select" key
    When PostgrestRequestParser.parse runs with { select: "title" }
    Then parsed.rootSelect is undefined, parsed.fields is ["title"], and req.query has no "select" key
    When PostgrestRequestParser.parse runs with {}
    Then parsed.rootSelect is undefined, parsed.fields is [], and req.query has no "select" key
    When PostgrestRequestParser.parse runs with { select: "   " }
    Then parsed.rootSelect is undefined, parsed.fields is [], and req.query has no "select" key
    When PostgrestRequestParser.parse runs with { order: "author(name).desc" }
    Then parsed.rootSelect is undefined, parsed.fields is [], and parsed.join is [{"field":"author","sortOnly":true}]

  @api @critical @negative
  Scenario: [178.3] Exclude unrequested root fields from embed-only requests without raw query data
    Given author 1 has name "Ada" and email "ada@example.com"
    And post 10 has title "First", body "private", and authorId 1
    And each requested relation is in the join allowlist
    When PostService.getMany runs a direct PostgREST ParsedRequest with no query object, fields [], rootSelect "none", and join [{"field":"author","select":["name"]}]
    Then the response body is [{"author":{"name":"Ada"}}]
    When PostService.getOne reads id 10 with the same ParsedRequest
    Then the response body is {"author":{"name":"Ada"}}
    When PostService.getMany runs a direct PostgREST ParsedRequest with no query object, fields [], no rootSelect, and join [{"field":"author","select":["name"]}]
    Then the response body is [{"author":{"name":"Ada"}}]
    Given PostService query.persist contains "title"
    When PostService.getOne reads id 10 with no query object, fields [], rootSelect "none", and join [{"field":"author","select":["name"]}]
    Then the response body is {"title":"First","author":{"name":"Ada"}}
    And the stored post still has id 10 and authorId 1

  @api @regression @edge-case
  Scenario: [178.4] Distinguish explicit root wildcard selection from embed-only selection
    Given a TypeORM Post entity class has an AfterLoad property "summary" and a prototype getter "upperTitle"
    And author 1 has name "Ada" and email "ada@example.com"
    And post 10 has title "First", body "public", and authorId 1
    And each requested relation is in the join allowlist
    When PostService.getMany runs a direct PostgREST ParsedRequest with no query object, fields [], rootSelect "wildcard", and join [{"field":"author","select":["name"]}]
    Then the returned row is an instance of the Post entity class
    And the returned row has "id" equal to 10, "title" equal to "First", "summary" equal to "First!", and "upperTitle" equal to "FIRST"
    And the returned row "author" equals {"name":"Ada"}
    When PostService.getMany runs a direct PostgREST ParsedRequest with query { select: "*" }, fields [], rootSelect "none", and join [{"field":"author","select":["name"]}]
    Then the returned row is not an instance of the Post entity class
    And the returned row has no "upperTitle" property
    And the response body is [{"author":{"name":"Ada"}}]

  @api @regression @positive
  Scenario: [178.5] Project requested relation columns without raw query data
    Given author 1 has name "Ada" and email "ada@example.com"
    And post 10 has title "First" and authorId 1
    And comment 20 belongs to post 10 and has text "Hello"
    And comment 21 belongs to post 10 and has text "Again"
    And post 10 has many-to-many tags "red" and "blue"
    And each requested relation is in the join allowlist
    When PostService.getMany runs a direct PostgREST ParsedRequest with no query object, fields ["title"], and join [{"field":"author","select":["name"]}]
    Then the response body is [{"title":"First","author":{"name":"Ada"}}]
    When AuthorService.getMany runs a direct PostgREST ParsedRequest with no query object, fields ["name"], and join [{"field":"posts","select":[]},{"field":"posts.comments","select":["text"]}]
    Then the response body is [{"name":"Ada","posts":[{"comments":[{"text":"Hello"},{"text":"Again"}]}]}]
    When PostService.getOne reads id 10 with no query object, fields ["title"], and join [{"field":"tags","select":["name"]}]
    Then the response body is {"title":"First","tags":[{"name":"red"},{"name":"blue"}]}

  @api @critical @security
  Scenario: [178.6] Keep restricted columns out of projected responses
    Given a TypeORM Post entity class has an AfterLoad property "summary" and a prototype getter "upperTitle"
    And author 1 has name "Ada" and email "ada@example.com"
    And post 10 has title "First", body "private", and authorId 1
    And PostService query.exclude contains "body"
    And the author join allowlist permits only "name"
    When PostService.getMany runs a direct PostgREST ParsedRequest with no query object, fields [], no rootSelect, and join []
    Then the returned row is an instance of the Post entity class
    And the returned row has "summary" equal to "First!" and no "body" property
    When PostService.getMany runs a direct PostgREST ParsedRequest with no query object, fields [], rootSelect "wildcard", and join [{"field":"author"}]
    Then the returned row is an instance of the Post entity class
    And the returned row has "summary" equal to "First!" and no "body" property
    And the returned row "author" equals {"name":"Ada"}
    When PostService.getOne reads id 10 with no query object, fields ["title","body"], and join [{"field":"author","select":["email"]}]
    Then the response body is {"title":"First","author":{}}
    When PostService.getOne reads id 10 with a row that still carries "body" and a direct PostgREST default ParsedRequest
    Then the returned row has no "body" property

  @api @regression @edge-case
  Scenario: [178.7] Preserve computed properties and entity prototypes for sort-only and eager default reads
    Given a TypeORM Post entity class has an AfterLoad property "summary" and a prototype getter "upperTitle"
    And a TypeORM Author entity class has an AfterLoad property "displayLabel"
    And author 1 has name "Ada" and email "ada@example.com"
    And post 10 has title "First" and authorId 1
    And the author join allowlist permits author with eager true and no allow list
    When PostService.getMany runs a direct PostgREST ParsedRequest with no query object, fields [], no rootSelect, and join [{"field":"author","sortOnly":true}]
    Then the returned row is an instance of the Post entity class
    And the returned row has "summary" equal to "First!" and "upperTitle" equal to "FIRST"
    When PostService.getMany runs a direct PostgREST ParsedRequest with no query object, fields [], no rootSelect, and join []
    Then the returned row is an instance of the Post entity class
    And the returned row has "summary" equal to "First!"
    And the returned row "author" is an instance of the Author entity class
    And the returned row "author" has "displayLabel" equal to "Ada!"

  @api @regression @edge-case
  Scenario: [178.8] Enforce nested embedded exclusions and precedence on default and wildcard reads
    Given a Post entity has an embedded "profile" with "profile.displayName" and "profile.privateNote"
    And a Post entity has a column "secret" with select false and a primary key "id"
    And post 10 has profile {"displayName":"Ada","privateNote":"hidden"}, body "kept", and secret "hidden"
    And post 11 has profile null, body "kept", and secret "hidden"
    And PostService query.exclude contains "id", "body", "secret", and "profile.privateNote"
    And PostService query.persist contains "body" and "secret"
    When PostService.getMany runs a direct PostgREST ParsedRequest with no query object, fields [], and no rootSelect
    Then post 10 has "id" equal to 10, "body" equal to "kept", "profile" equal to {"displayName":"Ada"}, and no "secret" property
    And post 11 has "id" equal to 11, "body" equal to "kept", "profile" equal to null, and no "secret" property
    When PostService.getOne reads id 10 with a row whose "profile" is {"privateNote":"only"} and rootSelect "wildcard"
    Then the returned row has no "profile" property

  @api @regression @positive
  Scenario: [178.9] Preserve default entities and project explicit selections in recoverOne without raw query data
    Given a TypeORM soft-deletable Post entity class has an AfterLoad property "summary"
    And author 1 has name "Ada" and email "ada@example.com"
    And post 10 has title "First", authorId 1, and is soft-deleted
    And each requested relation is in the join allowlist
    When PostService.recoverOne runs for id 10 with no query object, fields [], no rootSelect, and join []
    Then the returned row is an instance of the Post entity class
    And the returned row has "summary" equal to "First!"
    When post 10 is soft-deleted again
    And PostService.recoverOne runs for id 10 with no query object, fields [], rootSelect "none", and join [{"field":"author","select":["name"]}]
    Then the returned row is not an instance of the Post entity class
    And the response body is {"author":{"name":"Ada"}}

  @api @regression @edge-case
  Scenario: [178.10] Preserve VirtualColumn values on default and wildcard reads
    Given a TypeORM Post entity class defines a VirtualColumn "titleUpper" computed by SQL
    And post 10 has title "First"
    When PostService.getOne reads id 10 with no query object, fields [], and no rootSelect
    Then the returned row is an instance of the Post entity class
    And the returned row has "titleUpper" equal to "FIRST"
    When PostService.getOne reads id 10 with no query object, fields [], and rootSelect "wildcard"
    Then the returned row is an instance of the Post entity class
    And the returned row has "titleUpper" equal to "FIRST"

  @api @critical @security
  Scenario: [178.11] Omit select-false columns and unrequested relations on default and wildcard reads
    Given a TypeORM Post entity class has a select-false column "secret" initialized to "init" and an AfterLoad property "summary"
    And a TypeORM Author entity class has a select-false column "internalNote" initialized to "note" and an AfterLoad property "displayLabel"
    And Post has relations "author" and "comments" and Author has relation "profile"
    And author 1 has name "Ada" and an attached unrequested "profile" object
    And post 10 has title "First", authorId 1, and an attached unrequested "comments" array
    And the join allowlist permits "author" with eager false and no allow list
    When PostService.getOne reads id 10 with no query object, fields [], no rootSelect, and join [{"field":"author","sortOnly":true}] with "author" still on the hydrated row
    Then the returned row is an instance of the Post entity class
    And the returned row has "summary" equal to "First!"
    And the returned row has no "secret", "comments", or "author" property
    When PostService.getOne reads id 10 with no query object, fields [], rootSelect "wildcard", and join [{"field":"author"}]
    Then the returned row is an instance of the Post entity class
    And the returned row has "summary" equal to "First!" and no "secret" or "comments" property
    And the returned row "author" is an instance of the Author entity class
    And the returned row "author" has "displayLabel" equal to "Ada!" and no "internalNote" or "profile" property
