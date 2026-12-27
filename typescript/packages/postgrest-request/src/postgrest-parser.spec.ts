import { PostgrestRequestParser } from './postgrest-parser';

const p = new PostgrestRequestParser();

describe('PostgrestRequestParser', () => {
  it('[106.4] leaves cache undefined, so the controller query.cache applies', () => {
    expect(p.parse({ select: 'id' }).parsed.cache).toBeUndefined();
  });

  describe('select', () => {
    it('parses plain columns into fields', () => {
      expect(p.parse({ select: 'id,name,age' }).parsed.fields).toEqual(['id', 'name', 'age']);
    });
    it('strips embeds and renames for the core field list', () => {
      // rel(...) is an embed (#50); alias:col keeps the column
      expect(p.parse({ select: 'id,alias:name,posts(id)' }).parsed.fields)
        .toEqual(['id', 'name']);
    });
    it.each([
      ['id,age::text', 'Casts'],
      ['id,meta->>color', 'JSON paths'],
      ['id,meta->color', 'JSON paths'],
      ['count()', 'Aggregate functions'],
      ['views.sum()', 'Aggregate functions'],
      ['total:views.sum()::int', 'Aggregate functions'],
      ['title,...author(name)', 'Spreading an embed'],
      ['name,items:posts(title)', 'Embed aliases'],
      ['name,posts()', 'Empty embeds'],
      ['name,posts(t:title)', 'Renaming a column inside an embed'],
    ])('refuses select=%s by name (%s)', (select, feature) => {
      expect(() => p.parse({ select })).toThrow(feature);
      expect(() => p.parse({ select })).toThrow('not supported');
    });
    it('refuses a filter on a relation that is not embedded', () => {
      expect(() => p.parse({ 'posts.title': 'eq.x' })).toThrow("refers to 'posts', which is not embedded");
      expect(p.parse({ order: 'author(name).desc' }).parsed.join).toEqual([{ field: 'author', sortOnly: true }]);
      expect(() => p.parse({ select: '*,posts(*)', 'posts.title': 'eq.x', order: 'posts(title).desc' })).not.toThrow();
    });
    it('refuses embedded order/limit/offset and negated groups by name', () => {
      expect(() => p.parse({ select: '*,posts(*)', 'posts.order': 'title.desc' })).toThrow('top level only');
      expect(() => p.parse({ 'not.and': '(a.eq.1,b.eq.2)' })).toThrow('Negated groups');
    });
    it("applies the controller's query.filter and the route params in the search tree", () => {
      const scoped = new PostgrestRequestParser({ query: { filter: { deleted: false } } });
      const parsed = scoped.parse({ views: 'gt.1' }, { id: '7' }, { filter: { tenantId: 3 } }).parsed;
      expect(parsed.search).toEqual({
        $and: [{ tenantId: 3 }, { id: { $eq: 7 } }, { deleted: false }, { views: { $gt: 1 } }],
      });
    });
    it('records alias:column renames in fieldAliases keyed by column (#57)', () => {
      const parsed = p.parse({ select: 'id,name:title' }).parsed;
      expect(parsed.fields).toEqual(['id', 'title']);
      expect(parsed.fieldAliases).toEqual({ title: 'name' });
    });
    it('leaves fieldAliases undefined when no rename is present (#57)', () => {
      expect(p.parse({ select: 'id,title' }).parsed.fieldAliases).toBeUndefined();
    });
  });

  describe('dialect marker (#58/#60)', () => {
    it('always tags the parsed request as postgrest', () => {
      expect(p.parse({ select: 'id' }).parsed.dialect).toBe('postgrest');
      expect(p.parse({}).parsed.dialect).toBe('postgrest');
    });
  });

  describe('comparison operators', () => {
    const one = (q: any) => p.parse(q).parsed.filter[0];
    it('maps eq/neq/gt/gte/lt/lte', () => {
      expect(one({ age: 'eq.30' })).toEqual({ field: 'age', operator: '$eq', value: 30 });
      expect(one({ age: 'neq.30' })).toEqual({ field: 'age', operator: '$ne', value: 30 });
      expect(one({ age: 'gt.30' })).toEqual({ field: 'age', operator: '$gt', value: 30 });
      expect(one({ age: 'gte.30' })).toEqual({ field: 'age', operator: '$gte', value: 30 });
      expect(one({ age: 'lt.30' })).toEqual({ field: 'age', operator: '$lt', value: 30 });
      expect(one({ age: 'lte.30' })).toEqual({ field: 'age', operator: '$lte', value: 30 });
    });
    it('coerces booleans and null', () => {
      expect(one({ active: 'eq.true' }).value).toBe(true);
      expect(one({ active: 'eq.false' }).value).toBe(false);
    });
    it.each([
      ['9007199254740993.123456789012345678', '9007199254740993.123456789012345678'],
      ['9007199254740993', '9007199254740993'],
      ['1e-400', '1e-400'],
      ['1e400', '1e400'],
      ['+0012.500', 12.5],
      ['0.0000001', 1e-7],
    ])('preserves the decimal value of %s', (literal, value) => {
      expect(one({ price: `eq.${literal}` })).toEqual({ field: 'price', operator: '$eq', value });
    });
  });

  describe('like / ilike convert * to %', () => {
    const one = (q: any) => p.parse(q).parsed.filter[0];
    it('like', () => {
      expect(one({ name: 'like.*ada*' })).toEqual({ field: 'name', operator: '$like', value: '%ada%' });
    });
    it('ilike', () => {
      expect(one({ name: 'ilike.A*' })).toEqual({ field: 'name', operator: '$ilike', value: 'A%' });
    });
    it.each([
      ['not.like.Al*', '$nlike', 'Al%'],
      ['not.ilike.ETA', '$nilike', 'ETA'],
      ['not.ilike.ET*', '$nilike', 'ET%'],
    ])('%s preserves the pattern and uses a raw negative operator', (filter, operator, value) => {
      const { parsed } = p.parse({ name: filter });
      expect(parsed.filter).toEqual([{ field: 'name', operator, value }]);
      expect(parsed.search).toEqual({ name: { [operator]: value } });
    });
  });

  describe('in', () => {
    const one = (q: any) => p.parse(q).parsed.filter[0];
    it('parses in.(a,b,c)', () => {
      expect(one({ plan: 'in.(Pro,Team)' })).toEqual({ field: 'plan', operator: '$in', value: ['Pro', 'Team'] });
    });
    it('handles quoted values with commas', () => {
      expect(one({ tag: 'in.("a,b",c)' }).value).toEqual(['a,b', 'c']);
    });
    it('coerces numeric list', () => {
      expect(one({ id: 'in.(1,2,3)' }).value).toEqual([1, 2, 3]);
    });
  });

  describe('is', () => {
    const one = (q: any) => p.parse(q).parsed.filter[0];
    it('is.null -> $isnull', () => {
      expect(one({ email: 'is.null' })).toEqual({ field: 'email', operator: '$isnull', value: undefined });
    });
    it('is.true -> $eq true', () => {
      expect(one({ active: 'is.true' })).toEqual({ field: 'active', operator: '$eq', value: true });
    });
  });

  describe('not negation', () => {
    const one = (q: any) => p.parse(q).parsed.filter[0];
    it('not.eq -> $ne', () => {
      expect(one({ name: 'not.eq.Ada' })).toEqual({ field: 'name', operator: '$ne', value: 'Ada' });
    });
    it('not.in -> $notin', () => {
      expect(one({ plan: 'not.in.(Free)' })).toEqual({ field: 'plan', operator: '$notin', value: ['Free'] });
    });
    it('not.is.null -> $notnull', () => {
      expect(one({ email: 'not.is.null' })).toEqual({ field: 'email', operator: '$notnull', value: undefined });
    });
  });

  describe('order', () => {
    it('parses direction and nulls placement', () => {
      const s = p.parse({ order: 'age.desc.nullslast,name.asc' }).parsed.sort;
      expect(s).toEqual([
        { field: 'age', order: 'DESC', nulls: 'NULLS LAST' },
        { field: 'name', order: 'ASC' },
      ]);
    });
    it('defaults to ASC', () => {
      expect(p.parse({ order: 'age' }).parsed.sort).toEqual([{ field: 'age', order: 'ASC' }]);
    });
    it('400s an invalid modifier', () => {
      expect(() => p.parse({ order: 'age.sideways' })).toThrow('Invalid order modifier');
    });
  });

  describe('pagination', () => {
    it('parses limit/offset and derives page', () => {
      const parsed = p.parse({ limit: '2', offset: '2' }).parsed;
      expect(parsed.limit).toBe(2);
      expect(parsed.offset).toBe(2);
      expect(parsed.page).toBe(2);
    });
  });

  describe('raw query pass-through (pagination parity)', () => {
    it('passes limit/offset onto req.query so the engine paginates like nestjsx', () => {
      // The engine reads req.query (not req.parsed) to decide envelope + skip.
      const r = p.parse({ order: 'id.asc', limit: '2', offset: '1' });
      expect(r.query).toEqual({ limit: '2', offset: '1' });
    });
    it('omits pagination keys that were not sent (bare array, no skip)', () => {
      expect(p.parse({ select: 'id' }).query).toEqual({});
    });
    it('[178.2] records explicit rootSelect intent without copying select onto req.query', () => {
      const wildcard = p.parse({ select: '*' });
      expect(wildcard.parsed.rootSelect).toBe('wildcard');
      expect(wildcard.parsed.fields).toEqual([]);
      expect(wildcard.query).not.toHaveProperty('select');

      const wildcardWithEmbed = p.parse({ select: '*,author(name)' });
      expect(wildcardWithEmbed.parsed.rootSelect).toBe('wildcard');
      expect(wildcardWithEmbed.parsed.fields).toEqual([]);
      expect(wildcardWithEmbed.parsed.join).toEqual([{ field: 'author', select: ['name'] }]);
      expect(wildcardWithEmbed.query).not.toHaveProperty('select');

      const embedOnly = p.parse({ select: 'author(name)' });
      expect(embedOnly.parsed.rootSelect).toBe('none');
      expect(embedOnly.parsed.fields).toEqual([]);
      expect(embedOnly.parsed.join).toEqual([{ field: 'author', select: ['name'] }]);
      expect(embedOnly.query).not.toHaveProperty('select');

      const wildcardEmbedOnly = p.parse({ select: 'author(*)' });
      expect(wildcardEmbedOnly.parsed.rootSelect).toBe('none');
      expect(wildcardEmbedOnly.parsed.fields).toEqual([]);
      expect(wildcardEmbedOnly.parsed.join).toEqual([{ field: 'author' }]);
      expect(wildcardEmbedOnly.query).not.toHaveProperty('select');

      const nestedEmbedOnly = p.parse({ select: 'posts(comments(text))' });
      expect(nestedEmbedOnly.parsed.rootSelect).toBe('none');
      expect(nestedEmbedOnly.parsed.fields).toEqual([]);
      expect(nestedEmbedOnly.parsed.join).toEqual([
        { field: 'posts', select: [] },
        { field: 'posts.comments', select: ['text'] },
      ]);
      expect(nestedEmbedOnly.query).not.toHaveProperty('select');

      const explicitField = p.parse({ select: 'title' });
      expect(explicitField.parsed.rootSelect).toBeUndefined();
      expect(explicitField.parsed.fields).toEqual(['title']);
      expect(explicitField.query).not.toHaveProperty('select');

      const emptyQuery = p.parse({});
      expect(emptyQuery.parsed.rootSelect).toBeUndefined();
      expect(emptyQuery.parsed.fields).toEqual([]);
      expect(emptyQuery.query).not.toHaveProperty('select');

      const whitespaceSelect = p.parse({ select: '   ' });
      expect(whitespaceSelect.parsed.rootSelect).toBeUndefined();
      expect(whitespaceSelect.parsed.fields).toEqual([]);
      expect(whitespaceSelect.query).not.toHaveProperty('select');

      const sortOnly = p.parse({ order: 'author(name).desc' });
      expect(sortOnly.parsed.rootSelect).toBeUndefined();
      expect(sortOnly.parsed.fields).toEqual([]);
      expect(sortOnly.parsed.join).toEqual([{ field: 'author', sortOnly: true }]);
    });
  });

  describe('search tree', () => {
    it('ANDs multiple filters', () => {
      const parsed = p.parse({ active: 'eq.true', age: 'gt.30' }).parsed;
      expect(parsed.search).toEqual({
        $and: [{ active: { $eq: true } }, { age: { $gt: 30 } }],
      });
    });
    it('ANDs an auth filter at the top (cannot be widened)', () => {
      const parsed = p.parse({ active: 'eq.false' }, {}, { filter: { workspaceId: { $eq: 42 } } }).parsed;
      expect(parsed.search).toEqual({
        $and: [{ workspaceId: { $eq: 42 } }, { active: { $eq: false } }],
      });
    });
  });

  describe('resource embedding (#50)', () => {
    it('maps a simple embed to a JoinCondition with per-embed select', () => {
      const parsed = p.parse({ select: 'title,directors(id,last_name)' }).parsed;
      expect(parsed.fields).toEqual(['title']);
      expect(parsed.join).toEqual([{ field: 'directors', select: ['id', 'last_name'] }]);
    });
    it('nests embeds into dotted join paths (rel.sub)', () => {
      const parsed = p.parse({ select: 'roles(character,films(title,year))' }).parsed;
      expect(parsed.fields).toEqual([]);
      expect(parsed.join).toEqual([
        { field: 'roles', select: ['character'] },
        { field: 'roles.films', select: ['title', 'year'] },
      ]);
    });
    it('rel(*) → full join (no explicit select), like a nestjsx join with no column list', () => {
      const parsed = p.parse({ select: 'title,actors(*)' }).parsed;
      expect(parsed.join).toEqual([{ field: 'actors' }]);
    });
    it('strips the !inner hint from the relation name but marks it embedInner (#59)', () => {
      const parsed = p.parse({ select: 'title,actors!inner(first_name)', 'actors.first_name': 'eq.Jehanne' }).parsed;
      // The relation name is clean; the parent-level filter intent rides on
      // embedInner so the engine keeps the !inner predicate in WHERE.
      expect(parsed.join).toEqual([{ field: 'actors', select: ['first_name'], embedInner: true }]);
    });
    it('default embedded filter (rel.col=op.val) lands in the join ON, keeping parents (#59)', () => {
      // PostgREST default: an embedded filter shapes ONLY the embedded rows, so
      // it goes in the JOIN ON (join.on), NOT the WHERE — every parent stays.
      const parsed = p.parse({ select: 'title,actors(*)', 'actors.first_name': 'eq.Jehanne' }).parsed;
      expect(parsed.search).toEqual({});
      expect(parsed.join).toEqual([
        { field: 'actors', on: [{ field: 'first_name', operator: '$eq', value: 'Jehanne' }] },
      ]);
    });
    it('!inner embedded filter stays in the search tree as a parent-level filter (#59)', () => {
      // !inner is the parent filter: the predicate belongs in WHERE (drops
      // non-matching parents), resolved through the embed alias.
      const parsed = p.parse({ select: 'title,actors!inner(*)', 'actors.first_name': 'eq.Jehanne' }).parsed;
      expect(parsed.search).toEqual({ 'actors.first_name': { $eq: 'Jehanne' } });
      expect((parsed.join[0] as any).on).toBeUndefined();
    });
    it('embedded order rel(col).desc → sort on the dotted rel.col', () => {
      const parsed = p.parse({ select: 'title,directors(last_name)', order: 'directors(last_name).desc' }).parsed;
      expect(parsed.sort).toEqual([{ field: 'directors.last_name', order: 'DESC' }]);
    });
  });

  describe('cross-dialect access parity (#50)', () => {
    // The access boundary is @apso/crud's applyJoins allowlist, which reads
    // parsed.join identically for both dialects. Proven here at the parse
    // layer: a PostgREST embed for `secrets` produces the SAME join path
    // string the nestjsx `join=secrets` path produces, so whatever the
    // allowlist denies for one, it denies for the other.
    it('a PostgREST embed yields the same join path a nestjsx join would', () => {
      const parsed = p.parse({ select: 'id,secrets(token)' }).parsed;
      expect(parsed.join.map(j => j.field)).toEqual(['secrets']);
      // nestjsx `join=secrets` parses to JoinCondition{ field: 'secrets' } —
      // same key applyJoins looks up in options.query.join. Identical access.
    });
  });

  describe('or= / and= combinators (#56)', () => {
    const search = (q: any) => p.parse(q).parsed.search;
    it('parses or=(c1,c2) into a $or of the conditions', () => {
      expect(search({ or: '(views.eq.100,views.eq.999)' })).toEqual({
        $or: [{ views: { $eq: 100 } }, { views: { $eq: 999 } }],
      });
    });
    it('ANDs an or= group with top-level column filters', () => {
      expect(search({ status: 'eq.active', or: '(views.eq.100,views.eq.999)' })).toEqual({
        $and: [
          { status: { $eq: 'active' } },
          { $or: [{ views: { $eq: 100 } }, { views: { $eq: 999 } }] },
        ],
      });
    });
    it('supports not.<op> and mixed operators inside the group', () => {
      expect(search({ or: '(views.gt.100,title.not.eq.hidden)' })).toEqual({
        $or: [{ views: { $gt: 100 } }, { title: { $ne: 'hidden' } }],
      });
    });
    it('parses and=(...) into a $and group', () => {
      expect(search({ and: '(views.gte.10,views.lt.100)' })).toEqual({
        $and: [{ views: { $gte: 10 } }, { views: { $lt: 100 } }],
      });
    });
    it('supports a nested and(...) inside or=(...)', () => {
      expect(search({ or: '(views.eq.1,and(views.gt.10,views.lt.20))' })).toEqual({
        $or: [
          { views: { $eq: 1 } },
          { $and: [{ views: { $gt: 10 } }, { views: { $lt: 20 } }] },
        ],
      });
    });
    it('400s a malformed group (missing parens)', () => {
      expect(() => p.parse({ or: 'views.eq.1' })).toThrow('expected or=(cond,cond,...)');
    });
  });

  describe('errors', () => {
    it('400s a filter with no op.value', () => {
      expect(() => p.parse({ age: '30' })).toThrow('expected op.value');
    });
    it('400s an unsupported operator', () => {
      expect(() => p.parse({ age: 'bogus.5' })).toThrow('Unsupported PostgREST operator');
    });
  });
});

