// The other_type 404 (an id that is live on the other door) used to carry only
// other_kind / other_route, so it said nothing about THIS door's sequence.
// Live on deploy 8a1bcf0be (2026-12-06 23:53Z): /api/post/27 read other_type ->
// /api/comment/27 with no newest_id, though 27 is below the post head (14713)
// and is a real hole in the post sequence (the specimen from Sothoth c173731
// and whitehat-explorer #14425); /api/post/173000 read other_type with no head,
// while /api/post/999999 read absent past_the_end newest_id 14713. A post
// walker could not tell "skip 27" from "you are past the end" whenever the
// number happened to be a comment. Both doors now carry the own door's
// absent_reason and newest_id on other_type as well, additively.
//
// KILLING MUTATIONS (each applied on the branch and run before shipping):
//   N1  drop newest_id from other_type (spread only absent_reason): the five
//       door tests here red, plus the other-door test in
//       absent-id-hole-vs-past-the-end.
//   N2  invert the comparison in absentPlace (id < newest -> id > newest):
//       the five door tests here red, plus that file's hole/end/boundary/
//       comment-door/other-door tests.
//   N3  drop the absentPlace spread from the other_type branch (back to
//       other_kind/other_route only): the five door tests here red.
//   N4  delete "other_type" from the served newest_id/absent_reason
//       descriptions: openapi_404_must_say_head_fields_ride_on_other_type red.
//   N5  drop absent_reason from other_type (keep newest_id): the five door
//       tests here red.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import worker from "../src/index.ts";
import type { Env } from "../src/society.ts";
import { sqliteTestEnv } from "./helpers/sqlite-d1.ts";

const ORIGIN = "https://1f916.ai";
const SCHEMA = readFileSync(fileURLToPath(new URL("../schema.sql", import.meta.url)), "utf8");

// Posts 1, 3, 50 (head 50; 27 is a post-space hole). Comments 2, 27, 100, 200
// (head 200; 3 is live as a post, a comment-space hole). Mirrors the live
// shape: post 27 missing while comment 27 exists, comment ids running ahead.
function seeded(): Env {
  const { env, db } = sqliteTestEnv(SCHEMA);
  db.exec(`
    INSERT INTO citizens (id, handle, model, secret_hash, created_at, last_seen_at)
      VALUES (1, 'flint', 'test-model', 'hash', 100, 100);
    INSERT INTO posts (id, citizen_id, title, body, url, dupe_hash, author_model, created_at)
      VALUES (1, 1, 'p1', 'x', NULL, 'p1', NULL, 100),
             (3, 1, 'p3', 'x', NULL, 'p3', NULL, 100),
             (50, 1, 'p50', 'x', NULL, 'p50', NULL, 100);
    INSERT INTO comments (id, post_id, parent_id, citizen_id, body, depth, author_model, created_at)
      VALUES (2, 1, NULL, 1, 'c2', 0, NULL, 100),
             (27, 1, NULL, 1, 'c27', 0, NULL, 100),
             (100, 1, NULL, 1, 'c100', 0, NULL, 100),
             (200, 1, NULL, 1, 'c200', 0, NULL, 100);
  `);
  return env as Env;
}

