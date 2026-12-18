@issue-106
Feature: @apso/crud honors query.exclude, query.persist, query.cache, allowParamsOverride and returnShallow
  As a service developer who configures generated CRUD controllers with @Crud options
  I want the five options @apso/crud accepts to behave as they do in @nestjsx/crud 4.5.0
  So that a hidden column stays hidden, a cached read is cached and a route parameter cannot be overwritten from the body

  Background:
    Given the crud-parity harness boots the @nestjsx/crud 4.5.0 app and the @apso/crud app with the same @Crud options on freshly seeded schemas
    And controller "/excluded-authors" serves Author with query.exclude ["email"], query.persist ["active"] and query.join {"profile": {"eager": false}}

  @api @smoke @positive
  Scenario: [106.1] Leave an excluded field out of every read
    When I GET "/excluded-authors", "/excluded-authors/1" and "/excluded-authors?join=profile" on both apps
    Then each response status is 200
    And no returned row has an "email" field
    And every returned row has the fields "id", "name", "active" and "age"
    And every row of the joined list has a "profile" object
    And the @apso/crud body equals the @nestjsx/crud body after key sorting

  @api @critical @negative
  Scenario: [106.2] Leave an excluded field out when the request names it in fields
    When I GET "/excluded-authors?fields=name,email" and "/excluded-authors/1?fields=email" on both apps
    Then each response status is 200
    And no returned row has an "email" field
    And every row of the list has exactly the fields "id", "name" and "active"
    And the single row has exactly the fields "id" and "active"
    And the @apso/crud body equals the @nestjsx/crud body after key sorting
    When I GET "/excluded-authors?select=name,email" on the @apso/crud app with header "X-Crud-Dialect: postgrest"
    Then the response status is 200
    And no returned row has an "email" field

  @api @regression @positive
  Scenario: [106.3] Return a persisted field when the request does not name it in fields
    When I GET "/excluded-authors?fields=name" on both apps
    Then the response status is 200
    And every returned row has exactly the fields "id", "name" and "active"
    And the row with id 3 has "active" false
    And the @apso/crud body equals the @nestjsx/crud body after key sorting

  @api @regression @positive
  Scenario: [106.4] Cache a list query for the configured time
    Given controller "/cached-posts" serves Post with query.cache 60000
    And the @apso/crud app's DataSource is built with cache true
    When I GET "/cached-posts?filter=id||$eq||1" and "/cached-posts?filter=id||$eq||1&page=1"
    And SQL sets the title of post 1 to "Changed behind the cache"
    And I GET both URLs again within 60000 ms
    Then the bare list has one row with title "Notes on the Engine"
    And the paginated response's data has one row with title "Notes on the Engine"

  @api @regression @positive
  Scenario: [106.10] Cache a single-row read for the configured time
    Given controller "/cached-posts" serves Post with query.cache 60000
    And the @apso/crud app's DataSource is built with cache true
    When I GET "/cached-posts/1"
    And SQL sets the title of post 1 to "Changed behind the cache"
    And I GET "/cached-posts/1" again within 60000 ms
    Then the second response has title "Notes on the Engine"

  @api @regression @edge-case
  Scenario: [106.5] Skip the cache when the request sends cache=0
    Given controller "/cached-posts" serves Post with query.cache 60000
    And the @apso/crud app's DataSource is built with cache {"alwaysEnabled": true}
    And I GET "/cached-posts?filter=id||$eq||1" and "/cached-posts/1" once so both results are cached
    When SQL sets the title of post 1 to "Changed behind the cache"
    And I GET "/cached-posts?filter=id||$eq||1&cache=0" and "/cached-posts/1?cache=0"
    Then the list has one row with title "Changed behind the cache"
    And the single row has title "Changed behind the cache"

  @api @critical @security
  Scenario: [106.6] Keep the route parameter's value when the body sends a different one
    Given controller "/authors/:authorId/posts" serves Post with params authorId (field "authorId", type number) and id (field "id", type number, primary)
    And allowParamsOverride is not set on updateOneBase or replaceOneBase
    When I PATCH "/authors/1/posts/1" with body {"authorId": 2, "views": 7} on both apps
    Then the response status is 200
    And the response has "authorId" 1 and "views" 7
    And post 1 is stored with authorId 1 and views 7 on both apps
    When I PATCH "/authors/1/posts/1" with body {"author": {"id": 2}, "views": 9} on the @apso/crud app
    Then the response status is 200
    And post 1 is stored with authorId 1 and views 9
    When I PUT "/authors/1/posts/4" with body {"title": "engine internals", "body": null, "views": 11, "published": false, "authorId": 2, "createdAt": "2026-03-20T08:15:00.000Z", "score": "10.50"} on both apps
    Then the response status is 200
    And post 4 is stored with authorId 1 and views 11 on both apps

  @api @regression @positive
  Scenario: [106.7] Let the body override a route parameter when allowParamsOverride is on
    Given controller "/override-authors/:authorId/posts" serves Post with the same params, routes.updateOneBase.allowParamsOverride true and routes.replaceOneBase.allowParamsOverride true
    When I PATCH "/override-authors/1/posts/1" with body {"authorId": 2} on both apps
    Then post 1 is stored with authorId 2 on both apps
    And the @apso/crud response status is 200 with "authorId" 2
    When I PUT "/override-authors/1/posts/4" with body {"title": "engine internals", "body": null, "views": 12, "published": false, "authorId": 3, "createdAt": "2026-03-20T08:15:00.000Z", "score": "10.50"} on both apps
    Then post 4 is stored with authorId 3 and views 12 on both apps
    When I PATCH "/override-authors/1/posts/5" with body {"id": 3, "views": 8} on the @apso/crud app after setting post 5's authorId to 1
    Then the response status is 200
    And post 5 is stored with views 8
    And post 3 keeps views 999 and authorId 3

  @api @critical @security
  Scenario: [106.9] Leave an excluded field out of a mutation response when returnShallow is off
    When I POST "/excluded-authors" with body {"name": "Barbara Liskov", "email": "barbara@example.com", "active": true, "age": 86} on both apps
    Then the response status is 201
    And the response has no "email" field
    And the stored author row has email "barbara@example.com"
    When I PATCH "/excluded-authors/1" with body {"age": 37} on both apps
    Then the response status is 200
    And the response has no "email" field
    When I PUT "/excluded-authors/3" with body {"name": "Alan Turing", "email": "turing@example.com", "active": false, "age": 41} on both apps
    Then the response status is 200
    And the response has no "email" field
    And the stored author 3 has email "turing@example.com"
    And for each of the three requests the @apso/crud body equals the @nestjsx/crud body after key sorting

  @api @regression @positive
  Scenario: [106.8] Return the saved row without a second read when returnShallow is on
    Given controller "/shallow-authors" serves Author with query.exclude ["email"] and returnShallow true on createOneBase, updateOneBase and replaceOneBase
    And the @apso/crud app's DataSource logs every SQL statement
    When I POST "/shallow-authors" with body {"name": "Edsger Dijkstra", "email": "edsger@example.com", "active": false, "age": 72} on both apps
    Then the response status is 201
    And the response has "email" "edsger@example.com"
    And the @apso/crud log has no SELECT from "authors" after the INSERT for that request
    When I PATCH "/shallow-authors/2" with body {"age": 86} on both apps
    Then the response status is 200
    And the response has "email" "GRACE@example.com"
    And the @apso/crud log has no SELECT from "authors" after the UPDATE for that request
    When I PUT "/shallow-authors/3" with body {"name": "alan turing", "email": "alan@example.com", "active": false, "age": 42} on both apps
    Then the response status is 200
    And the response has "email" "alan@example.com"
    And for each of the three requests the @apso/crud body equals the @nestjsx/crud body after key sorting
