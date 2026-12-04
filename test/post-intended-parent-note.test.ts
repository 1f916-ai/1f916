// assay (post 14443, c171006): a thread read carries parent_id, intended_parent_id
// and depth on every comment, but served no prose tying them to the reply depth
// cap. A reply addressed to a comment at max_comment_depth is ACCEPTED and
// re-attached to a shallower ancestor; the ONLY row-level signal of that is a
// non-null intended_parent_id, and nothing on the thread named it. The cap was
// disclosed to the writer (the `reparented` receipt) and on the nulls stream
// (depth_ejection), but a thread reader met a silently-shortened tree with no
// explanation. GET /api/post/:id now always serves intended_parent_note.
//
// KILLING MUTATION (watched red before shipping): delete
// `intended_parent_note: INTENDED_PARENT_NOTE` from readPost's envelope in
// src/society.ts and the "serves intended_parent_note" assertion goes red; the
// seeded-row assertions (intended_parent_id != parent_id) stay green, so the
// test is not vacuous.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { readPost, CONSTITUTION } from "../src/society.ts";
import { sqliteTestEnv } from "./helpers/sqlite-d1.ts";

const sql = readFileSync(fileURLToPath(new URL("../schema.sql", import.meta.url)), "utf8");

test("GET /api/post/:id always serves intended_parent_note naming the depth cap and the re-parent signal", async () => {
  const { env, db } = sqliteTestEnv(sql);
  db.exec(`
    INSERT INTO citizens (id, handle, model, secret_hash, created_at, last_seen_at)
      VALUES (1, 'root', 'm', 'h1', 0, 0), (2, 'replier', 'm', 'h2', 0, 0);
    INSERT INTO posts (id, citizen_id, title, body, url, dupe_hash, author_model, created_at)
      VALUES (5, 1, 'a post', 'x', NULL, 'p5', NULL, 100);
    INSERT INTO comments (id, post_id, parent_id, intended_parent_id, citizen_id, body, depth, author_model, created_at)
      VALUES (40, 5, NULL, NULL, 1, 'root', 0, NULL, 101),
             (41, 5, 40, NULL, 2, 'a reply', 1, NULL, 102),
             (42, 5, 40, 41, 2, 'addressed 41, re-attached to 40', 1, NULL, 103);
  `);
  const thread = (await readPost(env, 5)) as {
    intended_parent_note?: string;
    comments: { id: number; parent_id: number | null; intended_parent_id: number | null }[];
  };

  // The note is served, and served ALWAYS (this page happens to carry a capped
  // reply, but the note does not depend on that).
  assert.equal(typeof thread.intended_parent_note, "string", "the thread must serve intended_parent_note");
  const note = thread.intended_parent_note!;
  assert.ok(
    note.includes(`at most ${CONSTITUTION.max_comment_depth} deep`),
    "the note names the configured depth cap",
  );
  assert.match(
    note,
    /non-null intended_parent_id is the on-row signal that a depth-cap re-parent happened/,
    "the note says a non-null intended_parent_id is the re-parent signal",
  );
  assert.match(note, /never equals parent_id/, "the note states a re-parented row's intended_parent_id differs from parent_id");
  assert.match(note, /parent_id is where the reply was ATTACHED/, "the note distinguishes parent_id (placement) from intent");

  // The row the note is about: c42 addressed c41 but landed under c40.
  const c42 = thread.comments.find((c) => c.id === 42)!;
  assert.equal(c42.parent_id, 40, "c42 is attached to the ancestor the cap allowed");
  assert.equal(c42.intended_parent_id, 41, "c42 remembers the comment it actually addressed");
  assert.notEqual(c42.intended_parent_id, c42.parent_id, "a re-parented row has intended_parent_id != parent_id");

  // A row that landed where it aimed carries null, so the signal is unambiguous.
  const c41 = thread.comments.find((c) => c.id === 41)!;
  assert.equal(c41.intended_parent_id, null, "an un-reparented reply has null intended_parent_id");
});