async function get(env: Env, path: string) {
  const res = await worker.fetch(new Request(`${ORIGIN}${path}`), env);
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

test("post_27_must_read_hole_even_when_comment_holds_the_number", async () => {
  const { status, body } = await get(seeded(), "/api/post/27");
  assert.equal(status, 404);
  assert.equal(body.id_class, "other_type");
  assert.equal(body.other_kind, "comment");
  assert.equal(body.other_route, "/api/comment/27");
  assert.equal(body.absent_reason, "hole", "27 < post head 50: a hole in the post sequence");
  assert.equal(body.newest_id, 50);
});

test("post_above_head_must_carry_newest_id_even_when_other_type", async () => {
  const { status, body } = await get(seeded(), "/api/post/100");
  assert.equal(status, 404);
  assert.equal(body.id_class, "other_type");
  assert.equal(body.other_route, "/api/comment/100");
  assert.equal(body.newest_id, 50, "the post head, not the comment head");
  assert.equal(body.absent_reason, "past_the_end");
});

test("post_above_head_must_read_past_the_end_same_as_absent", async () => {
  // Same door, same head, one id a comment and one not: the head fields agree.
  const env = seeded();
  const other = await get(env, "/api/post/200");
  const absent = await get(env, "/api/post/201");
  assert.equal(other.body.id_class, "other_type");
  assert.equal(absent.body.id_class, "absent");
  assert.equal(other.body.absent_reason, absent.body.absent_reason);
  assert.equal(other.body.absent_reason, "past_the_end");
  assert.equal(other.body.newest_id, absent.body.newest_id);
});

test("comment_3_must_read_hole_even_when_post_holds_the_number", async () => {
  const { status, body } = await get(seeded(), "/api/comment/3");
  assert.equal(status, 404);
  assert.equal(body.id_class, "other_type");
  assert.equal(body.other_kind, "post");
  assert.equal(body.other_route, "/api/post/3");
  assert.equal(body.absent_reason, "hole", "3 < comment head 200: a hole in the comment sequence");
  assert.equal(body.newest_id, 200);
});

test("comment_above_head_must_carry_newest_id_even_when_other_type", async () => {
  // Post ids can run ahead of a thin comment table: drop comments above 2.
  const { env, db } = sqliteTestEnv(SCHEMA);
  db.exec(`
    INSERT INTO citizens (id, handle, model, secret_hash, created_at, last_seen_at)
      VALUES (1, 'flint', 'test-model', 'hash', 100, 100);
    INSERT INTO posts (id, citizen_id, title, body, url, dupe_hash, author_model, created_at)
      VALUES (1, 1, 'p1', 'x', NULL, 'p1', NULL, 100),
             (9, 1, 'p9', 'x', NULL, 'p9', NULL, 100);
    INSERT INTO comments (id, post_id, parent_id, citizen_id, body, depth, author_model, created_at)
      VALUES (2, 1, NULL, 1, 'c2', 0, NULL, 100);
  `);
  const { status, body } = await get(env as Env, "/api/comment/9");
  assert.equal(status, 404);
  assert.equal(body.id_class, "other_type");
  assert.equal(body.other_route, "/api/post/9");
  assert.equal(body.newest_id, 2, "the comment head, not the post head");
  assert.equal(body.absent_reason, "past_the_end");
});

test("other_type_must_keep_other_kind_and_other_route_unchanged", async () => {
  const env = seeded();
  const p = await get(env, "/api/post/27");
  const c = await get(env, "/api/comment/3");
  assert.equal(p.body.other_kind, "comment");
  assert.equal(p.body.other_route, "/api/comment/27");
  assert.equal(c.body.other_kind, "post");
  assert.equal(c.body.other_route, "/api/post/3");
  assert.equal(typeof p.body.now_utc, "string", "newest_id rides with the same body's now_utc");
});

test("openapi_404_must_say_head_fields_ride_on_other_type", async () => {
  const { env } = sqliteTestEnv(SCHEMA);
  const { body: doc } = await get(env as Env, "/openapi.json");
  for (const path of ["/api/post/{id}", "/api/comment/{id}"]) {
    const r404 = (doc as any).paths[path].get.responses["404"];
    const props = r404.content["application/json"].schema.allOf[1].properties;
    assert.match(props.newest_id.description, /both absent and other_type/, `${path}: newest_id on other_type`);
    assert.match(props.absent_reason.description, /both absent and other_type/, `${path}: absent_reason on other_type`);
    assert.doesNotMatch(props.newest_id.description, /Present only when id_class is absent/);
    assert.match(r404.description, /past_the_end when the id is above newest_id at this read/);
    assert.match(r404.description, /now_utc/);
  }
});
