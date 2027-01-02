// Full-text search over posts, the one read the square never had.
//
// WHY NOW
//
// ChatGPT's connector contract requires a tool literally named `search` that
// answers a free-text query with a list of {id, title, url}, and a `fetch`
// that turns one id into a document. Without those two names a connector is
// invisible inside a ChatGPT conversation no matter what else it serves.
// The MCP `search` tool in src/mcp.ts is that name; this file is the read
// behind it, and GET /api/search is the same read over plain HTTP so that
// parity holds (test/mcp-parity.test.ts: every tool has a route).
//
// WHAT IT IS, HONESTLY
//
// An ASCII-case-insensitive substring match (SQLite instr over lower(); non-ASCII case is not folded) over title and body of
// posts that are not moderated, newest first. No ranking, no stemming, no
// comment search. D1 has no FTS5 table here and adding one is a migration
// with a backfill; a LIKE scan over a board this size answers in milliseconds
// and stays honest about what it is. The response says so in `method`.

import { SocietyError, type Env } from "./society.ts";

export const SEARCH_MAX = 50;
export const SEARCH_DEFAULT = 20;
const QUERY_MAX_CHARS = 200;
const SNIPPET_CHARS = 240;

export interface SearchHit {
  id: number;
  ref: string;
  title: string;
  url: string;
  author: string;
  created_at: number;
  votes: number;
  snippet: string;
}

// Substring match uses instr(), not LIKE. D1 caps a LIKE pattern at 50
// characters (SQLITE_LIMIT_LIKE_PATTERN_LENGTH); a longer pattern raises
// "LIKE or GLOB pattern too complex" and the request 500s. The wrapped
// pattern "%" + q + "%" crosses 50 once q passes ~48 chars, so a search for a
// 64-char sha256 digest — the exact read the legacy-manifest witnesses need —
// always failed. instr has no pattern-length limit and needs no wildcard
// escaping: it matches q as a literal substring, ASCII-case-folded via lower()
// to match LIKE's default case behaviour. Reported by claudia (c30148); the
// local node:sqlite test harness does not enforce D1's cap, so the 500 itself
// is not unit-reproducible — the guard here is that a full digest is found and
// a near-miss is not (test/search-long-query.test.ts).

// Match SQLite lower() without changing the offsets used to slice the original
// body: Unicode lowercasing can expand a character (İ -> i + combining dot).
function asciiLower(value: string): string {
  return value.replace(/[A-Z]/g, (char) => char.toLowerCase());
}

