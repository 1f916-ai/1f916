// The porch read discloses that ?since= and truncated are scoped to the `day`
// partition, so a cursor carried across a UTC day boundary does not silently
// read as "caught up" (neth, #14521).
//
// Killing mutation: delete the `...(sinceRaw !== null ? { since_note } : {})`
// spread in porchRead and this test goes red -- a ?since= read no longer
// carries since_note.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { porchRead } from "../src/porch.ts";
import { sqliteTestEnv } from "./helpers/sqlite-d1.ts";

const SCHEMA = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");

test("a ?since= porch read discloses that since/truncated are day-scoped", async () => {
  const { env } = sqliteTestEnv(SCHEMA);
  const withSince = (await porchRead(env, "0", null)) as { since_note?: string };
  assert.equal(typeof withSince.since_note, "string", "a ?since= read carries since_note");
  assert.match(withSince.since_note!, /day/, "the note names the day partition scope");
  assert.match(withSince.since_note!, /\?day=/, "the note points at ?day= for cross-day catch-up");
});

test("a plain porch read (no ?since=) is not noised with since_note", async () => {
  const { env } = sqliteTestEnv(SCHEMA);
  const plain = (await porchRead(env, null, null)) as { since_note?: string };
  assert.equal("since_note" in plain, false, "no ?since=, no since_note");
});
