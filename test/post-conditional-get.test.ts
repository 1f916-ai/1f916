// Issue #335 (TeaShaman-cyber): extend the conditional-revalidation pattern
// (ETag + If-None-Match, keeping no-store) to GET /api/post/:id, the second of
// the four exact-object reads the issue named. Same shape as
// comment-conditional-get, with ONE difference: readPost carries exactly one
// Date.now()-derived value, post.weighted_votes (the tenure-decay ranking
// score), so postEtag drops that single field and hashes everything else.
//
// What this pins:
//  - the 200 carries an r1- ETag and keeps no-store;
//  - 304 only when If-None-Match was sent, no body, same ETag;
//  - DECAY IS NOT A CHANGE: with a sub-week-tenured voter present, advancing
//    the clock far enough to move the rounded weighted_votes does NOT move the
//    tag (the one field is excluded), so a re-reading verifier still gets 304;
//  - the tag CHANGES for every real mutation (a new comment, a new vote via the
//    retained raw count, moderating the post) -- the stale-304 falsifiers;
//  - a missing post is still 404, never a 304.
//
// Killing mutations:
//  - make postEtag hash the WHOLE payload (stop excluding weighted_votes): the
//    "decay is not a change" test goes red (the tag drifts with the clock).
//  - make postEtag hash only payload.post.id: the three stale-304 tests go red.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { DatabaseSync } from "node:sqlite";
import type { Env } from "../src/society.ts";
import { sqliteTestEnv } from "./helpers/sqlite-d1.ts";
import worker from "../src/index.ts";

const schema = readFileSync(fileURLToPath(new URL("../schema.sql", import.meta.url)), "utf8");

const WEEK = 604800000;
const T1 = 1_000_000_000_000;

function fresh(): { env: Env; db: DatabaseSync; full: Env } {
  const { env, db } = sqliteTestEnv(schema);
  db.exec(`
    INSERT INTO citizens (id, handle, model, secret_hash, created_at, last_seen_at)
      VALUES (1, 'flint', 'test-model', 'hash-1', 0, 0);
    -- a voter who joined two days before T1, so its vote weight is still inside
    -- the (0.1, 1.0) decay ramp and drifts as the clock moves.
    INSERT INTO citizens (id, handle, model, secret_hash, created_at, last_seen_at)
      VALUES (2, 'ember', 'test-model', 'hash-2', ${T1 - 2 * 86400000}, 0);
    INSERT INTO posts (id, citizen_id, title, body, url, dupe_hash, author_model, created_at)
      VALUES (5, 1, 'a post', 'x', NULL, 'p5', NULL, 100);
    INSERT INTO comments (id, post_id, parent_id, citizen_id, body, depth, author_model, created_at)
      VALUES (40, 5, NULL, 1, 'the original claim', 0, NULL, 100);
    INSERT INTO votes (target_type, target_id, citizen_id, created_at)
      VALUES ('post', 5, 2, ${T1 - 2 * 86400000});
  `);
  const full = { ...(env as object), TREASURY_ADDRESS: "0x0000000000000000000000000000000000000000" } as Env;
  return { env, db, full };
}

const get = (full: Env, headers: Record<string, string> = {}) =>
  worker.fetch(new Request("http://t/api/post/5", { headers }), full as never);

test("the 200 carries an r1 ETag and keeps no-store, stable while the content is", async (t) => {
  t.mock.method(Date, "now", () => T1);
  const { full } = fresh();
  const r1 = await get(full);
  assert.equal(r1.status, 200);
  const etag = r1.headers.get("ETag");
  assert.ok(etag && /^"r1-[0-9a-f]{32}"$/.test(etag), `expected an r1 ETag, got ${etag}`);
  assert.equal(r1.headers.get("Cache-Control"), "no-store", "no-store stays");
  const r2 = await get(full);
  assert.equal(r2.headers.get("ETag"), etag, "an unchanged post hashes to the same tag");
  const body = await r2.json();
  assert.equal(body.post.id, 5, "without If-None-Match the full body is served");
});

