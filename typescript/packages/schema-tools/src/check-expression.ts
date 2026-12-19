/**
 * Column references in a Postgres CHECK expression, for CHECK_UNKNOWN_COLUMN.
 * A small tokenizer, not a parser: it skips literals, comments, numbers, type
 * names, function names and keywords, and returns every other identifier.
 */

export interface ColumnReference {
  /** The identifier as written, without outer quotes. */
  written: string;
  /** The name Postgres resolves: folded to lower case unless quoted. */
  resolved: string;
  quoted: boolean;
}

type Token =
  | { kind: "ident"; text: string; quoted: boolean }
  | { kind: "string" }
  | { kind: "number" }
  | { kind: "op"; text: string };

const IDENT_START = /[A-Za-z_\u0080-\uffff]/;
const IDENT_PART = /[A-Za-z0-9_$\u0080-\uffff]/;
const NUMBER = /^(?:0[xX][0-9A-Fa-f_]+|0[oO][0-7_]+|0[bB][01_]+|(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?\d[\d_]*)?)/;

function tokenize(expression: string): Token[] {
  const s = expression;
  const out: Token[] = [];
  let i = 0;
  // Skip a '...' literal that starts at s[at]; backslash escapes in E'...' strings.
  const skipQuoted = (at: number, backslash: boolean): number => {
    let j = at + 1;
    while (j < s.length) {
      if (backslash && s[j] === "\\") j += 2;
      else if (s[j] === "'" && s[j + 1] === "'") j += 2;
      else if (s[j] === "'") return j + 1;
      else j++;
    }
    return j;
  };
  while (i < s.length) {
    const c = s[i];
    if (/\s/.test(c)) i++;
    else if (c === "-" && s[i + 1] === "-") {
      // A line comment ends at a line feed or a carriage return; a following \n is white space.
      const rest = s.slice(i).search(/[\r\n]/);
      i = rest < 0 ? s.length : i + rest + 1;
    } else if (c === "/" && s[i + 1] === "*") {
      let depth = 0;
      while (i < s.length) {
        if (s[i] === "/" && s[i + 1] === "*") (depth++, (i += 2));
        else if (s[i] === "*" && s[i + 1] === "/") {
          i += 2;
          if (--depth === 0) break;
        } else i++;
      }
    } else if (c === "'") {
      i = skipQuoted(i, false);
      out.push({ kind: "string" });
    } else if ((c === "E" || c === "e") && s[i + 1] === "'") {
      i = skipQuoted(i + 1, true);
      out.push({ kind: "string" });
    } else if (c === "$" && /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.test(s.slice(i))) {
      const tag = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(s.slice(i))![0];
      const end = s.indexOf(tag, i + tag.length);
      i = end < 0 ? s.length : end + tag.length;
      out.push({ kind: "string" });
    } else if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(s[i + 1] || ""))) {
      i += NUMBER.exec(s.slice(i))![0].length;
      out.push({ kind: "number" });
    } else if (c === '"') {
      let j = i + 1;
      let text = "";
      while (j < s.length) {
        if (s[j] === '"' && s[j + 1] === '"') (text += '"'), (j += 2);
        else if (s[j] === '"') break;
        else text += s[j++];
      }
      i = j + 1;
      out.push({ kind: "ident", text, quoted: true });
    } else if (IDENT_START.test(c)) {
      let j = i + 1;
      while (j < s.length && IDENT_PART.test(s[j])) j++;
      out.push({ kind: "ident", text: s.slice(i, j), quoted: false });
      i = j;
    } else if (c === ":" && s[i + 1] === ":") {
      out.push({ kind: "op", text: "::" });
      i += 2;
    } else {
      out.push({ kind: "op", text: c });
      i++;
    }
  }
  return out;
}

/** Words a type name may continue with: double precision, timestamp with time zone. */
const TYPE_WORDS = new Set(["precision", "varying", "with", "without", "time", "zone"]);

/** Words that end a LIKE pattern operand before an ESCAPE clause could start. */
const LIKE_BOUNDARY = new Set(["and", "or", "case", "when", "then", "else", "is", "in", "between"]);

/**
 * Unquoted words that cannot start the escape operand, so a word escape before them is a column.
 * escape and case are not here: ESCAPE escape and ESCAPE CASE WHEN ... END are valid clauses.
 */
const NOT_OPERAND_START = new Set([
  "and", "or", "is", "isnull", "notnull", "then", "else", "end", "when", "in", "between",
  "like", "ilike", "similar", "not", "collate", "as", "from", "for",
]);

/**
 * Every column reference in the expression, in order, duplicates included.
 * keywords: lower-case words that are never a column when unquoted.
 */