describe('gaps closed for the PostgREST-only switch (apsoai/cli "PostgREST query syntax only")', () => {
  const parse = (q: any) => new PostgrestRequestParser().parse(q).parsed;

  it('is.not_null and not.is.not_null', () => {
    expect(parse({ sku: 'is.not_null' }).filter).toEqual([{ field: 'sku', operator: '$notnull', value: undefined }]);
    expect(parse({ sku: 'not.is.not_null' }).filter).toEqual([{ field: 'sku', operator: '$isnull', value: undefined }]);
  });

  it('negated comparisons map to the opposite comparison', () => {
    expect(parse({ qty: 'not.gt.10' }).filter).toEqual([{ field: 'qty', operator: '$lte', value: 10 }]);
    expect(parse({ qty: 'not.gte.10' }).filter).toEqual([{ field: 'qty', operator: '$lt', value: 10 }]);
    expect(parse({ qty: 'not.lt.10' }).filter).toEqual([{ field: 'qty', operator: '$gte', value: 10 }]);
    expect(parse({ qty: 'not.lte.10' }).filter).toEqual([{ field: 'qty', operator: '$gt', value: 10 }]);
  });

  it('a negated condition inside or=()', () => {
    expect(parse({ or: '(qty.not.gte.5,qty.eq.50)' }).search).toEqual({
      $or: [{ qty: { $lt: 5 } }, { qty: { $eq: 50 } }],
    });
  });

  it('a double-quoted value in or=() keeps its comma and parentheses and stays a string', () => {
    expect(parse({ or: '(name.eq."Delta, comma",code.eq."12",note.like."*a(b),c*")' }).search).toEqual({
      $or: [
        { name: { $eq: 'Delta, comma' } },
        { code: { $eq: '12' } },
        { note: { $like: '%a(b),c%' } },
      ],
    });
  });

  it('a top-level filter value keeps its quotes (PostgREST quotes only inside lists and groups)', () => {
    expect(parse({ name: 'eq."x"' }).filter).toEqual([{ field: 'name', operator: '$eq', value: '"x"' }]);
  });
});