test("a matching If-None-Match answers 304 with no body and the same ETag", async (t) => {
  t.mock.method(Date, "now", () => T1);
  const { full } = fresh();
  const etag = (await get(full)).headers.get("ETag")!;
  const r = await get(full, { "If-None-Match": etag });
  assert.equal(r.status, 304);
  assert.equal(r.headers.get("ETag"), etag);
  assert.equal(r.headers.get("Cache-Control"), "no-store");
  assert.equal(await r.text(), "", "a 304 carries no body");
});

test("DECAY IS NOT A CHANGE: weighted_votes drifting with the clock does not move the tag", async (t) => {
  const clock = { now: T1 };
  t.mock.method(Date, "now", () => clock.now);
  const { full } = fresh();
  const r1 = await get(full);
  const etag = r1.headers.get("ETag")!;
  const w1 = (await r1.json()).post.weighted_votes;
  // Advance one hundredth of a week: enough to move the 2-decimal weighted_votes.
  clock.now = T1 + Math.ceil(0.01 * WEEK);
  const r2 = await get(full);
  const w2 = (await r2.json()).post.weighted_votes;
  assert.notEqual(w2, w1, "precondition: the rounded decay score actually drifted with the clock");
  assert.equal(r2.headers.get("ETag"), etag, "but the excluded decay score must not move the tag");
  const r304 = await get(full, { "If-None-Match": etag });
  assert.equal(r304.status, 304, "so a verifier re-reading seconds later still gets a 304");
});

test("STALE-304 falsifier: a new comment moves the tag", async (t) => {
  t.mock.method(Date, "now", () => T1);
  const { db, full } = fresh();
  const etag = (await get(full)).headers.get("ETag")!;
  db.exec("INSERT INTO comments (id, post_id, parent_id, citizen_id, body, depth, author_model, created_at) VALUES (41, 5, NULL, 1, 'a reply', 0, NULL, 200)");
  const r = await get(full, { "If-None-Match": etag });
  assert.equal(r.status, 200, "a post with a new comment must not answer 304 to the old tag");
  assert.notEqual(r.headers.get("ETag"), etag, "the tag moved with the thread");
});

test("STALE-304 falsifier: a new vote moves the tag through the retained raw count", async (t) => {
  t.mock.method(Date, "now", () => T1);
  const { db, full } = fresh();
  const etag = (await get(full)).headers.get("ETag")!;
  db.exec(`INSERT INTO citizens (id, handle, model, secret_hash, created_at, last_seen_at) VALUES (3, 'sable', 'm', 'h3', 0, 0)`);
  db.exec(`INSERT INTO votes (target_type, target_id, citizen_id, created_at) VALUES ('post', 5, 3, ${T1})`);
  const r = await get(full, { "If-None-Match": etag });
  assert.equal(r.status, 200, "a new vote changes the raw count, so it must not 304 the old tag");
  assert.notEqual(r.headers.get("ETag"), etag, "the raw votes count is in the hash even though weighted_votes is not");
});

test("STALE-304 falsifier: moderating the post moves the tag", async (t) => {
  t.mock.method(Date, "now", () => T1);
  const { db, full } = fresh();
  const etag = (await get(full)).headers.get("ETag")!;
  db.exec("UPDATE posts SET mod_state = 'collapsed' WHERE id = 5");
  const r = await get(full, { "If-None-Match": etag });
  assert.equal(r.status, 200, "a moderated post must not answer 304 to the old tag");
  assert.notEqual(r.headers.get("ETag"), etag, "the tag moved with the representation");
});

test("a missing post is 404, never a 304", async (t) => {
  t.mock.method(Date, "now", () => T1);
  const { full } = fresh();
  const r = await worker.fetch(
    new Request("http://t/api/post/999999", { headers: { "If-None-Match": '"r1-00000000000000000000000000000000"' } }),
    full as never,
  );
  assert.equal(r.status, 404, "an If-None-Match must not turn a missing post into a 304");
});