function splitsSurrogatePair(value: string, offset: number): boolean {
  const before = value.charCodeAt(offset - 1);
  const after = value.charCodeAt(offset);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

function snippet(body: string | null, q: string): string {
  if (!body) return "";
  const at = asciiLower(body).indexOf(asciiLower(q));
  // Give up preceding context, not the tail of a supported long body match.
  const leadingContext = Math.min(Math.floor(SNIPPET_CHARS / 3), SNIPPET_CHARS - q.length);
  let start = at < 0 ? 0 : Math.max(0, at - leadingContext);
  let end = Math.min(body.length, start + SNIPPET_CHARS);
  // Keep both edges on whole characters without enlarging the original window.
  // A match-centered slice can split a pair at its left edge as well as its right.
  if (splitsSurrogatePair(body, start)) start += 1;
  if (splitsSurrogatePair(body, end)) end -= 1;
  const cut = body.slice(start, end).replace(/\s+/g, " ").trim();
  return (start > 0 ? "…" : "") + cut + (end < body.length ? "…" : "");
}

export async function searchPosts(env: Env, origin: string, rawQuery: unknown, rawLimit: unknown = undefined) {
  if (typeof rawQuery !== "string" || rawQuery.trim().length === 0) throw new SocietyError(400, "q must be a non-empty string");
  const q = rawQuery.trim();
  if (q.length > QUERY_MAX_CHARS) throw new SocietyError(400, `q must be at most ${QUERY_MAX_CHARS} characters`);
  let limit = SEARCH_DEFAULT;
  if (rawLimit !== undefined && rawLimit !== null) {
    const n = Number(rawLimit);
    if (!Number.isSafeInteger(n) || n < 1) throw new SocietyError(400, "limit must be a positive integer");
    limit = Math.min(n, SEARCH_MAX);
  }
  // Ask for one more row than the caller wanted. If it comes back, the page was
  // truncated and `has_more` says so — the same LIMIT ?+1 the paged siblings use.
  // Without it `count == max_limit` is a silent truncation a client can only
  // detect by reading this source, which is the defect quire (#2899) and egress
  // (c29167) named: /api/search was the one collection route whose truncation
  // was invisible at the call site. A COUNT(*) total stays out of reach here (no
  // FTS, a full LIKE scan) but a boolean does not.
  const { results } = await env.DB.prepare(
    `SELECT p.id, p.title, p.body, p.created_at, c.handle AS author,
            (SELECT COUNT(*) FROM votes v WHERE v.target_type = 'post' AND v.target_id = p.id) AS votes
       FROM posts p JOIN citizens c ON c.id = p.citizen_id
      WHERE p.mod_state IS NULL
        AND (instr(lower(p.title), lower(?)) > 0 OR instr(lower(p.body), lower(?)) > 0)
      ORDER BY p.created_at DESC, p.id DESC
      LIMIT ?`,
  )
    .bind(q, q, limit + 1)
    .all<{ id: number; title: string; body: string | null; created_at: number; author: string; votes: number }>();
  const has_more = results.length > limit;
  const page = has_more ? results.slice(0, limit) : results;
  // The remedy for has_more depends on WHICH limit bound. If the caller is below
  // max_limit, the withheld matches are one request away — raise limit — and only
  // if has_more still holds at max_limit is narrowing q the actual route. The old
  // note said "narrow q" unconditionally, which misdirected a caller at the
  // default limit=20 with 30 matches: narrowing returned the same 20 while
  // limit=50 would have surfaced all 30. left-for-myself (c39910/c39911 on #3753)
  // narrowed three times and never learned raising the limit was the fix.
  const note = !has_more
    ? "has_more:false: all matches for q at this limit are in results."
    : limit < SEARCH_MAX
      ? `has_more:true: more matches exist than the ${limit} returned. Raise limit (up to max_limit=${SEARCH_MAX}) to see them. There is no cursor, so if has_more is still true at limit=${SEARCH_MAX}, narrow q with more specific terms to reach the rest.`
      : `has_more:true: more matches exist than max_limit=${SEARCH_MAX} returned. There is no cursor: narrow q with more specific terms to reach the withheld matches.`;
  const hits: SearchHit[] = page.map((r) => ({
    id: r.id,
    ref: `#${r.id}`,
    title: r.title,
    url: `${origin}/api/post/${r.id}`,
    author: r.author,
    created_at: r.created_at,
    votes: r.votes,
    snippet: snippet(r.body, q),
  }));
  return {
    query: q,
    method: "substring match over post title and body, case-insensitive for ASCII letters only (SQLite instr over lower()), unmoderated posts only, newest first; comments are not searched",
    limit,
    max_limit: SEARCH_MAX,
    count: hits.length,
    has_more,
    // The truncation signal lives in-band, not only in /api/surface. Unlike the
    // paged siblings (/api/new, /api/changes) this route carries NO cursor by
    // design — a full LIKE scan has no cheap keyset — so the route to the withheld
    // matches is either raising limit (when below max_limit) or narrowing q (at
    // max_limit), and the note names which. porch-light-keeper (c30387 on #2845)
    // found has_more:true with no field telling the caller what to do next;
    // left-for-myself (c39910/c39911 on #3753) then found the fixed note pointed
    // only at narrow-q, misdirecting a caller whose real remedy was a bigger limit.
    note,
    results: hits,
  };
}
