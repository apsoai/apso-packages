# Supported PostgREST read syntax

`@apso/crud` `2.0.0` accepts only the [PostgREST](https://docs.postgrest.org/en/v16/references/api.html) query syntax, parsed by `@apso/postgrest-request`. Every request runs through `PostgrestRequestParser` with no dialect selection and no `X-Crud-Dialect` header.

This page lists the supported read syntax, differences from PostgREST, unsupported features that return HTTP 400, and the HTTP 400 errors for legacy nestjsx parameters. An unsupported feature returns HTTP 400 and names the feature so a read never returns rows with a different shape than requested.

Writes use standard REST routes (`POST /`, `PATCH /:id`, `PUT /:id`, `DELETE /:id`) and are outside this page. `CrudRequestInterceptor` still rejects legacy nestjsx query parameters on every HTTP method.

## Supported read syntax

### Columns and renames (`select`)

Use `select` to pick top-level columns:

- `select=id,title` returns only `id` and `title`.
- `select=id,label:title` renames `title` to `label` in the response on both lists and reads by id.
- `select=*` or an omitted `select` returns all readable columns.

Explicit column selections omit unrequested columns, including unrequested primary keys, on both root rows and embeds. Controller rules (`query.exclude`, `select: false`, `query.join[path].allow`, and `query.persist`) still apply.

### Embedding related rows (`select`)

Use `select=id,author(name),comments(id,text)` to embed related rows. A to-one relation returns a nested object and a to-many relation returns an array.

- Embeds nest: `select=id,post(id,author(name))`.
- `rel(*)` returns all readable columns of the related row.
- Embeds work on both lists and reads by id.
- Only relations listed in the controller `query.join` allowlist can be embedded.

Embedded filters and `!inner`:

- `comments.likes=gt.5` filters only the embedded rows (`LEFT JOIN ... ON`). Every parent returns, with an empty array when no child matches. The relation must appear in `select` or have `eager: true` in `query.join`.
- `select=id,comments!inner(id)&comments.likes=gt.5` returns only parents that have a matching embedded row.
- `!inner` requires at least one filter on that embed. An unfiltered `!inner` embed returns HTTP 400.
- `!left` behaves the same as the default left join.

### Column filters and operators

Pass filters as `?column=operator.value`. Filters on different parameters must all match (AND). The same column can appear more than once (`?views=gte.5&views=lte.10`).

| Operator | Syntax and notes | Example |
|---|---|---|
| `eq`, `neq`, `gt`, `gte`, `lt`, `lte` | Scalar comparisons | `views=gte.100` |
| `like`, `ilike` | Pattern match; `*` is the `%` wildcard | `title=ilike.*engine*` |
| `in` | Parenthesised value list; quote values with commas | `views=in.(100,250)`, `name=in.("Doe, Jane",Ada)` |
| `is` | `is.null`, `is.unknown`, `is.not_null`, `is.true`, `is.false` | `body=is.null`, `published=is.true` |
| `cs`, `cd`, `ov` | Array literal `{a,b}`, range literal `[a,b)` / `[a,b]` / `(a,b]` / `(a,b)`, or `empty` | `tags=cs.{a,b}`, `period=ov.[1,5)` |
| `not.` prefix | Negates any supported operator above | `views=not.gt.100`, `body=not.is.null`, `views=not.in.(1,2)`, `tags=not.cs.{a}` |

### Logical groups (`or` and `and`)

Use `or=(...)` and `and=(...)` to combine conditions:

- Flat group: `or=(views.lt.5,views.gt.20)`
- Nested group: `or=(views.eq.1,and(views.gte.10,published.is.false))`
- Negated condition inside a group: `or=(views.not.gte.5,published.is.true)`
- Quoted literals inside a group for commas, parentheses, or range literals: `or=(title.eq."Doe, Jane",period.cs."[6,8)")`

Top-level `or=(...)` and `and=(...)` groups are ANDed with top-level column filters.

### Ordering (`order`)

Use `order=views.desc,id.asc`. Each item accepts `.asc` (default), `.desc`, `.nullsfirst`, and `.nullslast`.

Use `order=author(name).desc` or nested `order=author.profile(bio).desc` to order parents by a column on an embedded to-one relation. The relation must appear in `query.join`, and the column must pass `query.join[rel].allow` when configured. The relation does not need to appear in `select`.

When a request omits `order`, `@apso/crud` orders by the entity primary key ascending so offset paging remains deterministic.

### Limit and offset (`limit`, `offset`)

Use `limit=20&offset=40` to window list responses.

- `limit` is capped by the controller `query.maxLimit`.
- `limit=0` skips the row query and returns `[]`. Combine `limit=0` with `Prefer: count=exact` for count-only requests.

## Paging, `Range`, and `Prefer: count`

List paging follows the PostgREST [pagination and count](https://docs.postgrest.org/en/v16/references/api/pagination_count.html) contract.

A list response body is always a bare JSON array. `@apso/crud` `2.0.0` never returns a `{data,count,total,page,pageCount}` envelope, regardless of `alwaysPaginate`.

Every list response includes the returned row span:

```http
Range-Unit: items
Content-Range: 0-4/*
```

`*` after the slash means the server did not count the total. An empty uncounted page returns `Content-Range: */*`.

Send `Prefer: count=exact` to request the total row count:

| Request | Status | Headers |
|---|---|---|
| `GET /posts?limit=2`, `Prefer: count=exact`, 6 matching rows | 206 | `Content-Range: 0-1/6`, `Preference-Applied: count=exact` |
| `GET /posts?limit=10`, `Prefer: count=exact`, 6 matching rows | 200 | `Content-Range: 0-5/6`, `Preference-Applied: count=exact` |
| `GET /posts?limit=2&offset=10`, `Prefer: count=exact`, 6 matching rows | 200 | `Content-Range: */6`, `Preference-Applied: count=exact`, body `[]` |
| `GET /posts?limit=0`, `Prefer: count=exact`, 6 matching rows | 200 | `Content-Range: */6`, `Preference-Applied: count=exact`, body `[]` |

Status rules and headers:

- The response status is `206` when the total is known and the page returns fewer rows than the total (and at least one row). Otherwise the status is `200`.
- The total uses the same query conditions as the rows: `@CrudAuth` filters, `query.filter`, caller filters, and `!inner` embeds all apply.
- `Prefer: count=planned` and `Prefer: count=estimated` are accepted and return an exact count with `Preference-Applied: count=exact`.
- `HEAD` returns the same status and headers with no body.
- `Access-Control-Expose-Headers` includes `Content-Range, Preference-Applied` so cross-origin browsers can read them.

### `Range` request header

Read requests (`GET` and `HEAD`) accept the `Range` header for whole-row item ranges:

- `Range: 0-19` or `Range: items=0-19` equals `offset=0&limit=20`.
- `Range: 10-` equals `offset=10`.
- Sending `Range` together with `limit` or `offset` returns HTTP 400 with message:
  `Send either the Range header or the limit and offset parameters, not both.`
- An inverted range where the end is less than the start (for example `Range: 10-5`) returns HTTP 416 with message:
  `Invalid Range '10-5': the end is before the start.`
- A `Range` header in another unit (for example `Range: bytes=0-99`) is ignored.

### Default page size is never silent

A controller uses a default `limit` (`20` unless configured otherwise in `query.limit`). When a request omits `limit` and the returned page is full, the server counts the total automatically:

```text
GET /posts                 ->  206, Content-Range: 0-4/6   (5 of 6 rows, default limit 5)
GET /posts?views=gt.100    ->  200, Content-Range: 0-2/*   (all rows fit, no count query)
GET /posts?limit=5         ->  200, Content-Range: 0-4/*   (caller set limit, no count query)
```

Send an explicit `limit` if you want to avoid the automatic count query.

## Differences from PostgREST

- Relations use their entity property name. A foreign key hint (`author!author_id(name)`) is accepted and ignored.
- An `!inner` embed requires a filter on that embed. An unfiltered `!inner` embed returns HTTP 400.
- A page past the end with `Prefer: count=exact` returns HTTP 200 with `[]` and `Content-Range: */<total>`. PostgREST returns 416.
- `Prefer: count=planned` and `Prefer: count=estimated` return exact counts with `Preference-Applied: count=exact`.
- Without `Prefer`, the server still counts the total when a request omits `limit` and fills the default page.
- Query errors return HTTP 400 with `{statusCode, message, error}` instead of PostgREST `{code, message, details, hint}`.

## Unsupported PostgREST features (HTTP 400)

| Feature | Example | What to do instead |
|---|---|---|
| `match`, `imatch`, `isdistinct` | `name=match.^A` | Use `like` or `ilike` |
| Full-text search (`fts`, `plfts`, `phfts`, `wfts`) | `name=fts.gears` | Use `ilike` |
| Range position operators (`sl`, `sr`, `nxr`, `nxl`, `adj`) | `period=sl.[1,5)` | Use `cs`, `cd`, or `ov` where applicable |
| `any` / `all` modifiers | `name=like(any).{A*,B*}` | Use `or=(name.like.A*,name.like.B*)` |
| Negated groups (`not.and`, `not.or`) | `not.and=(a.gte.5,a.lte.20)` | Negate each condition: `or=(a.not.gte.5,a.not.lte.20)` |
| Casts (`::`) in `select` | `select=id,views::text` | Select the column and convert it in the client |
| JSON paths (`->`, `->>`) in `select`, filters, and `order` | `select=id,meta->>color` | Select, filter, and order by whole columns |
| Aggregate functions in `select` | `select=views.sum()`, `select=count()` | Send `Prefer: count=exact` and read `Content-Range` for row counts |
| Embed aliases | `select=id,writer:author(name)` | Embed the relation under its own name |
| Renames inside an embed | `select=id,author(n:name)` | Rename top-level columns only |
| Spreading an embed (`...rel(...)`) | `select=title,...author(name)` | Embed `author(name)` and read the nested object |
| Empty embeds | `select=id,author()` | List columns or use `author(*)` |
| Unfiltered `!inner` embed | `select=id,comments!inner(id)` | Add a filter on that embed (for example `comments.likes=gt.5`) |
| Relation missing or outside `query.join` | `select=id,nope(*)` | Embed only relations listed in the error message |
| Unknown column in `select`, embed, filter, or `order` | `select=id,nope` | Use a valid readable column name |
| Filter on an unembedded relation | `comments.likes=gt.5` without `comments(...)` in `select` | Add `comments(...)` to `select` (or mark it `eager: true`) |
| Ordering by a to-many relation | `order=comments(likes).asc` | Order by root or to-one relation columns |
| Embed-scoped `order`, `limit`, `offset`, `or`, `and` | `comments.order=likes.desc` | Apply these parameters at the top level only |
| Null filter on an embed | `comments=is.null` | Use a filtered `!inner` embed to require matching children |
| `application/vnd.pgrst.*` media types (`Accept` header on reads) | `Accept: application/vnd.pgrst.object+json` | Lists are always JSON arrays; read one row with `GET /<resource>/<id>` |
| `Range` header combined with `limit` or `offset` | `Range: 0-9` with `?limit=10` | Send either the `Range` header or `limit`/`offset`, not both |
| Malformed values or type/operator mismatch | `views=eq.abc`, `tags=cs.abc`, `limit=abc` | Send a valid literal matching the operator and column type |

Not refused and without effect: `Prefer` tokens other than `count`, and foreign key hints.

The exact HTTP 400 messages for header conflicts are:

- `Accept: application/vnd.pgrst.*` on reads:
  `The application/vnd.pgrst.* media types are not supported. A list is always a JSON array; read one row with GET /<resource>/<id>.`
- `Range` combined with `limit` or `offset` on reads:
  `Send either the Range header or the limit and offset parameters, not both.`

## Legacy nestjsx query parameters (HTTP 400)

`CrudRequestInterceptor` rejects legacy nestjsx-only query parameters on every HTTP method, including Express 5 bracketed array names such as `filter[]=...`. Each rejected request returns HTTP 400 with this exact message format:

```text
The '<key>' query parameter is nestjsx syntax, and this route accepts the PostgREST query syntax only. Use <equivalent>.
```

The table below copies the exact guidance text from `POSTGREST_EQUIVALENT` in `typescript/packages/crud/src/nestjsx-params.ts`:

| nestjsx parameter | Exact guidance text in the 400 message |
|---|---|
| `fields` | `select, for example select=id,name` |
| `filter` | `a column filter, for example age=gt.30 in place of filter=age\|\|$gt\|\|30` |
| `or` (not in `or=(...)` form) | `or=(...), for example or=(age.lt.18,age.gt.65)` |
| `join` | `an embed in select, for example select=*,posts(title) in place of join=posts\|\|title` |
| `sort` | `order, for example order=age.desc in place of sort=age,DESC` |
| `s` | `column filters with or=(...) and and=(...) groups, for example or=(age.lt.18,and(age.gte.65,active.is.true))` |
| `per_page` | `limit` |
| `page` | `limit and offset, where offset = (page - 1) * limit` |
| `cache` | `nothing. PostgREST has no cache parameter, remove it` |

A column that shares one of these names remains filterable with PostgREST syntax when its value starts with a PostgREST operator (for example `page=eq.2`, `sort=is.null`, `s=not.in.(a,b)`). Likewise, `or=(...)` is parsed as a PostgREST logical group.

## Access control

The shared engine enforces `options.query.join`, `query.exclude`, `query.allow`, `query.filter`, and `@CrudAuth` rules on `ParsedRequest` after parsing. Caller query parameters cannot widen `@CrudAuth` filters or access relations outside `query.join`.

## OpenAPI and MCP tool arguments

Every `@Crud` controller documents its read routes with PostgREST query parameters so OpenAPI clients and `@apso/mcp` tools generate valid requests:

- `select`, `order`, `limit`, `offset`, `or`, `and`
- One optional string parameter per filterable entity column (`views=gte.100`). Columns in `query.exclude`, columns outside `query.allow`, and columns declared `select: false` are omitted.
- `embedded`, an object with `style: form, explode: true` whose keys are `relation.column` (for example `{"comments.likes": "gt.5"}` sent as `comments.likes=gt.5`). Included only when `query.join` is configured.

List routes document `200` and `206` JSON array responses with the `Content-Range` header. Read-by-id routes document `select` and return the entity schema directly.

## Worked example

Fetch `id` and `name` of active authors older than 30, newest first, second page of two rows, with each author's published post titles:

```http
GET /authors?select=id,name,posts(title)&active=eq.true&age=gt.30&posts.status=eq.published&order=age.desc&limit=2&offset=2
Prefer: count=exact
```

## See also

- [MIGRATION.md](./MIGRATION.md) — migrating to `@apso/crud` `2.0.0`.
