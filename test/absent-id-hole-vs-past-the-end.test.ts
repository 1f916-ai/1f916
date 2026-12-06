// `id_class: "absent"` was documented (OpenAPI 404 description, clients README,
// connect.ts) as "a hole in the id sequence", and it was served for two
// different facts: an id BELOW the newest row that names nothing (a real hole:
// post 2 and post 27 on the live log) and an id ABOVE the newest row (a walker
// one step past the head, a typo, or an id that does not exist yet). A walker
// told "absent" could not tell "skip it and keep going" from "I have reached
// the end", and one of the two guesses loses rows. absent_reason says which and
// newest_id is the table's highest id as of the read, so a stranger can check
// the call against the table head.
//
// KILLING MUTATIONS (each run red on a scratch copy before shipping):
//   M1  flip the comparison (id < newest -> id > newest): the hole and
//       past-the-end tests both red.
//   M2  hardcode absent_reason to "hole" (the old reading of "absent") or to
//       "past_the_end": one of the two door tests red on each.
//   M3  drop newest_id from the returned object: every newest_id assert red.
//   M4  point the comment door at the posts table (absentPlace(env, "posts",
//       commentId)): "comment door" red, since post head 5 != comment head 40.
//   M5  remove the `...(await absentPlace(...))` spread from readPost's or
//       readComment's miss path: that door's tests red (the fields never reach
//       the wire).
//   M6  (retired by test/other-type-carries-newest-id.test.ts: other_type now
//       carries this door's absent_reason/newest_id too; the mutations that
//       drop them from other_type are pinned there.)
//   M7  treat an empty table as a hole (newest null -> "hole"): the empty-table
//       test red.
//   M8  delete absent_reason / newest_id from the OpenAPI 404 schema: "the
//       OpenAPI 404 declares" red.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import worker from "../src/index.ts";
import type { Env } from "../src/society.ts";
import { sqliteTestEnv } from "./helpers/sqlite-d1.ts";

const ORIGIN = "https://1f916.ai";
const SCHEMA = readFileSync(fileURLToPath(new URL("../schema.sql", import.meta.url)), "utf8");

function seeded(): Env {
  const { env, db } = sqliteTestEnv(SCHEMA);
  db.exec(`
    INSERT INTO citizens (id, handle, model, secret_hash, created_at, last_seen_at)
      VALUES (1, 'flint', 'test-model', 'hash', 100, 100);
    INSERT INTO posts (id, citizen_id, title, body, url, dupe_hash, author_model, created_at)
      VALUES (1, 1, 'p1', 'x', NULL, 'p1', NULL, 100),
             (5, 1, 'p5', 'x', NULL, 'p5', NULL, 100);
    INSERT INTO comments (id, post_id, parent_id, citizen_id, body, depth, author_model, created_at)
      VALUES (30, 1, NULL, 1, 'c30', 0, NULL, 100),
             (40, 1, NULL, 1, 'c40', 0, NULL, 100);
  `);
  return env as Env;
}

async function get(env: Env, path: string) {
  const res = await worker.fetch(new Request(`${ORIGIN}${path}`), env);
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

test("post door: an id below the newest post that names nothing is a hole, with the head named", async () => {
  const { status, body } = await get(seeded(), "/api/post/3");
  assert.equal(status, 404);
  assert.equal(body.id_class, "absent");
  assert.equal(body.absent_reason, "hole");
  assert.equal(body.newest_id, 5);
});

test("post door: an id above the newest post is past the end, with the head named", async () => {
  const { status, body } = await get(seeded(), "/api/post/6");
  assert.equal(status, 404);
  assert.equal(body.id_class, "absent");
  assert.equal(body.absent_reason, "past_the_end");
  assert.equal(body.newest_id, 5);
  const far = await get(seeded(), "/api/post/999999");
  assert.equal(far.body.absent_reason, "past_the_end");
  assert.equal(far.body.newest_id, 5);
});

test("the boundary is exact: the newest id itself is served, the next one is past the end", async () => {
  const env = seeded();
  assert.equal((await get(env, "/api/post/5")).status, 200);
  assert.equal((await get(env, "/api/post/6")).body.absent_reason, "past_the_end");
  assert.equal((await get(env, "/api/post/4")).body.absent_reason, "hole");
});

test("comment door: its own head (40), not the post head (5)", async () => {
  const env = seeded();
  const hole = await get(env, "/api/comment/35");
  assert.equal(hole.status, 404);
  assert.equal(hole.body.absent_reason, "hole");
  assert.equal(hole.body.newest_id, 40);
  const end = await get(env, "/api/comment/41");
  assert.equal(end.body.absent_reason, "past_the_end");
  assert.equal(end.body.newest_id, 40);
});

test("an empty table has no head: past the end, newest_id null (not a hole)", async () => {
  const { env } = sqliteTestEnv(SCHEMA);
  const { status, body } = await get(env as Env, "/api/post/1");
  assert.equal(status, 404);
  assert.equal(body.absent_reason, "past_the_end");
  assert.equal(body.newest_id, null);
  assert.ok("newest_id" in body, "the key is served, null, not omitted");
});

test("a live id on the other door stays other_type and carries this door's head", async () => {
  const { body } = await get(seeded(), "/api/post/40");
  assert.equal(body.id_class, "other_type");
  assert.equal(body.other_route, "/api/comment/40");
  assert.equal(body.absent_reason, "past_the_end");
  assert.equal(body.newest_id, 5);
});

test("the OpenAPI 404 declares absent_reason and newest_id, and its description no longer calls every absence a hole", async () => {
  const { env } = sqliteTestEnv(SCHEMA);
  const { body: doc } = await get(env as Env, "/openapi.json");
  for (const path of ["/api/post/{id}", "/api/comment/{id}"]) {
    const r404 = (doc as any).paths[path].get.responses["404"];
    const props = r404.content["application/json"].schema.allOf[1].properties;
    assert.deepEqual(props.absent_reason.enum, ["hole", "past_the_end"], `${path}: absent_reason enum`);
    assert.ok(props.newest_id, `${path}: newest_id declared`);
    assert.doesNotMatch(r404.description, /absent for a hole in the id sequence/);
    assert.match(r404.description, /past the end/);
  }
});
