@issue-134
Feature: Stop the recover when the entity metadata read fails
  As a developer whose @apso/crud controller sets query.softDelete to true
  I want recoverOne to stop when it cannot read the delete-date column
  So that a recover call never writes a live row without the delete-date guard

  @api @smoke @positive
  Scenario: [134.1] Recover a soft-deleted row and clear its deletedAt
    Given the @apso/crud app mounts Memo at "/memos" with query.softDelete true, a @DeleteDateColumn deletedAt, an @UpdateDateColumn updatedAt and a @VersionColumn version
    And memo 1 has authorId 1, text "mine", version 1 and updatedAt "2020-01-01T00:00:00.000Z"
    And memo 1 is soft-deleted through the repository
    When I PATCH "/memos/1/recover" on the @apso/crud app
    Then the response status is 200
    And the response body has id 1, authorId 1, text "mine" and deletedAt null
    And the stored memo 1 has deletedAt null

  @api @critical @positive
  Scenario: [134.2] Recover a row that is not deleted and keep all its stored values
    Given the @apso/crud app mounts Memo at "/memos" with query.softDelete true, a @DeleteDateColumn deletedAt, an @UpdateDateColumn updatedAt and a @VersionColumn version
    And memo 1 has authorId 1, text "mine", version 1 and updatedAt "2020-01-01T00:00:00.000Z"
    When I PATCH "/memos/1/recover" on the @apso/crud app
    Then the response status is 200
    And the response body has id 1, authorId 1, text "mine", deletedAt null, version 1 and updatedAt "2020-01-01T00:00:00.000Z"
    And the stored memo 1 has deletedAt null, version 1 and updatedAt "2020-01-01T00:00:00.000Z"

  @api @critical @negative
  Scenario: [134.3] Reject the recover and run no restore when the entity metadata read fails
    Given a TypeOrmCrudService whose repository.metadata read throws the error 'No metadata for "TestEntity" was found.'
    And the row with id 1 is found
    When recoverOne runs for id 1
    Then recoverOne rejects with the error 'No metadata for "TestEntity" was found.'
    And the row lookup ran one time before the error
    And manager.restore is not called

  @api @regression @edge-case
  Scenario: [134.4] Restore by primary key only when the entity has no delete-date column
    Given a TypeOrmCrudService whose entity metadata has no deleteDateColumn
    And the row with id 1 is found
    When recoverOne runs for id 1
    Then manager.restore is called with the criteria {"id":1} and no other key
