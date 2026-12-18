@issue-118
Feature: Recover a row that is not deleted without a change to its stored values
  As a developer whose @apso/crud controller sets query.softDelete to true
  I want PATCH /:id/recover to leave a live row as it is
  So that a recover call never changes the updatedAt or version of a row that is not deleted

  @api @critical @edge-case
  Scenario: [118.1] Recover a row that is not deleted and keep all its stored values
    Given the @apso/crud app mounts Memo at "/memos" with query.softDelete true, a @DeleteDateColumn deletedAt, an @UpdateDateColumn updatedAt and a @VersionColumn version
    And memo 1 has authorId 1, text "mine", version 1 and updatedAt "2020-01-01T00:00:00.000Z"
    When I PATCH "/memos/1/recover" on the @apso/crud app
    Then the response status is 200
    And the response body has id 1, authorId 1, text "mine", deletedAt null, version 1 and updatedAt "2020-01-01T00:00:00.000Z"
    And the stored memo 1 has deletedAt null, version 1 and updatedAt "2020-01-01T00:00:00.000Z"

  @api @regression @edge-case
  Scenario: [118.2] Recover the same row two times and keep the values from the first recover
    Given the @apso/crud app mounts Memo at "/memos" with query.softDelete true, a @DeleteDateColumn deletedAt, an @UpdateDateColumn updatedAt and a @VersionColumn version
    And memo 1 has authorId 1, text "mine", version 1 and updatedAt "2020-01-01T00:00:00.000Z"
    And memo 1 is soft-deleted through the repository
    When I PATCH "/memos/1/recover" on the @apso/crud app
    And I record the stored version and updatedAt of memo 1
    And I PATCH "/memos/1/recover" on the @apso/crud app
    Then both responses have status 200
    And the stored memo 1 has the recorded version and the recorded updatedAt
    And the second response body has the recorded version and the recorded updatedAt

  @api @smoke @positive
  Scenario: [118.3] Recover a soft-deleted row and clear its deletedAt
    Given the @apso/crud app mounts Memo at "/memos" with query.softDelete true, a @DeleteDateColumn deletedAt, an @UpdateDateColumn updatedAt and a @VersionColumn version
    And memo 1 has authorId 1, text "mine", version 1 and updatedAt "2020-01-01T00:00:00.000Z"
    And memo 1 is soft-deleted through the repository
    When I PATCH "/memos/1/recover" on the @apso/crud app
    Then the response status is 200
    And the response body has id 1, authorId 1, text "mine" and deletedAt null
    And the stored memo 1 has deletedAt null
    And GET "/memos/1" answers 200

  @api @critical @negative
  Scenario: [118.4] Answer 404 when recovering a row that does not exist
    Given the @apso/crud app mounts Memo at "/memos" with query.softDelete true, a @DeleteDateColumn deletedAt, an @UpdateDateColumn updatedAt and a @VersionColumn version
    And memo 1 has authorId 1, text "mine", version 1 and updatedAt "2020-01-01T00:00:00.000Z"
    When I PATCH "/memos/999/recover" on the @apso/crud app
    Then the response status is 404
    And the response body is {"statusCode":404,"message":"Memo not found","error":"Not Found"}

  @api @regression @edge-case
  Scenario: [118.5] Recover a soft-deleted row when fields leaves out deletedAt
    Given the @apso/crud app mounts Memo at "/memos" with query.softDelete true, a @DeleteDateColumn deletedAt, an @UpdateDateColumn updatedAt and a @VersionColumn version
    And memo 1 has authorId 1, text "mine", version 1 and updatedAt "2020-01-01T00:00:00.000Z"
    And memo 1 is soft-deleted through the repository
    When I PATCH "/memos/1/recover?fields=text" on the @apso/crud app
    Then the response status is 200
    And the response body has id 1 and text "mine"
    And the stored memo 1 has deletedAt null

  @api @regression @edge-case
  Scenario: [118.6] Keep the stored values of a live row when fields leaves out deletedAt
    Given the @apso/crud app mounts Memo at "/memos" with query.softDelete true, a @DeleteDateColumn deletedAt, an @UpdateDateColumn updatedAt and a @VersionColumn version
    And memo 1 has authorId 1, text "mine", version 1 and updatedAt "2020-01-01T00:00:00.000Z"
    When I PATCH "/memos/1/recover?fields=text" on the @apso/crud app
    Then the response status is 200
    And the stored memo 1 has deletedAt null, version 1 and updatedAt "2020-01-01T00:00:00.000Z"

  @api @regression @edge-case
  Scenario: [118.7] Keep the restore call for an entity with no @DeleteDateColumn
    Given a TypeOrmCrudService whose entity metadata has no deleteDateColumn
    And the row with id 1 is found
    When recoverOne runs for id 1
    Then manager.restore is called with the criteria {"id":1} and no other key
