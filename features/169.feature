@issue-169
Feature: PostgREST response column projection
  As an API client
  I want only selected readable columns in responses
  So that internal hydration keys stay inside the service

  Background:
    Given TypeORM entities use real database relations
    And each requested relation is in the join allowlist
    And author 1 has name "Ada" and email "ada@example.com"
    And post 10 has title "First" and authorId 1

  @api @smoke @positive
  Scenario: [169.1] Return only selected root and to-one columns
    When PostService.getMany runs the PostgREST query "select=title,author(name)"
    Then the response body is [{"title":"First","author":{"name":"Ada"}}]
    And the stored post still has id 10 and authorId 1

  @api @critical @positive
  Scenario: [169.2] Project to-many and nested embedded rows
    Given comment 20 belongs to post 10 and has text "Hello"
    And comment 21 belongs to post 10 and has text "Again"
    When AuthorService.getMany runs the PostgREST query "select=name,posts(title,comments(text))"
    Then the response body is [{"name":"Ada","posts":[{"title":"First","comments":[{"text":"Hello"},{"text":"Again"}]}]}]

  @api @regression @positive
  Scenario: [169.3] Project many-to-many rows and reads by ID
    Given post 10 has many-to-many tags "red" and "blue"
    When PostService.getMany runs the PostgREST query "select=title,tags(name)"
    Then the response body is [{"title":"First","tags":[{"name":"red"},{"name":"blue"}]}]
    When PostService.getOne reads id 10 with the PostgREST query "select=title,tags(name)"
    Then the response body is {"title":"First","tags":[{"name":"red"},{"name":"blue"}]}

  @api @regression @edge-case
  Scenario: [169.4] Keep parents with empty filtered embeds
    When AuthorService.getMany runs the PostgREST query "select=name,posts(title)&posts.title=eq.Missing"
    Then the response body is [{"name":"Ada","posts":[]}]
    When AuthorService.getMany runs the PostgREST query "select=name,posts!inner(title)&posts.title=eq.Missing"
    Then the response body is []

  @api @critical @negative
  Scenario: [169.5] Reject unknown selected columns
    When PostService.getMany runs the PostgREST query "select=missing"
    Then the call throws BadRequestException
    And the error says "Unknown column 'missing' in select"
    When PostService.getOne reads id 10 with the PostgREST query "select=title,author(missing)"
    Then the call throws BadRequestException
    And the error says "Unknown column 'missing' in embed 'author'"

  @api @critical @security
  Scenario: [169.6] Exclude restricted columns from requested projections
    Given PostService query.exclude contains "body"
    And the author join allowlist permits only "name"
    And post 10 has body "private"
    When PostService.getMany runs the PostgREST query "select=title,body,author(name,email)"
    Then the response body is [{"title":"First","author":{"name":"Ada"}}]
    When PostService.getOne reads id 10 with the PostgREST query "select=title,body,author(email)"
    Then the response body is {"title":"First","author":{}}

  @api @regression @positive
  Scenario: [169.7] Keep selected keys and existing root aliases
    When PostService.getMany runs the PostgREST query "select=id,label:title,author(name)"
    Then the response body is [{"id":10,"label":"First","author":{"name":"Ada"}}]
    When PostService.getOne reads id 10 with the PostgREST query "select=id,title"
    Then the response body is {"id":10,"title":"First"}

  @api @regression @edge-case
  Scenario: [169.8] Retain null relations and restricted collection membership
    Given post 11 has title "Orphan" and no author
    And the author posts join allowlist permits only "title"
    When PostService.getOne reads id 11 with the PostgREST query "select=title,author(name)"
    Then the response body is {"title":"Orphan","author":null}
    When AuthorService.getMany runs the PostgREST query "select=name,posts(body)"
    Then the response body is [{"name":"Ada","posts":[{}]}]

  @api @regression @positive
  Scenario: [169.9] Keep default readable projections
    Given PostService query.exclude contains "body"
    When PostService.getOne reads id 10 without a select parameter
    Then the response has a number "id"
    And the response has title "First"
    And the response has no key "body"
    When PostService.getOne reads id 10 with the PostgREST query "select=*"
    Then the response equals the response without a select parameter