export function checkExpressionColumns(expression: string, keywords: Set<string>): ColumnReference[] {
  const tokens = tokenize(expression);
  const skip = new Set<number>();
  const word = (k: number) => {
    const t = tokens[k];
    return t?.kind === "ident" && !t.quoted ? t.text.toLowerCase() : undefined;
  };
  const isOp = (k: number, text: string) => {
    const t = tokens[k];
    return t?.kind === "op" && t.text === text;
  };
  // Skip a (possibly qualified or quoted) name from k; returns the next index.
  const skipName = (k: number): number => {
    if (tokens[k]?.kind !== "ident") return k;
    skip.add(k++);
    while (isOp(k, ".") && tokens[k + 1]?.kind === "ident") skip.add(k + 1), (k += 2);
    return k;
  };
  const skipGroup = (k: number, open: string, close: string): number => {
    let depth = 0;
    for (; k < tokens.length; k++) {
      if (isOp(k, open)) depth++;
      else if (isOp(k, close) && --depth === 0) return k + 1;
      else if (tokens[k].kind === "ident") skip.add(k);
    }
    return k;
  };
  // A type name after :: or AS: timestamp(3) without time zone, text[].
  const skipType = (k: number): number => {
    k = skipName(k);
    for (;;) {
      const w = word(k);
      if (w !== undefined && TYPE_WORDS.has(w)) skip.add(k++);
      else if (isOp(k, "(")) k = skipGroup(k, "(", ")");
      else if (isOp(k, "[")) k = skipGroup(k, "[", "]");
      else return k;
    }
  };

  // True when the unquoted word escape at k starts the ESCAPE clause of a LIKE, ILIKE or
  // SIMILAR TO pattern: a complete pattern operand comes before it at the same depth, and an operand follows.
  // The result reads only tokens and k, so a cache for each call cannot change it. The main loop
  // asks left to right, so each recursive call for an earlier escape word finds a cached value.
  const likeEscapeCache = new Map<number, boolean>();
  const isLikeEscape = (k: number): boolean => {
    const cached = likeEscapeCache.get(k);
    if (cached !== undefined) return cached;
    const result = computeIsLikeEscape(k);
    likeEscapeCache.set(k, result);
    return result;
  };
  const computeIsLikeEscape = (k: number): boolean => {
    // An escape operand must follow: not the end, not an operator other than (, not a word such as IS or AND.
    const next = tokens[k + 1];
    if (!next || (next.kind === "op" && next.text !== "(")) return false;
    const nextWord = word(k + 1);
    if (nextWord !== undefined && NOT_OPERAND_START.has(nextWord)) return false;
    // The token before must end an operand. After a binary operator such as || the word is its operand.
    const prev = tokens[k - 1];
    if (!prev || (prev.kind === "op" && prev.text !== ")" && prev.text !== "]")) return false;
    let depth = 0;
    for (let j = k - 1; j >= 0; j--) {
      if (isOp(j, ")") || isOp(j, "]")) depth++;
      else if (isOp(j, "(") || isOp(j, "[")) {
        if (depth === 0) return false;
        depth--;
      } else if (depth === 0) {
        const w = word(j);
        const like = w === "like" || w === "ilike" || (w === "to" && word(j - 1) === "similar");
        if (like) return j < k - 1;
        if (w === "end") {
          // A CASE expression ends the pattern: continue before its matching CASE.
          let ends = 1;
          while (ends > 0 && --j >= 0) {
            if (word(j) === "end") ends++;
            else if (word(j) === "case") ends--;
          }
          if (j < 0) return false;
          continue;
        }
        // An earlier ESCAPE clause ends the pattern; a column named escape does not.
        if (w === "escape") {
          if (isLikeEscape(j)) return false;
          continue;
        }
        if (isOp(j, ",") || (w !== undefined && LIKE_BOUNDARY.has(w))) return false;
      }
    }
    return false;
  };

  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k];
    if (t.kind === "op" && t.text === "::") skipType(k + 1);
    else if (t.kind === "string") {
      // A typed literal: timestamp with time zone '2020-01-01', AT TIME ZONE 'UTC'.
      let j = k - 1;
      while (word(j) !== undefined && TYPE_WORDS.has(word(j)!)) skip.add(j--);
      if (word(j) !== undefined) {
        skip.add(j);
        // national character varying 'x', national char 'x'.
        if ((word(j) === "character" || word(j) === "char") && word(j - 1) === "national") skip.add(j - 1);
      }
    } else if (t.kind === "ident" && !t.quoted) {
      const w = word(k)!;
      if (w === "as") skipType(k + 1);
      else if (w === "escape" && isLikeEscape(k)) skip.add(k);
      else if (w === "collate") skipName(k + 1);
      else if (w === "at" && word(k + 1) === "time" && word(k + 2) === "zone") skip.add(k).add(k + 1).add(k + 2);
      else if (w === "extract" && isOp(k + 1, "(") && word(k + 2) !== undefined) skip.add(k + 2);
    }
  }

  const refs: ColumnReference[] = [];
  tokens.forEach((t, k) => {
    if (t.kind !== "ident" || skip.has(k)) return;
    if (!t.quoted) {
      const w = t.text.toLowerCase();
      if (keywords.has(w) || isOp(k + 1, "(") || isOp(k + 1, ".") || isOp(k - 1, ".")) return;
      refs.push({ written: t.text, resolved: w, quoted: false });
    } else {
      // A quoted name is always a column unless it qualifies or is qualified.
      if (isOp(k + 1, ".") || isOp(k - 1, ".") || isOp(k + 1, "(")) return;
      refs.push({ written: t.text, resolved: t.text, quoted: true });
    }
  });
  return refs;
}
