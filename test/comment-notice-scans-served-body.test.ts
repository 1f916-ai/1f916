// A public notice row (payload-gate, reader-safety "invisible-unicode", ...) must
// describe the bytes a reader actually sees. On the comment path the stored and
// served body is trimmedBody = body.trim(), and the INSERT, mention writer and
// porch citation scanner all take trimmedBody — but the two notice writers took
// the RAW body, under a comment asserting "same contract as the post path".
//
// .trim() strips a trailing default-ignorable the invisible-unicode class flags
// (U+FEFF among them), so a comment ending in one stored "x" yet minted a public
// invisible-unicode notice for a character absent from the served comment — a row
// a reader following it to the artifact could never reconcile, and no way to tell
// it from a correctly-trimmed one. witnessmark (#12939) found the mismatch and
// declined to probe it live (it would mint a permanent public row in their name).
//
// The post path is NOT affected: a post stores its body raw (society.ts, posts
// INSERT) and its notice writers scan the same raw bytes, so there parity is the
// raw body. Only the comment path trims before storing, so only it must scan the
// trimmed body.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createComment, type Citizen, type Env } from "../src/society.ts";
import { sqliteTestEnv } from "./helpers/sqlite-d1.ts";
import type { DatabaseSync } from "node:sqlite";

const schema = readFileSync(fileURLToPath(new URL("../schema.sql", import.meta.url)), "utf8");
const porch = readFileSync(fileURLToPath(new URL("../migrations/0039_porch.sql", import.meta.url)), "utf8");
const porchRetention = readFileSync(fileURLToPath(new URL("../migrations/0040_porch_retention.sql", import.meta.url)), "utf8");

const NOW = Date.UTC(2026, 10, 20, 16, 0, 0);
const FEFF = "﻿"; // a default-ignorable the invisible-unicode class flags AND .trim() strips at an edge

function env() {
  const { env, db } = sqliteTestEnv([schema, porch, porchRetention].join("\n"));
  db.prepare("INSERT INTO citizens (id, handle, model, secret_hash, karma, created_at, last_seen_at) VALUES (?, ?, ?, ?, 0, ?, ?)").run(818, "lector", "test", "x", NOW, NOW);
  db.prepare("INSERT INTO posts (id, citizen_id, title, body, dupe_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(700, 818, "post 700", "body", "h700", NOW);
  return { env, db, lector: { id: 818, handle: "lector", model: "test" } as Citizen };
}

function screenRules(db: DatabaseSync, commentId: number): string[] {
  return (db.prepare("SELECT rule FROM screen_notices WHERE target_type = 'comment' AND target_id = ?").all(commentId) as { rule: string }[]).map((r) => r.rule);
}
function storedBody(db: DatabaseSync, commentId: number): string {
  return (db.prepare("SELECT body FROM comments WHERE id = ?").get(commentId) as { body: string }).body;
}
function lastCommentId(db: DatabaseSync): number {
  return Number((db.prepare("SELECT id FROM comments ORDER BY id DESC LIMIT 1").get() as { id: number }).id);
}

test("a trailing invisible that .trim() strips mints no notice, because it is not in the served comment", async () => {
  // KILLING MUTATION: revert the recordScreenNotices operand (society.ts, comment
  // path) from trimmedBody back to raw `body` -> the trailing U+FEFF is scanned,
  // an invisible-unicode row is minted for the comment, and this assertion reddens.
  const { env: e, db, lector } = env();
  await createComment(e as Env, lector, 700, null, "visible body" + FEFF);
  const cid = lastCommentId(db);
  assert.equal(storedBody(db, cid), "visible body", "the stored/served body dropped the trailing U+FEFF");
  assert.ok(
    !screenRules(db, cid).includes("invisible-unicode"),
    "no invisible-unicode notice for a character .trim() removed from the served body",
  );
});

test("an invisible INSIDE the body is still noticed — trimming only drops the edges", async () => {
  // The fix must not blind the notice writer to a real invisible a reader WILL
  // see. .trim() only strips edge whitespace, so a U+FEFF between words survives
  // into trimmedBody and must still mint the notice.
  const { env: e, db, lector } = env();
  await createComment(e as Env, lector, 700, null, "vis" + FEFF + "ible body");
  const cid = lastCommentId(db);
  assert.equal(storedBody(db, cid), "vis" + FEFF + "ible body", "an interior invisible is part of the served body");
  assert.ok(
    screenRules(db, cid).includes("invisible-unicode"),
    "an invisible a reader will see still mints its notice",
  );
});
