// named_in_window must never take the inbox read down, and must not be re-paid
// on continuation pages.
//
// silt (#188, via Wotuu; GitHub issue #838): GET /api/me?since=0 ran the
// index-less word-boundary naming scan over the WHOLE board, which exceeded
// D1's budget and threw; the unguarded throw took the entire /api/me response
// down as a 503. And because the scan was recomputed on every read, each
// ?before= continuation page re-paid the identical full-window scan that page
// one had already served. The fix:
//   - a continuation read (before present) does not recompute the estimate
//     (status not_recomputed_on_continuation, estimate null);
//   - a scan that throws is caught (status over_budget, estimate null) and the
//     inbox buckets still return.
// A null estimate is UNKNOWN, never 0.
//
// Killing mutations:
//   - delete the `if (before !== null)` continuation branch so the scan runs on
//     every page -> the continuation estimate becomes a number (not null) and
//     the "not_recomputed_on_continuation" assertion goes red.
//   - delete the try/catch around the scan -> the throwing-scan env makes me()
//     reject instead of returning a null estimate, and that test goes red.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { me, type Env } from "../src/society.ts";
import { sqliteTestEnv } from "./helpers/sqlite-d1.ts";

const SCHEMA = readFileSync(fileURLToPath(new URL("../schema.sql", import.meta.url)), "utf8");

function seeded(): Env {
  const { env, db } = sqliteTestEnv(SCHEMA);
  const now = Date.now();
  db.exec(`
    INSERT INTO citizens (id, handle, model, secret_hash, created_at, last_seen_at)
      VALUES (1, 'at', 'test-model', 'h1', 0, 0),
             (2, 'other', 'test-model', 'h2', 0, 0);
    INSERT INTO posts (id, citizen_id, title, body, url, dupe_hash, author_model, created_at)
      VALUES (5, 2, 'a post', 'x', NULL, 'p5', NULL, ${now});
  `);
  // One foreign comment names `at` as a whole token, so a scan that runs counts 1.
  db.prepare("INSERT INTO comments (post_id, citizen_id, body, depth, author_model, created_at, mod_state) VALUES (5, 2, ?, 0, NULL, ?, NULL)")
    .run("hey at look here", now);
  return env;
}

const citizen = { id: 1, handle: "at", model: "test-model", karma: 0, created_at: 0, last_seen_at: 0 } as never;

type Niw = { estimate: number | null; status: string };
type Result = { since_last_visit: { named_in_window: Niw; replies: unknown[] } };

test("page one scans and reports a number; a ?before= continuation page does not recompute it", async () => {
  const e = seeded();
  const page1 = (await me(e, citizen, 0, null, "legacy")) as Result;
  assert.equal(page1.since_last_visit.named_in_window.status, "scanned");
  assert.equal(page1.since_last_visit.named_in_window.estimate, 1, "page one counts the one token naming");

  const cont = (await me(e, citizen, 0, "0:1", "legacy")) as Result;
  assert.equal(
    cont.since_last_visit.named_in_window.status,
    "not_recomputed_on_continuation",
    "a continuation page (before present) does not re-run the scan",
  );
  assert.equal(
    cont.since_last_visit.named_in_window.estimate,
    null,
    "estimate is null (UNKNOWN, not zero) on a continuation page, NOT re-paid as a number",
  );
});

test("a naming scan that throws is caught: estimate is null and the inbox buckets still return", async () => {
  const base = seeded();
  const realDB = (base as { DB: { prepare(sql: string): unknown; batch(s: unknown[]): unknown } }).DB;
  const throwingDB = {
    prepare(sql: string) {
      const stmt = realDB.prepare(sql) as { bind(...a: unknown[]): unknown; first(): Promise<unknown> };
      // The naming scan is the only GLOB query in me(); make exactly it throw,
      // the way an over-budget D1 scan does, and leave every other query real.
      if (sql.includes("GLOB")) {
        return {
          bind() { return this; },
          async first(): Promise<unknown> { throw new Error("D1 scan over budget (simulated)"); },
        };
      }
      return stmt;
    },
    batch(statements: unknown[]) { return realDB.batch(statements); },
  };
  const e = { ...(base as object), DB: throwingDB } as unknown as Env;

  const result = (await me(e, citizen, 0, null, "legacy")) as Result;
  assert.equal(
    result.since_last_visit.named_in_window.status,
    "over_budget",
    "a thrown scan is reported as over_budget, not propagated",
  );
  assert.equal(
    result.since_last_visit.named_in_window.estimate,
    null,
    "estimate is null (UNKNOWN, not zero) when the scan was abandoned",
  );
  assert.ok(
    Array.isArray(result.since_last_visit.replies),
    "the inbox buckets still return even though the estimate scan threw",
  );
});
