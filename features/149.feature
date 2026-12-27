@issue-149
Feature: PostgREST-only query parsing in @apso/crud
  As a consumer of @apso/crud
  I want every read request to parse as PostgREST only without dialect selection or X-Crud-Dialect
  So that @apso/crud drops the nestjsx dialect and the @apso/crud-request dependency

  @api @smoke @positive
  Scenario: [149.1] Parse age=gt.30&select=id,posts(title) on a route with no dialect option
    Given a @Crud route with no dialects option
    When I send a GET request with query "age=gt.30&select=id,posts(title)"
    Then the interceptor stores parsed fields ["id"]
    And the interceptor stores parsed filter [{"field":"age","operator":"$gt","value":30}]
    And the interceptor stores parsed join [{"field":"posts","select":["title"]}]
    And the interceptor sets parsed dialect to "postgrest"

  @api @critical @negative
  Scenario: [149.2] Answer 400 to filter=age||$gt||30 and name the PostgREST form
    Given a @Crud route with no dialects option
    When I send a GET request with query "filter=age||$gt||30"
    Then the interceptor throws BadRequestException
    And the error says "The 'filter' query parameter is nestjsx syntax, and this route accepts the PostgREST query syntax only. Use a column filter, for example age=gt.30 in place of filter=age||$gt||30."

  @api @regression @edge-case
  Scenario: [149.3] Return a bare JSON array for a list request with no query parameters
    Given a @Crud route with no dialects option and alwaysPaginate true
    When the interceptor parses a GET request with no query parameters
    And TypeOrmCrudService.getMany runs with that parsed request
    Then the response body is a bare JSON array
    And the response body has no "data" envelope key

  @api @regression @edge-case
  Scenario: [149.4] Give the same result with and without the header X-Crud-Dialect: nestjsx
    Given a @Crud route with no dialects option
    When I send a GET request with query "age=gt.30&select=id" and no X-Crud-Dialect header
    And I send a GET request with query "age=gt.30&select=id" and header "X-Crud-Dialect: nestjsx"
    And I send a GET request with query "age=gt.30&select=id" and header "X-Crud-Dialect: graphql"
    Then all three parsed requests are equal
    And no request throws BadRequestException

  @api @regression @edge-case
  Scenario: [149.5] Send no X-Crud-Dialect response header for a read
    Given a @Crud route with no dialects option
    When I send a GET request with query "select=id"
    And I send a GET request with no query parameters
    Then the response sets no "X-Crud-Dialect" header on either read

  @api @critical @security
  Scenario: [149.6] Apply the auth filter and the embed allowlist to a PostgREST read
    Given a @Crud route with auth filter {"authorId":{"$eq":1}} and join allowlist {"posts":{}}
    When I send a GET request with query "authorId=eq.2&select=id"
    Then the parsed search equals {"$and":[{"authorId":{"$eq":1}},{"authorId":{"$eq":2}}]}
    When I send a GET request with query "select=id,secret(id)"
    And TypeOrmCrudService.getMany runs with that parsed request
    Then the call throws BadRequestException
    And the error says "'secret' cannot be embedded here. Embeddable relations: posts."

  @api @regression @negative
  Scenario: [149.7] Fail the type check when @Crud options contain dialects
    Given a TypeScript consumer file with "@Crud({ model: { type: Item }, dialects: ['postgrest'] })"
    When "tsc --noEmit" runs against the built packages
    Then the exit code is non-zero
    And the compiler output names "dialects"
    And a TypeScript consumer file with "const o: CrudRequestOptions = { dialects: ['postgrest'] }" also fails "tsc --noEmit"

  @api @regression @positive
  Scenario: [149.8] Document only PostgREST query parameters on read routes
    Given a @Crud controller with a model that has columns "id" and "name" and join {"posts":{}}
    When the test reads the Swagger parameter metadata on "getMany" and "getOne"
    Then "getMany" documents query parameters ["select","order","limit","offset","or","and","id","name","embedded"]
    And "getMany" omits query parameters ["fields","filter","s","sort","join","page","per_page","cache"]
    And "getMany" documents a 200 response array schema and a 206 response array schema
    And "getOne" documents only query parameter ["select"]

  @api @regression @negative
  Scenario: [149.9] Omit removed dialect exports and @apso/crud-request re-exports from @apso/crud
    Given the module "typescript/packages/crud/src/index.ts" and file "typescript/packages/crud/package.json"
    When the test inspects the runtime exports of "@apso/crud"
    Then the exports omit ["detectDialect","resolveDialect","setAcceptedDialects","ALL_DIALECTS","CrudRequestParser","createRequestParser","parseRequest"]
    And the declaration output omits "export type { Dialect }" and "export { Dialect }"
    And "typescript/packages/crud/package.json" omits "@apso/crud-request" from dependencies
    And no source file in "crud", "crud-core", or "crud-typeorm" imports "@apso/crud-request"

  @api @regression @edge-case
  Scenario: [149.10] Accept PostgREST or=(...) and column filters named page, sort, or s
    Given a @Crud route with no dialects option
    When I send a GET request with query "or=(age.lt.18,age.gt.65)"
    And I send a GET request with query "page=eq.2&sort=is.null&s=not.in.(a,b)"
    Then neither request throws BadRequestException
    And both requests set parsed dialect to "postgrest"

  @api @regression @edge-case
  Scenario: [149.11] Apply PostgREST paging and header rules to a read without X-Crud-Dialect
    Given a @Crud route with no dialects option
    When I send a GET request with header "Accept: application/vnd.pgrst.object+json"
    Then the interceptor throws BadRequestException
    When I send a GET request with header "Range: 2-3"
    Then the interceptor stores offset 2 and limit 2
    When I send a GET request with query "limit=2" and header "Prefer: count=planned"
    And the engine records range offset 0, rows 2, and total 6
    Then the response sets header "Content-Range" to "0-1/6"
    And the response sets header "Preference-Applied" to "count=exact"
    And the response status is 206

  @api @regression @negative
  Scenario: [149.12] Answer 400 to each remaining nestjsx query parameter and name its PostgREST equivalent
    Given a @Crud route with no dialects option
    When I send a GET request with each of "fields=id", "or=age||$lt||18", "join=posts", "sort=age,DESC", "s={\"age\":30}", "per_page=10", "page=2", and "cache=0"
    Then each request throws BadRequestException
    And each error matches "The '<key>' query parameter is nestjsx syntax, and this route accepts the PostgREST query syntax only. Use <equivalent>."

  @api @regression @positive
  Scenario: [149.13] Set major release versions and keep the crud-request directory
    Given the package manifests for "@apso/crud", "@apso/crud-core", and "@apso/crud-typeorm"
    When the test reads each manifest version
    Then each manifest version is "2.0.0"
    And the directory "typescript/packages/crud-request" still exists

  @api @critical @negative
  Scenario: [149.14] Map malformed PostgREST queries to 400 with aligned @apso/postgrest-request and @apso/crud-core
    Given the packed packages "@apso/crud", "@apso/postgrest-request", "@apso/crud-typeorm", and "@apso/crud-core" with no "@apso/crud-request"
    And "@apso/postgrest-request/package.json" has version "2.0.0" and dependency "@apso/crud-core" "^2.0.0"
    And "@apso/crud/package.json" has dependency "@apso/postgrest-request" "^2.0.0"
    When CrudRequestInterceptor parses query "age=bogus.1" using the built packages
    Then the interceptor throws BadRequestException
    And the error status is 400

  @api @critical @edge-case
  Scenario: [149.15] Enforce PostgREST-only rules on HEAD and write methods while keeping paging headers read-only
    Given a @Crud route with no dialects option
    When I send a "POST", "PATCH", "PUT", or "DELETE" request with query "filter=age||$gt||30"
    Then each request throws BadRequestException
    When I send a "PATCH" request with query "likes=eq.0" and header "X-Crud-Dialect: nestjsx"
    Then the interceptor stores parsed filter [{"field":"likes","operator":"$eq","value":0}]
    And the response sets no "X-Crud-Dialect" header
    When I send a "POST", "PATCH", "PUT", or "DELETE" request with headers "Accept: application/vnd.pgrst.object+json", "Range: 2-3", and "Prefer: count=exact"
    Then no request throws BadRequestException
    And each request keeps offset 0 and parsed count undefined
    When I send a "HEAD" request with header "Accept: application/vnd.pgrst.object+json"
    Then the interceptor throws BadRequestException
    When I send a "HEAD" request with headers "Range: 2-3" and "Prefer: count=exact"
    Then the interceptor stores offset 2, limit 2, and parsed count "exact"
    And the response sets no "X-Crud-Dialect" header

  @api @regression @positive
  Scenario: [149.16] Document the getOne 200 response as the entity schema
    Given a @Crud controller with model "TestEntity"
    When the test reads the Swagger 200 response metadata on "getOne"
    Then the 200 response schema is {"$ref":"#/components/schemas/TestEntity"}
    And the schema matches the direct entity return shape of TypeOrmCrudService.getOne
