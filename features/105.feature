@issue-105
Feature: Recover a soft-deleted row at PATCH /:id/recover
  As a developer whose @apso/crud controller sets query.softDelete to true
  I want PATCH /:id/recover to restore a soft-deleted row
  So that a deleted record can be brought back through the API instead of answering 500

  Background:
    Given the parity apps mount Memo, an entity with a @DeleteDateColumn deletedAt, at "/memos" and at "/scoped-memos" with the auth filter authorId 1
    And the @apso/crud memo controllers set query.softDelete to true
    And memo 1 has authorId 1 and text "mine"
    And memo 2 has authorId 2 and text "theirs"

  @api @smoke @positive
  Scenario: [105.1] Recover a soft-deleted row
    Given memo 1 is soft-deleted through the repository
    When I PATCH "/memos/1/recover" on the @apso/crud app
    Then the response status is 200
    And the response body has id 1, authorId 1, text "mine" and deletedAt null
    And the stored memo 1 has deletedAt null
    And GET "/memos/1" answers 200

  @api @critical @negative
  Scenario: [105.2] Answer 404 when recovering a row that does not exist
    When I PATCH "/memos/999/recover" on the @apso/crud app
    Then the response status is 404
    And the response body is {"statusCode":404,"message":"Memo not found","error":"Not Found"}

  @api @regression @edge-case
  Scenario: [105.3] Offer no recover route when soft delete is off
    Given a controller whose query sets no softDelete
    And a controller whose query sets softDelete to false
    Then neither controller has a recoverOneBase route
    And a controller whose query sets softDelete to true has the route ":id/recover"
    When I PATCH "/posts/1/recover" on the @nestjsx/crud 4.5.0 app and on the @apso/crud app
    Then both responses have status 404 and the same body

  @api @critical @security
  Scenario: [105.4] Refuse to recover a row outside the caller's auth filter
    Given memo 1 and memo 2 are soft-deleted through the repository
    When I PATCH "/scoped-memos/2/recover" on the @apso/crud app
    Then the response status is 404
    And the stored memo 2 still has a deletedAt value
    When I PATCH "/scoped-memos/1/recover" on the @apso/crud app
    Then the response status is 200
    And the stored memo 1 has deletedAt null

  @api @regression @edge-case
  Scenario: [105.5] Recovering a row that is not deleted answers 200 and changes nothing
    Given memo 1 is soft-deleted through the repository
    When I PATCH "/memos/1/recover" on the @apso/crud app twice
    Then both responses have status 200
    And the second response body has id 1 and deletedAt null

  @api @regression @positive
  Scenario: [105.6] Both apps hide a soft-deleted row from reads
    Given memo 1 is soft-deleted through the repository in both apps
    When I GET "/memos/1" on the @nestjsx/crud 4.5.0 app and on the @apso/crud app
    Then both responses have status 404 and the same body
    When I GET "/memos" on both apps
    Then both responses have status 200 and the same body, which does not contain memo 1