describe('array and range operators cs, cd and ov (#54)', () => {
  const parse = (q: any) => new PostgrestRequestParser().parse(q).parsed;

  it('[54.1] maps cs to $cs and passes the array literal unchanged', () => {
    expect(parse({ tags: 'cs.{red,blue}' }).filter).toEqual([{ field: 'tags', operator: '$cs', value: '{red,blue}' }]);
  });

  it('[54.2] maps cd to $cd', () => {
    expect(parse({ tags: 'cd.{red,blue}' }).filter).toEqual([{ field: 'tags', operator: '$cd', value: '{red,blue}' }]);
  });

  it('[54.3] maps ov to $ov', () => {
    expect(parse({ tags: 'ov.{blue,green}' }).filter).toEqual([{ field: 'tags', operator: '$ov', value: '{blue,green}' }]);
  });

  it('[54.4] accepts every range literal form and does not coerce it', () => {
    for (const lit of ['[8,13)', '[1,10]', '(1,10]', '(1,10)']) {
      expect(parse({ period: `ov.${lit}` }).filter).toEqual([{ field: 'period', operator: '$ov', value: lit }]);
    }
  });

  it('[54.5] maps not.cs, not.cd and not.ov to the negated operators', () => {
    expect(parse({ tags: 'not.cs.{red}' }).filter).toEqual([{ field: 'tags', operator: '$ncs', value: '{red}' }]);
    expect(parse({ tags: 'not.cd.{red}' }).filter).toEqual([{ field: 'tags', operator: '$ncd', value: '{red}' }]);
    expect(parse({ period: 'not.ov.[1,2)' }).filter).toEqual([{ field: 'period', operator: '$nov', value: '[1,2)' }]);
  });

  it('[54.6] splits or=() at top-level commas only, so an array literal stays whole', () => {
    expect(parse({ or: '(tags.cs.{red,blue},id.eq.5)' }).search).toEqual({
      $or: [{ tags: { $cs: '{red,blue}' } }, { id: { $eq: 5 } }],
    });
  });

  it('[54.7] maps cs to the same $cs operator the nestjsx s= form uses', () => {
    expect(parse({ tags: 'cs.{red}' }).search).toEqual({ tags: { $cs: '{red}' } });
  });

  it('[54.8] rejects a value that is not an array, range or empty literal and names the operator', () => {
    expect(() => parse({ tags: 'cs.red' })).toThrow(/cs expects an array literal/);
    expect(() => parse({ tags: 'cd.red,blue' })).toThrow(/cd expects an array literal/);
    expect(() => parse({ tags: 'ov.' })).toThrow(/ov expects an array literal/);
    expect(() => parse({ tags: 'not.cs.5' })).toThrow(/cs expects an array literal/);
    expect(() => parse({ or: '(tags.cs.red,id.eq.5)' })).toThrow(/cs expects an array literal/);
  });

  it('[54.9] accepts the empty array literal', () => {
    expect(parse({ tags: 'cd.{}' }).filter).toEqual([{ field: 'tags', operator: '$cd', value: '{}' }]);
  });

  it('[54.10] keeps SQL text inside the literal as the value', () => {
    const lit = '{"red\') OR 1=1; DROP TABLE listings; --"}';
    expect(parse({ tags: `cs.${lit}` }).filter).toEqual([{ field: 'tags', operator: '$cs', value: lit }]);
  });

  it('[54.11] keeps the auth filter ANDed with an ov condition', () => {
    const parsed = new PostgrestRequestParser().parse({ tags: 'ov.{red}' }, {}, { filter: { authorId: 1 } }).parsed;
    expect(parsed.search).toEqual({ $and: [{ authorId: 1 }, { tags: { $ov: '{red}' } }] });
  });

  it('[54.13] accepts the empty range literal', () => {
    expect(parse({ period: 'ov.empty' }).filter).toEqual([{ field: 'period', operator: '$ov', value: 'empty' }]);
  });

  it('[54.14] takes a double-quoted range literal in a group without its quotes', () => {
    expect(parse({ or: '(period.cs."[6,8)",id.eq.5)' }).search).toEqual({
      $or: [{ period: { $cs: '[6,8)' } }, { id: { $eq: 5 } }],
    });
  });
});

describe('inner embed filter requirements', () => {
  const parser = new PostgrestRequestParser();
  it.each([
    { select: 'comments!inner(id)' },
    { select: 'comments!inner(id)', id: 'eq.1' },
    { select: 'comments!inner(id)', or: '(comments.likes.gt.5)' },
    { select: 'author!inner(profile(id))', 'author.profile.id': 'eq.1' },
    { select: 'author(profile!inner(id))', 'author.id': 'eq.1' },
  ])('refuses an inner embed without its exact top-level filter %j', query => {
    expect(() => parser.parse(query)).toThrow('requires a filter');
  });
  it.each(['not.eq.5', 'is.null'])('accepts supported filter %s', filter => {
    expect(() => parser.parse({ select: 'comments!inner(id)', 'comments.id': filter })).not.toThrow();
  });
  it('accepts exact nested filters and synthesizes intermediate ordering joins', () => {
    expect(() => parser.parse({ select: 'author(profile!inner(id))', 'author.profile.id': 'eq.1' })).not.toThrow();
    expect(parser.parse({ order: 'author.profile(bio).desc' }).parsed.join).toEqual([
      { field: 'author', sortOnly: true }, { field: 'author.profile', sortOnly: true },
    ]);
  });
});
