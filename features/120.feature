@issue-120
Feature: Embedded column paths in @apso/crud-typeorm
  As an API developer who uses TypeORM embedded columns
  I want persist, route pinning and response shaping to accept dotted embedded paths
  So that an embedded column behaves the same as a flat column

  Background:
    Given an entity "Post" with the columns "id", "name" and an embedded "profile" with "profile.ownerId", "profile.teamId", "profile.displayName" and "profile.privateNote"

  @api @critical @positive
  Scenario: [120.1] Select a persisted embedded column path
    Given the query option persist is ["profile.displayName"]
    When I GET "/posts" with fields "name"
    Then the select list is "entity.id", "entity.profile.displayName", "entity.name"

  @api @regression @negative
  Scenario: [120.2] Drop a persisted dotted path that names no column
    Given the query option persist is ["profile.unknown"]
    When I GET "/posts" with fields "name"
    Then the select list is "entity.id", "entity.name"
    And the response status is 200

  @api @regression @edge-case
  Scenario: [120.3] Keep a hidden embedded column hidden when persist names it
    Given the column "profile.privateNote" has select false
    And the query option persist is ["profile.privateNote"]
    When I GET "/posts" with fields "name"
    Then the select list is "entity.id", "entity.name"

  @api @critical @security
  Scenario: [120.4] Pin an embedded route column on update over the body value
    Given the route "/owners/:ownerId/posts/:id" maps the param "ownerId" to the field "profile.ownerId"
    When I PATCH "/owners/1/posts/5" with body {"profile": {"ownerId": 2, "displayName": "x"}}
    Then the saved row has "profile" equal to {"ownerId": 1, "displayName": "x"}
    And the saved row has no top-level key "profile.ownerId"
    And the request body object still has "profile" equal to {"ownerId": 2, "displayName": "x"}

  @api @critical @positive
  Scenario: [120.5] Fill an embedded route column on create when the body has no embedded object
    Given the route "/owners/:ownerId/posts" maps the param "ownerId" to the field "profile.ownerId"
    When I POST "/owners/1/posts" with body {"name": "P"}
    Then the saved row has "profile" equal to {"ownerId": 1}
    And the saved row has no top-level key "profile.ownerId"

  @api @regression @edge-case
  Scenario: [120.6] Fill only a missing embedded route column on replace with allowParamsOverride
    Given the route "/owners/:ownerId/posts/:id" maps the param "ownerId" to the field "profile.ownerId"
    And routes.replaceOneBase.allowParamsOverride is true
    When I PUT "/owners/1/posts/5" with body {"profile": {"displayName": "x"}}
    Then the saved row has "profile" equal to {"ownerId": 1, "displayName": "x"}
    When I PUT "/owners/1/posts/5" with body {"profile": {"ownerId": 0}}
    Then the saved row has "profile" equal to {"ownerId": 0}
    When I PUT "/owners/1/posts/5" with body {"profile": {"ownerId": null}}
    Then the saved row has "profile" equal to {"ownerId": null}

  @api @critical @edge-case
  Scenario: [120.7] Keep a null embedded object in a mutation response when its columns are selected
    Given the saved row is {"id": 5, "name": "C", "profile": null}
    And routes.updateOneBase.returnShallow is false
    When I PATCH "/posts/5" with body {"name": "C"}
    Then the response is {"id": 5, "name": "C", "profile": null}

  @api @regression @negative
  Scenario: [120.8] Remove a null embedded object from a mutation response when no column of it is selected
    Given the saved row is {"id": 5, "name": "C", "profile": null}
    And routes.updateOneBase.returnShallow is false
    And the query option exclude is ["profile.ownerId", "profile.teamId", "profile.displayName", "profile.privateNote"]
    When I PATCH "/posts/5" with body {"name": "C"}
    Then the response is {"id": 5, "name": "C"}

  @api @critical @edge-case
  Scenario: [120.9] Keep stored embedded values on update when the body has no embedded object
    Given the route "/owners/:ownerId/posts/:id" maps the param "ownerId" to the field "profile.ownerId"
    And the stored row 5 has "profile" equal to {"ownerId": 1, "displayName": "Alice"}
    When I PATCH "/owners/1/posts/5" with body {"name": "New"}
    Then the saved row has "profile" equal to {"ownerId": 1, "displayName": "Alice"}

  @api @regression @edge-case
  Scenario: [120.10] Pin two route columns of one embedded object
    Given the route "/teams/:teamId/owners/:ownerId/posts" maps "teamId" to "profile.teamId" and "ownerId" to "profile.ownerId"
    When I POST "/teams/3/owners/1/posts" with body {"profile": {"displayName": "x"}}
    Then the saved row has "profile" equal to {"teamId": 3, "ownerId": 1, "displayName": "x"}

  @api @critical @security
  Scenario: [120.11] Ignore a flat dotted key or a non-object embedded value in the body
    Given the route "/owners/:ownerId/posts" maps the param "ownerId" to the field "profile.ownerId"
    When I POST "/owners/1/posts" with body {"profile.ownerId": 2, "profile": null}
    Then the saved row has "profile" equal to {"ownerId": 1}
    And the saved row has no top-level key "profile.ownerId"
