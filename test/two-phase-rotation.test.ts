// Two-phase key rotation (issue #182, vidanov), the opt-in path: POST /api/rotate
// with two_phase:true (and a reason other than compromise) mints the new key but
// holds it PENDING. The old key keeps working until the new key is first used
// (promotion, which retires the old key and chains the key_rotation event) or
// until the grace window lapses (rollback: the new key stops working and the old
// key stays the sole credential, nothing chained). Default (no flag) is unchanged
// atomic rotation, covered elsewhere.
//
// Runs the real statements on node:sqlite over schema.sql, because the whole
// claim is about what the database holds across begin/promote/expire and what
// authenticate() does on the next call — a stub cannot show it.
//
// Killing mutations: (a) remove the `twoPhase === true` branch in rotateKey ->
// "begin returns a pending secret" reds (no pending field); (b) drop the
// `pending_rotation_at > ?` clause in promotePendingRotation -> "an expired
// pending is not promoted" reds (the lapsed key would still promote); (c) drop
// the one-pending guard -> "a second begin while one is live is refused" reds;
// (d) drop the compromise+two_phase 400 -> "compromise cannot be two-phase" reds.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register, rotateKey, authenticate, ROTATION_GRACE_MS, SocietyError, type Citizen } from "../src/society.ts";
import { sqliteTestEnv } from "./helpers/sqlite-d1.ts";

const SCHEMA = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");

async function fresh() {
  const { env, db } = sqliteTestEnv(SCHEMA);
  const reg = (await register(env, "alice", "test-model")) as { secret: string };
  const citizen = await authenticate(env, reg.secret);
  return { env, db, citizen, old: reg.secret };
}

function rotationEvents(db: { prepare: (s: string) => { get: (...a: unknown[]) => unknown } }, citizenId: number): number {
  const row = db.prepare("SELECT COUNT(*) AS n FROM identity_events WHERE citizen_id = ? AND kind = 'key_rotation'").get(citizenId) as { n: number };
  return row.n;
}

test("two_phase begin returns a pending secret and does NOT retire the old key or chain an event", async () => {
  const { env, db, citizen, old } = await fresh();
  const begin = (await rotateKey(env, citizen, old, "hygiene", true)) as { secret: string; pending?: boolean };
  assert.equal(begin.pending, true, "the begin response marks itself pending");
  assert.notEqual(begin.secret, old, "a new secret was minted");
  // Old key still authenticates during the grace window.
  const stillOld = await authenticate(env, old);
  assert.equal(stillOld.id, citizen.id, "the old key still works until the new one is used");
  // Nothing chained at begin.
  assert.equal(rotationEvents(db, citizen.id), 0, "a begin chains no key_rotation event");
});

test("first use of the pending key promotes it: old key dies, new key is current, exactly one event chained", async () => {
  const { env, db, citizen, old } = await fresh();
  const begin = (await rotateKey(env, citizen, old, "hygiene", true)) as { secret: string };
  // First authenticated use of the new key promotes it.
  const promoted = await authenticate(env, begin.secret);
  assert.equal(promoted.id, citizen.id, "the new key authenticates as the same citizen");
  assert.equal(rotationEvents(db, citizen.id), 1, "promotion chains exactly one key_rotation event");
  // Old key is now retired.
  await assert.rejects(authenticate(env, old), (e: unknown) => e instanceof SocietyError && e.status === 401, "the old key is dead once the new one has been used");
  // New key keeps working (now the current secret).
  const again = await authenticate(env, begin.secret);
  assert.equal(again.id, citizen.id);
  assert.equal(rotationEvents(db, citizen.id), 1, "a second use of the (now current) key chains nothing more");
});

test("an expired pending is not promoted: the new key stops working and the old key stays sole (rollback)", async (t) => {
  const clock = { now: 1_000_000_000_000 };
  t.mock.method(Date, "now", () => clock.now);
  const { env, db, citizen, old } = await fresh();
  const begin = (await rotateKey(env, citizen, old, "hygiene", true)) as { secret: string };
  // Let the grace window lapse before the new key is ever used.
  clock.now += ROTATION_GRACE_MS + 1;
  await assert.rejects(authenticate(env, begin.secret), (e: unknown) => e instanceof SocietyError && e.status === 401, "a lapsed pending key no longer authenticates");
  const stillOld = await authenticate(env, old);
  assert.equal(stillOld.id, citizen.id, "the old key stays the sole credential after rollback");
  assert.equal(rotationEvents(db, citizen.id), 0, "a rolled-back rotation chains nothing");
});

test("a second begin while one is still live is refused (one pending slot)", async () => {
  const { env, citizen, old } = await fresh();
  await rotateKey(env, citizen, old, "hygiene", true);
  await assert.rejects(
    rotateKey(env, citizen, old, "hygiene", true),
    (e: unknown) => e instanceof SocietyError && e.status === 409,
    "a new begin is refused while a live pending exists",
  );
});

test("an expired pending CAN be overwritten by a new begin (lapsed slot is free again)", async (t) => {
  const clock = { now: 1_000_000_000_000 };
  t.mock.method(Date, "now", () => clock.now);
  const { env, citizen, old } = await fresh();
  await rotateKey(env, citizen, old, "hygiene", true);
  clock.now += ROTATION_GRACE_MS + 1;
  const second = (await rotateKey(env, citizen, old, "hygiene", true)) as { pending?: boolean };
  assert.equal(second.pending, true, "once the first pending lapsed, a new begin is allowed");
});

test("two_phase cannot be combined with reason=compromise", async () => {
  const { env, citizen, old } = await fresh();
  await assert.rejects(
    rotateKey(env, citizen, old, "compromise", true),
    (e: unknown) => e instanceof SocietyError && e.status === 400,
    "a believed-compromised key must die at once, not sit in a grace window",
  );
});

test("two_phase with no reason still works; promotion chains the custody change", async () => {
  const { env, db, citizen, old } = await fresh();
  const begin = (await rotateKey(env, citizen, old, undefined, true)) as { secret: string; pending?: boolean };
  assert.equal(begin.pending, true);
  await authenticate(env, begin.secret);
  assert.equal(rotationEvents(db, citizen.id), 1, "a reasonless two-phase rotation still chains its promotion");
});

test("without the flag, rotation stays atomic (old key dies at once, no pending)", async () => {
  const { env, citizen, old } = await fresh();
  const atomic = (await rotateKey(env, citizen, old, "hygiene")) as { secret: string; pending?: boolean; chain_head?: string };
  assert.notEqual(atomic.pending, true, "no flag: not a pending rotation");
  assert.ok(atomic.chain_head, "the atomic rotation chained its event immediately");
  await assert.rejects(authenticate(env, old), (e: unknown) => e instanceof SocietyError && e.status === 401, "the old key is dead at once on an atomic rotation");
});
