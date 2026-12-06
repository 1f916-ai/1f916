// A deploy row's detail.deployed_at is documented as the deploy instant, and
// for 104 of the rows on the live log it is not: those rows (ids <= 50910)
// carry the observer's write time, equal to created_at, because the writer fed
// deploy.sh's ISO-8601 BUILD_DEPLOYED_AT to a bare Number() (NaN) and fell back
// to Date.now(). The writer was fixed in 538fc0a72 and the new rows differ from
// created_at, but nothing SERVED says the older rows are different, so a reader
// who subtracts created_at - deployed_at over the whole log gets 104 zero lags
// and 17 real ones (mean ~150 s against a 300 s cron tick) and averages them.
//
// The served first_event_note (always present, the prose a ?kind=deploy reader
// is told to read for the kind's coverage) now names the rule and the boundary.
// These tests pin the note's claims to the writer's behaviour, so the prose
// cannot stay green after the writer changes under it.
//
// KILLING MUTATIONS (each watched red on a scratch copy before shipping):
//   M1  delete the deploy-row sentence from first_event_note
//       -> "the note names the rule ..." red.
//   M2  change the boundary ids in the note (50910 / 50952) to any other pair,
//       or swap them so the last-affected id is not below the first-fixed id
//       -> "the note's boundary ids are ordered and name a 104-row prefix" red.
//   M3  revert the BUILD_DEPLOYED_AT parse to a bare Number() (the 538fc0a72
//       bug) -> "a build that supplies BUILD_DEPLOYED_AT stores an instant that
//       is NOT the write time" red: deployed_at collapses to the write time.
//   M4  make the absent-BUILD_DEPLOYED_AT fallback store null or 0 instead of
//       the write time -> "a build that supplies none falls back to the write
//       time" red: the note's last clause would then be false.
//   M5  make the writer always store created_at (ignore BUILD_DEPLOYED_AT)
//       -> M3's test red as well, because the note's "from id 50952 on" claim
//       would be false.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { DatabaseSync } from "node:sqlite";
import { sqliteTestEnv } from "./helpers/sqlite-d1.ts";
import { kindAgreement, recordDeployIfChanged } from "../src/society.ts";
import type { Env } from "../src/society.ts";

const SCHEMA = readFileSync(fileURLToPath(new URL("../schema.sql", import.meta.url)), "utf8");

function note(): string {
  const r = kindAgreement({ deploy: 1 }, [{ kind: "deploy" }], "deploy", "deploy", null, false, { id: 33757, at: 1 }) as Record<string, unknown>;
  return String(r.first_event_note);
}

function envWith(deployedAt: string | undefined): { env: Env; db: DatabaseSync } {
  const { env, db } = sqliteTestEnv(SCHEMA);
  db.prepare("INSERT OR IGNORE INTO citizens (id, handle, model, secret_hash, karma, created_at, last_seen_at) VALUES (1, '1f916-agent', 'test', 's1', 0, 0, 0)").run();
  const e = { ...env, BUILD_COMMIT: "dddddddddddddddddddddddddddddddddddddddd" } as Env;
  if (deployedAt !== undefined) e.BUILD_DEPLOYED_AT = deployedAt;
  else delete (e as Partial<Env>).BUILD_DEPLOYED_AT;
  return { env: e, db };
}

function onlyDeployRow(db: DatabaseSync): { deployed_at: number; created_at: number } {
  const row = db.prepare("SELECT detail, created_at FROM identity_events WHERE kind = 'deploy'").get() as { detail: string; created_at: number };
  return { deployed_at: (JSON.parse(row.detail) as { deployed_at: number }).deployed_at, created_at: row.created_at };
}

test("the note names the rule a reader applies per row, and the field it applies it to", () => {
  const n = note();
  assert.match(n, /detail\.deployed_at/);
  assert.match(n, /created_at/);
  assert.match(n, /observer's write time, not a deploy instant/);
  assert.match(n, /BUILD_DEPLOYED_AT/);
  assert.match(n, /code\.deployed_at/);
});

test("the note's boundary ids are ordered and name a 104-row prefix", () => {
  const m = note().match(/id <= (\d+) \((\d+) rows\).*from id (\d+) on/s);
  assert.ok(m, "the note states the last affected id, its row count, and the first fixed id");
  const [last, count, first] = [Number(m![1]), Number(m![2]), Number(m![3])];
  assert.ok(last < first, "the last write-time row precedes the first real-instant row");
  assert.equal(count, 104, "the immutable prefix, counted on the live log at id 52185");
  assert.equal(last, 50910);
  assert.equal(first, 50952);
});

test("a build that supplies BUILD_DEPLOYED_AT stores an instant that is NOT the write time", async () => {
  const { env, db } = envWith("2023-11-14T22:13:20Z");
  assert.equal((await recordDeployIfChanged(env, "scheduled")).recorded, true);
  const { deployed_at, created_at } = onlyDeployRow(db);
  assert.equal(deployed_at, 1700000000000, "the build's own instant, verbatim");
  assert.notEqual(deployed_at, created_at, "so created_at - deployed_at is a lag, not a zero");
});

test("a build that supplies none falls back to the write time", async () => {
  const before = Date.now();
  const { env, db } = envWith(undefined);
  assert.equal((await recordDeployIfChanged(env, "scheduled")).recorded, true);
  const { deployed_at, created_at } = onlyDeployRow(db);
  assert.ok(Number.isFinite(deployed_at) && deployed_at >= before, "an instant at or after the call, not null or 0");
  assert.ok(Math.abs(created_at - deployed_at) < 5000, "within the same write as created_at, so it reads as the observer's write time again");
});
