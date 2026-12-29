/**
 * NestJS query parameter guard for PostgREST-only routes.
 *
 * Detects nestjsx/crud query parameters that cannot be valid PostgREST column
 * filters so CrudRequestInterceptor can reject them with a 400 naming the
 * PostgREST equivalent.
 */

/**
 * A bare PostgREST column filter value: `op.value` or `not.op.value`. The
 * operator set mirrors PostgREST's; unknown operators are handled by the
 * parser (400), detection only needs to recognize the SHAPE.
 */
const POSTGREST_OP = /^(not\.)?(eq|neq|gt|gte|lt|lte|like|ilike|match|imatch|in|is|isdistinct|fts|plfts|phfts|wfts|cs|cd|ov|sl|sr|nxr|nxl|adj)\./i;

/** A PostgREST logical group value: `(cond,cond,...)`. */
function isPostgrestGroup(raw: unknown): boolean {
  const val = Array.isArray(raw) ? raw[0] : raw;
  return typeof val === 'string' && val.trim().startsWith('(');
}

/**
 * What to send instead of each nestjsx parameter. Used for the 400 a
 * PostgREST-only route gives a nestjsx request.
 */
export const POSTGREST_EQUIVALENT: Record<string, string> = {
  fields: 'select, for example select=id,name',
  filter: 'a column filter, for example age=gt.30 in place of filter=age||$gt||30',
  or: 'or=(...), for example or=(age.lt.18,age.gt.65)',
  join: 'an embed in select, for example select=*,posts(title) in place of join=posts||title',
  sort: 'order, for example order=age.desc in place of sort=age,DESC',
  s: 'column filters with or=(...) and and=(...) groups, for example or=(age.lt.18,and(age.gte.65,active.is.true))',
  per_page: 'limit',
  page: 'limit and offset, where offset = (page - 1) * limit',
  cache: 'nothing. PostgREST has no cache parameter, remove it',
};

/** True when `key=value` is nestjsx syntax and cannot be a PostgREST param. */
export function isNestjsxParam(key: string, raw: unknown): boolean {
  if (!Object.prototype.hasOwnProperty.call(POSTGREST_EQUIVALENT, key)) return false;
  // PostgREST's own or=(...) group.
  if (key === 'or') return !isPostgrestGroup(raw);
  const val = Array.isArray(raw) ? raw[0] : raw;
  // A column that happens to be called `page`, `sort`, ... filtered the
  // PostgREST way (`page=eq.2`) is a column filter, not a nestjsx param.
  return !(typeof val === 'string' && POSTGREST_OP.test(val));
}
