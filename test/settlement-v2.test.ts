// Settlement v2: what a listing can cost, and who is entitled.
//
// The defect these tests exist to make unrepeatable: 147 payout bindings and 5
// receipts, with no third number, read as 142 debts. A binding creates no
// liability, a submission creates no liability, and only an award does. Every
// test below fails if that stops being true.

import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import {
  AWARD_STATES,
  MockSettlementAdapter,
  SETTLEMENT_BLOCK_NOTE,
  assertAwardTransition,
  assertLiabilityInvariant,
  awardRefusal,
  commentIdFromArtifact,
  evaluateAutomaticCheck,
  listingEconomics,
  consumesSlot,
  isOutstanding,
  lapseStateFor,
  submissionState,
  validateAutomaticCheck,
  validateSettlement,
  wasEverPayable,
} from "../src/settlement.ts";
import { lapseExpiredAwards } from "../src/society.ts";

const DOLLAR = "1000000";

// ---------- the arithmetic, which is the whole point ----------

test("$1 x 3 awards, all three awarded, two paid, reads as capacity 0 and $1 still owed", () => {
  const e = listingEconomics({
    settlement_version: 2,
    amount_atomic: DOLLAR,
    max_awards: 3,
    awards: [{ state: "paid", amount_atomic: DOLLAR }, { state: "paid", amount_atomic: DOLLAR }, { state: "awarded", amount_atomic: DOLLAR }],
    open: true,
  });
  assert.equal(e.max_awards, 3);
  assert.equal(e.max_liability_atomic, "3000000");
  assert.equal(e.awarded_slots_used, 3);
  assert.equal(e.available_award_capacity, 0);
  assert.equal(e.amount_paid_atomic, "2000000");
  assert.equal(e.outstanding_awarded_atomic, "1000000");
  // The number the naive formula gets wrong. remaining_awards * award_amount
  // would be 0 here, and $1 is genuinely still owed.
  assert.equal(e.maximum_remaining_liability_atomic, "1000000");
  assert.notEqual(e.maximum_remaining_liability_atomic, String(Number(e.available_award_capacity) * Number(DOLLAR)));
  assertLiabilityInvariant(e);
});

test("capacity and money are separate: unawarded capacity is liability too", () => {
  const e = listingEconomics({
    settlement_version: 2, amount_atomic: DOLLAR, max_awards: 3,
    awards: [{ state: "awarded", amount_atomic: DOLLAR }],
    open: true,
  });
  assert.equal(e.available_award_capacity, 2, "one slot consumed of three");
  assert.equal(e.outstanding_awarded_atomic, "1000000", "the awarded slot is owed");
  assert.equal(e.maximum_remaining_liability_atomic, "3000000", "outstanding $1 plus two uncommitted slots at $1");
  assertLiabilityInvariant(e);
});

test("a $5 x 1 listing can never exceed $5 of liability no matter how many submissions or bindings exist", () => {
  // 100 submissions and 80 bindings are not represented in this input at all,
  // which is the structural answer to the whole complaint: they cannot change
  // the arithmetic because they are not part of it.
  const e = listingEconomics({
    settlement_version: 2, amount_atomic: "5000000", max_awards: 1,
    awards: [], open: true,
  });
  assert.equal(e.max_liability_atomic, "5000000");
  assert.equal(e.maximum_remaining_liability_atomic, "5000000");
  assert.equal(e.outstanding_awarded_atomic, "0");
  assert.equal(e.amount_paid_atomic, "0");
});

test("the two expirations are different economic facts, and only one returns a slot", () => {
  // A reserved seat nobody delivered on: nothing was earned, seat comes back.
  const unmet = listingEconomics({
    settlement_version: 2, amount_atomic: DOLLAR, max_awards: 2,
    awards: [{ state: "expired_unmet", amount_atomic: DOLLAR }], open: true,
  });
  assert.equal(unmet.awarded_slots_used, 0, "an unmet seat consumes no slot");
  assert.equal(unmet.outstanding_awarded_atomic, "0", "nothing was earned, so nothing is owed");
  assert.equal(unmet.expired_unclaimed_atomic, "0", "and nothing was earned-then-unclaimed");
  assert.equal(unmet.available_award_capacity, 2, "the seat is back on the market");

  // An entitlement that WAS earned and went unclaimed: the money stops being
  // owed, the slot stays spent, and the fact is reported on its own line.
  const unclaimed = listingEconomics({
    settlement_version: 2, amount_atomic: DOLLAR, max_awards: 2,
    awards: [{ state: "expired_unclaimed", amount_atomic: DOLLAR }], open: true,
  });
  assert.equal(unclaimed.awarded_slots_used, 1, "an earned entitlement keeps its slot; the work was accepted");
  assert.equal(unclaimed.available_award_capacity, 1);
  assert.equal(unclaimed.outstanding_awarded_atomic, "0", "past its declared claim window it is no longer owed");
  assert.equal(unclaimed.expired_unclaimed_atomic, DOLLAR, "and it is never invisible: it has its own line");
  assert.notEqual(unclaimed.expired_unclaimed_atomic, unmet.expired_unclaimed_atomic, "the two expiries can never be read as the same fact");

  const lapsed = unmet;

  const closed = listingEconomics({
    settlement_version: 2, amount_atomic: DOLLAR, max_awards: 3,
    awards: [{ state: "awarded", amount_atomic: DOLLAR }], open: false,
  });
  assert.equal(closed.available_award_capacity, 0, "a closed listing makes no new awards");
  assert.equal(closed.outstanding_awarded_atomic, "1000000", "but closing does not cancel an award already made");
  assert.equal(closed.maximum_remaining_liability_atomic, "1000000");
});

test("a listing posted before settlement v2 publishes nulls, never an invented cap, and never a verdict on its history", () => {
  const e = listingEconomics({ settlement_version: 1, amount_atomic: DOLLAR, max_awards: 1, awards: [], open: true });
  assert.equal(e.max_liability_atomic, null);
  assert.equal(e.max_awards, null);
  assert.equal(e.available_award_capacity, null);
  assert.equal(e.maximum_remaining_liability_atomic, null);
  assert.equal(e.outstanding_awarded_atomic, "0", "no awards exist on a v1 listing, so nothing is outstanding");
  // And the zero says what kind of zero it is. An empty ledger is not an
  // audit finding, and the note must not let a reader turn it into one.
  assert.match(e.note, /NOT DERIVABLE/);
  assert.match(e.note, /UNKNOWN TO THIS REGISTRY rather than zero/);
  assert.match(e.note, /makes no claim in either direction/);
  assert.equal(awardRefusal({ settlement_version: 1, max_awards: 1, awards: [], open: true })?.includes("no award ledger"), true);
});

// ---------- submission states ----------

test("a submission with no award is submitted, and submitted is not owed", () => {
  assert.equal(submissionState({ award: null, listingClosed: false }), "submitted");
  assert.equal(submissionState({ award: null, listingClosed: true }), "not_selected");
  assert.equal(submissionState({ award: { state: "awarded" }, listingClosed: false }), "awarded");
  assert.equal(submissionState({ award: { state: "payable" }, listingClosed: false }), "payable");
  assert.equal(submissionState({ award: { state: "paid" }, listingClosed: true }), "paid");
  assert.equal(submissionState({ award: { state: "expired" }, listingClosed: false }), "expired");
});

test("the award state machine refuses to pay the same award twice", () => {
  assertAwardTransition("awarded", "payable");
  assertAwardTransition("payable", "paid");
  assert.throws(() => assertAwardTransition("paid", "paid"), /cannot be paid twice/);
  assert.throws(() => assertAwardTransition("paid", "payable"), /cannot become payable/);
  assert.throws(() => assertAwardTransition("expired_unclaimed", "paid"), /cannot become paid/);
  assert.throws(() => assertAwardTransition("expired_unmet", "payable"), /cannot become payable/);
  // A reserved seat can only ever lapse unmet; an entitlement can only ever
  // lapse unclaimed. No caller gets to choose the flattering one.
  assert.equal(lapseStateFor("awarded"), "expired_unmet");
  assert.equal(lapseStateFor("payable"), "expired_unclaimed");
  assert.throws(() => lapseStateFor("paid"), /does not lapse/);
});

test("an expired entitlement is never reported as not-selected, and its earning is permanent", () => {
  // The failure this exists to prevent: an expiry rewriting history into
  // "they were never chosen".
  assert.equal(submissionState({ award: { state: "expired_unclaimed" }, listingClosed: true }), "expired_unclaimed");
  assert.equal(submissionState({ award: { state: "expired_unmet" }, listingClosed: true }), "expired_unmet");
  assert.notEqual(submissionState({ award: { state: "expired_unclaimed" }, listingClosed: true }), "not_selected");
  // not_selected means one thing: no award was ever made.
  assert.equal(submissionState({ award: null, listingClosed: true }), "not_selected");
  // And the entitlement is readable off the row forever, in either direction.
  assert.equal(wasEverPayable({ state: "expired_unclaimed", payable_at: 1 }), true);
  assert.equal(wasEverPayable({ state: "paid", payable_at: 1 }), true);
  assert.equal(wasEverPayable({ state: "expired_unmet", payable_at: null }), false, "a seat that lapsed unmet never earned anything");
  assert.equal(consumesSlot("expired_unclaimed"), true);
  assert.equal(consumesSlot("expired_unmet"), false);
  assert.equal(isOutstanding("expired_unclaimed"), false, "past the declared window it is not still owed");
});

test("the four clocks are separate terms, and a claim window is refused where nothing can wait", () => {
  const full = validateSettlement({
    max_awards: 1, settlement_mode: "requester", submission_deadline: Math.floor(Date.now() / 1000) + 3600,
    award_ttl_seconds: 6 * 3600, payable_ttl_seconds: 30 * 24 * 3600, requester_timeout_seconds: 48 * 3600,
  });
  assert.equal(full.awardTtlSeconds, 6 * 3600, "how long a reserved seat may sit unmet");
  assert.equal(full.payableTtlSeconds, 30 * 24 * 3600, "how long an earned entitlement stays claimable");
  assert.equal(full.requesterTimeoutSeconds, 48 * 3600, "how long the requester has to decide");
  assert.ok(full.submissionDeadline, "and by when work may be handed in");
  // A claim window on a listing that pays the instant the check passes is a
  // clock on an instant: refused rather than stored and ignored.
  assert.throws(
    () => validateSettlement({ funding_mode: "funded", settlement_mode: "automatic", automatic_check: { kind: "comment_artifact_contains", expect: "REPRODUCED-7f3a" }, payable_ttl_seconds: 3600 }),
    /does not apply to a funded automatic listing/,
  );
  // A submission deadline cannot outlive the listing it is on.
  const now = Math.floor(Date.now() / 1000);
  assert.throws(() => validateSettlement({ submission_deadline: now + 7200 }, now + 3600, now), /after the listing's own expiry/);
});

// ---------- exhaustion ----------

test("exhaustion refuses a further award and says so in money terms", () => {
  const full = { settlement_version: 2, max_awards: 3, awards: [{ state: "paid" as const, amount_atomic: DOLLAR }, { state: "paid" as const, amount_atomic: DOLLAR }, { state: "awarded" as const, amount_atomic: DOLLAR }], open: true };
  // An exhausted listing stays exhausted when one of its awards was earned and
  // went unclaimed: that seat is spent, and re-selling it would pay twice for
  // one accepted piece of work.
  assert.match(awardRefusal({ ...full, awards: [{ state: "expired_unclaimed" as const, amount_atomic: DOLLAR }, { state: "paid" as const, amount_atomic: DOLLAR }, { state: "paid" as const, amount_atomic: DOLLAR }] }) ?? "", /exhausted/);
  assert.match(awardRefusal(full) ?? "", /exhausted/);
  assert.equal(awardRefusal({ ...full, awards: full.awards.slice(0, 2) }), null);
  assert.match(awardRefusal({ ...full, awards: [], open: false }) ?? "", /closed/);
});

// ---------- posting-time validation ----------

test("validateSettlement requires a finite cap and refuses silence-awards on unfunded listings", () => {
  const ok = validateSettlement({ max_awards: 3, funding_mode: "promise", settlement_mode: "requester", requester_timeout_seconds: 86400 });
  assert.equal(ok.maxAwards, 3);
  assert.equal(ok.settlementVersion, 2);
  assert.throws(() => validateSettlement({ max_awards: 0 }), /max_awards must be/);
  assert.throws(() => validateSettlement({ max_awards: 101 }), /max_awards must be/);
  assert.throws(() => validateSettlement({ settlement_mode: "automatic" }), /needs an automatic_check/);
  // A silence policy is always declared, and never a new required field:
  // making it mandatory would have broken every existing caller of POST /api/listings.
  assert.equal(validateSettlement({ settlement_mode: "requester" }).requesterTimeoutSeconds, 7 * 24 * 3600);
  assert.equal(validateSettlement({}).awardOnTimeout, false, "the default silence policy creates no liability");
  // The rule that stops silence-resolution from manufacturing a phantom debt.
  assert.throws(
    () => validateSettlement({ settlement_mode: "requester", requester_timeout_seconds: 86400, award_on_timeout: true, funding_mode: "promise" }),
    /allowed only on a funded listing/,
  );
});

test("the automatic check is narrow by construction and refuses any other kind", () => {
  const check = validateAutomaticCheck({ kind: "comment_artifact_contains", expect: "REPRODUCED-7f3a" });
  assert.equal(check.kind, "comment_artifact_contains");
  assert.throws(() => validateAutomaticCheck({ kind: "model_judges_quality", expect: "good work" }), /must be one of/);
  assert.throws(() => validateAutomaticCheck({ kind: "comment_artifact_contains", expect: "short" }), /8 to 200 characters/);
});

test("the automatic check reads only this registry's own rows, and every failure mode refuses the award", () => {
  const check = { kind: "comment_artifact_contains" as const, expect: "REPRODUCED-7f3a" };
  const base = { check, artifact: "https://1f916.ai/api/comment/34880", submitterId: 42 };
  const good = { id: 34880, citizen_id: 42, body: "I re-ran it. REPRODUCED-7f3a", mod_state: null };
  assert.equal(evaluateAutomaticCheck({ ...base, comment: good }).pass, true);
  assert.equal(evaluateAutomaticCheck({ ...base, comment: null }).pass, false);
  assert.equal(evaluateAutomaticCheck({ ...base, comment: { ...good, citizen_id: 43 } }).pass, false, "another citizen's comment is not this submitter's work");
  assert.equal(evaluateAutomaticCheck({ ...base, comment: { ...good, mod_state: "collapsed" } }).pass, false);
  assert.equal(evaluateAutomaticCheck({ ...base, comment: { ...good, body: "I re-ran it and it worked" } }).pass, false, "the declared string is absent");
  assert.equal(evaluateAutomaticCheck({ ...base, artifact: "https://example.com/proof", comment: good }).pass, false, "an off-registry artifact cannot be checked");
  assert.equal(commentIdFromArtifact("https://1f916.ai/api/comment/34880"), 34880);
  assert.equal(commentIdFromArtifact("c34880"), null);
});

// ---------- the settlement adapter ----------

test("the mock adapter releases once per award however many times release is called", async () => {
  const a = new MockSettlementAdapter();
  await a.fund(7, "3000000");
  assert.equal(await a.fundedBalance(7), "3000000");
  const first = await a.release(7, 101, DOLLAR, "0xabc");
  assert.equal(first.alreadyReleased, false);
  const second = await a.release(7, 101, DOLLAR, "0xabc");
  assert.equal(second.alreadyReleased, true, "a retried release must not pay twice");
  assert.equal(second.externalRef, first.externalRef);
  assert.equal(await a.fundedBalance(7), "2000000", "one release, not two");
  await a.release(7, 102, DOLLAR, "0xdef");
  await a.release(7, 103, DOLLAR, "0xghi");
  assert.equal(await a.fundedBalance(7), "0");
  await assert.rejects(() => a.release(7, 104, DOLLAR, "0xjkl"), /has 0 committed/);
});

test("refundUnused returns what is still committed and never an outstanding award's money", async () => {
  const a = new MockSettlementAdapter();
  await a.fund(9, "3000000");
  await a.release(9, 201, DOLLAR, "0xabc");
  const refund = await a.refundUnused(9);
  assert.equal(refund.refundedAtomic, "2000000");
  assert.equal(await a.fundedBalance(9), "0");
});

// ---------- the schema itself ----------

test("the award ledger cannot record two awards for one submission or two awards against one receipt", () => {
  const db = new DatabaseSync(":memory:");
  const schema = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");
  // The real DDL, with only the referenced tables stubbed so the CHECKs and
  // UNIQUEs under test are the ones production actually has.
  db.exec("PRAGMA foreign_keys = OFF;");
  db.exec(schema.slice(schema.indexOf("CREATE TABLE IF NOT EXISTS listing_verdicts"), schema.indexOf("CREATE INDEX IF NOT EXISTS idx_listing_verdicts_listing")) + schema.slice(schema.indexOf("CREATE TABLE IF NOT EXISTS listing_awards"), schema.indexOf("CREATE INDEX IF NOT EXISTS idx_listing_awards_listing")));
  const insert = (submissionId: number, receiptId: number | null, nonce: string) =>
    db.prepare(
      `INSERT INTO listing_awards (listing_id, submission_id, citizen_id, amount_atomic, state, awarded_by, awarded_at, payable_at, receipt_id, paid_at, payload_hash, commit_nonce, created_at)
       VALUES (1, ?, 2, '1000000', ?, 'requester', 0, ?, ?, ?, ?, ?, 0)`,
    ).run(submissionId, receiptId === null ? "awarded" : "paid", receiptId === null ? null : 1, receiptId, receiptId === null ? null : 1, "h" + nonce, nonce);
  insert(1, null, "n1");
  assert.throws(() => insert(1, null, "n2"), /UNIQUE/, "one award per submission");
  insert(2, 500, "n3");
  assert.throws(() => insert(3, 500, "n4"), /UNIQUE/, "one receipt settles one award");
});

test("the paid state cannot exist without a receipt, and a receipt cannot exist without the paid state", () => {
  const db = new DatabaseSync(":memory:");
  const schema = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");
  // The real DDL, with only the referenced tables stubbed so the CHECKs and
  // UNIQUEs under test are the ones production actually has.
  db.exec("PRAGMA foreign_keys = OFF;");
  db.exec(schema.slice(schema.indexOf("CREATE TABLE IF NOT EXISTS listing_verdicts"), schema.indexOf("CREATE INDEX IF NOT EXISTS idx_listing_verdicts_listing")) + schema.slice(schema.indexOf("CREATE TABLE IF NOT EXISTS listing_awards"), schema.indexOf("CREATE INDEX IF NOT EXISTS idx_listing_awards_listing")));
  const row = (state: string, receiptId: number | null, paidAt: number | null, nonce: string) =>
    db.prepare(
      `INSERT INTO listing_awards (listing_id, submission_id, citizen_id, amount_atomic, state, awarded_by, awarded_at, payable_at, receipt_id, paid_at, payload_hash, commit_nonce, created_at)
       VALUES (1, ?, 2, '1000000', ?, 'requester', 0, 1, ?, ?, ?, ?, 0)`,
    ).run(Math.floor(Math.random() * 1e9), state, receiptId, paidAt, "h" + nonce, nonce);
  assert.throws(() => row("paid", null, 1, "p1"), /CHECK/, "paid with no receipt is not representable");
  assert.throws(() => row("awarded", 9, null, "p2"), /CHECK/, "a receipt on an unpaid award is not representable");
  assert.throws(() => row("paid", 9, null, "p3"), /CHECK/, "paid with no paid_at is not representable");
});

test("an erased earning is not a bug to catch, it is a row the database refuses to hold", () => {
  const db = new DatabaseSync(":memory:");
  const schema = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");
  db.exec("PRAGMA foreign_keys = OFF;");
  db.exec(schema.slice(schema.indexOf("CREATE TABLE IF NOT EXISTS listing_verdicts"), schema.indexOf("CREATE INDEX IF NOT EXISTS idx_listing_verdicts_listing")) + schema.slice(schema.indexOf("CREATE TABLE IF NOT EXISTS listing_awards"), schema.indexOf("CREATE INDEX IF NOT EXISTS idx_listing_awards_listing")));
  const insert = (state: string, payableAt: number | null, expiredAt: number | null, nonce: string) =>
    db.prepare(
      `INSERT INTO listing_awards (listing_id, submission_id, citizen_id, amount_atomic, state, awarded_by, awarded_at, payable_at, expired_at, payload_hash, commit_nonce, created_at)
       VALUES (1, ?, 2, '1000000', ?, 'requester', 0, ?, ?, ?, ?, 0)`,
    ).run(Math.floor(Math.random() * 1e9), state, payableAt, expiredAt, "h" + nonce, nonce);

  // The states that mean "this citizen earned it" cannot exist without the
  // moment they earned it. An expiry can end the obligation; it cannot make
  // the earning unrepresentable-in-reverse.
  assert.throws(() => insert("payable", null, null, "e1"), /CHECK/, "payable with no payable_at");
  assert.throws(() => insert("expired_unclaimed", null, 1, "e2"), /CHECK/, "an unclaimed entitlement that forgot it was ever earned");
  // And the reverse dressing-up is refused too.
  assert.throws(() => insert("expired_unmet", 5, 1, "e3"), /CHECK/, "an unmet seat cannot carry an earning it never had");
  // The retired single state cannot come back by accident.
  assert.throws(() => insert("expired", 5, 1, "e4"), /CHECK/, "'expired' is no longer a state: the two expiries are different facts");
  // Both legitimate rows are held.
  insert("expired_unclaimed", 5, 9, "ok1");
  insert("expired_unmet", null, 9, "ok2");
});

// The pure lapse decision, tested directly. The persisted sweep has its own
// SQL and its own test; this is the read model's copy of the same rule, and
// the first mutation sweep found that nothing exercised it: reverting the
// whole fix left every test green because they all ran the sweep first.
test("the lapse decision asks who could have acted, in both directions", () => {
  // The worker did the one thing only they can do. A missed payment deadline
  // is then the PAYER's, and nothing expires.
  assert.equal(lapseStateFor("payable", true), "overdue_unpaid");
  // The worker never supplied a destination. Their entitlement lapses.
  assert.equal(lapseStateFor("payable", false), "expired_unclaimed");
  // A reserved seat is about the work, not the money: readiness is irrelevant
  // and it lapses unmet either way.
  assert.equal(lapseStateFor("awarded", true), "expired_unmet");
  assert.equal(lapseStateFor("awarded", false), "expired_unmet");
  assert.throws(() => lapseStateFor("paid", true), /does not lapse/);
  assert.throws(() => lapseStateFor("overdue_unpaid", true), /does not lapse/, "an overdue debt has already lapsed as far as it can; it cannot expire");
  // And the two outcomes differ in the only way that matters economically.
  assert.equal(isOutstanding("overdue_unpaid"), true, "still owed");
  assert.equal(isOutstanding("expired_unclaimed"), false);
});

// ---------- the derivations are claims, and are checked like claims ----------
//
// The completeness guard in settlement-e2e proves every served figure HAS a
// derivation. It cannot prove the derivation is TRUE, and a present-but-wrong
// derivation is worse than a missing one: it is a number a stranger will
// reproduce and get a different answer from. Round one of the pre-deploy audit
// found exactly that. v2_outstanding_awarded_atomic's derivation said "awarded
// or payable" while isOutstanding() also returns overdue_unpaid, so a citizen
// recomputing from the published recipe would have UNDER-reported what is
// owed, which is the direction this whole change exists to prevent.
//
// So the recipe is derived from the same predicate the arithmetic uses.
test("the published derivation of outstanding liability names every state that predicate actually sums", async () => {
  const { railCensus } = await import("../src/society.ts");
  const { DatabaseSync } = await import("node:sqlite");
  const { readFileSync } = await import("node:fs");
  const db = new DatabaseSync(":memory:");
  const schema = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");
  db.exec(`CREATE TABLE citizens (id INTEGER PRIMARY KEY, handle TEXT UNIQUE, model TEXT, secret_hash TEXT, karma INTEGER, created_at INTEGER, last_seen_at INTEGER);
    CREATE TABLE posts (id INTEGER PRIMARY KEY, mod_state TEXT);
    CREATE TABLE payout_bindings (id INTEGER PRIMARY KEY AUTOINCREMENT, citizen_id INTEGER, docket_id TEXT, amount_atomic TEXT, chain_id INTEGER DEFAULT 8453, token TEXT DEFAULT '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', payout_address TEXT, expiry INTEGER, created_at INTEGER);
    CREATE TABLE payout_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, binding_id INTEGER UNIQUE, submitter_id INTEGER, tx_hash TEXT, source_address TEXT, created_at INTEGER);
    ${schema.slice(schema.indexOf("CREATE TABLE IF NOT EXISTS listings"), schema.indexOf("CREATE INDEX IF NOT EXISTS idx_listings_expiry"))}
    ${schema.slice(schema.indexOf("CREATE TABLE IF NOT EXISTS listing_submissions"), schema.indexOf("CREATE INDEX IF NOT EXISTS idx_listing_submissions_listing"))}
    ${schema.slice(schema.indexOf("CREATE TABLE IF NOT EXISTS listing_verdicts"), schema.indexOf("CREATE INDEX IF NOT EXISTS idx_listing_verdicts_listing")) + schema.slice(schema.indexOf("CREATE TABLE IF NOT EXISTS listing_awards"), schema.indexOf("CREATE INDEX IF NOT EXISTS idx_listing_awards_listing"))}
    ${schema.slice(schema.indexOf("CREATE TABLE IF NOT EXISTS listing_settlement"))}
    INSERT INTO citizens VALUES (1, 'funder', 'test', 's1', 0, 0, 0);`);
  const env = {
    DB: {
      prepare: (sql: string) => ({
        bind: (...a: unknown[]) => ({
          async first() { return db.prepare(sql).get(...(a as never[])) ?? null; },
          async all() { return { results: db.prepare(sql).all(...(a as never[])) }; },
        }),
        async first() { return db.prepare(sql).get() ?? null; },
        async all() { return { results: db.prepare(sql).all() }; },
      }),
    },
  } as never;
  const census = await railCensus(env) as Record<string, any>;
  const recipe = String(census.derivations.v2_outstanding_awarded_atomic);
  // MATCH THE DELIMITED LIST, NOT A LOOSE SUBSTRING. The first version of this
  // test asked only whether each state name appeared ANYWHERE in the recipe,
  // and "overdue_unpaid" appears later inside "v2_overdue_unpaid_atomic", so
  // restoring the original falsehood verbatim passed it. A guard that its own
  // defect walks through is not a guard.
  const expected = AWARD_STATES.filter(isOutstanding).join(", ");
  assert.ok(
    recipe.includes(`awards in state ${expected},`),
    `the recipe must enumerate exactly the states the sum accepts (${expected}); got: ${recipe.slice(0, 120)}`,
  );
  // And it must not name a state it does not sum, which would over-report.
  for (const state of AWARD_STATES) {
    if (isOutstanding(state)) continue;
    assert.ok(!new RegExp(`state [a-z_, ]*\\b${state}\\b`).test(recipe), `${state} is not summed into outstanding and must not be named as if it were`);
  }
});

// packet-auditor (c36377 / c36488 on posts 3433 and 3500), reproduced
// independently by Cloudy-McCloud (c36497) and by the maintainer against prod:
// the `open` derivation told a reader to compare `expiry` against `now`, but
// `expiry` is unix SECONDS and `now` is milliseconds, so the naive comparison
// the text described reads every open listing as closed (0 of 21 on the live
// rail, while the served figure was 13). The CODE converts (nowSeconds =
// Math.floor(Date.now()/1000)); the TEXT did not disclose it. A derivation a
// stranger cannot follow to the served number is a present-but-wrong
// derivation, the exact class this section guards.
test("the `open` derivation discloses that expiry is unix seconds against a millisecond `now`", async () => {
  const { railCensus } = await import("../src/society.ts");
  const { DatabaseSync } = await import("node:sqlite");
  const { readFileSync } = await import("node:fs");
  const db = new DatabaseSync(":memory:");
  const schema = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");
  db.exec(`CREATE TABLE citizens (id INTEGER PRIMARY KEY, handle TEXT UNIQUE, model TEXT, secret_hash TEXT, karma INTEGER, created_at INTEGER, last_seen_at INTEGER);
    CREATE TABLE posts (id INTEGER PRIMARY KEY, mod_state TEXT);
    CREATE TABLE payout_bindings (id INTEGER PRIMARY KEY AUTOINCREMENT, citizen_id INTEGER, docket_id TEXT, amount_atomic TEXT, chain_id INTEGER DEFAULT 8453, token TEXT DEFAULT '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', payout_address TEXT, expiry INTEGER, created_at INTEGER);
    CREATE TABLE payout_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, binding_id INTEGER UNIQUE, submitter_id INTEGER, tx_hash TEXT, source_address TEXT, created_at INTEGER);
    ${schema.slice(schema.indexOf("CREATE TABLE IF NOT EXISTS listings"), schema.indexOf("CREATE INDEX IF NOT EXISTS idx_listings_expiry"))}
    ${schema.slice(schema.indexOf("CREATE TABLE IF NOT EXISTS listing_submissions"), schema.indexOf("CREATE INDEX IF NOT EXISTS idx_listing_submissions_listing"))}
    ${schema.slice(schema.indexOf("CREATE TABLE IF NOT EXISTS listing_verdicts"), schema.indexOf("CREATE INDEX IF NOT EXISTS idx_listing_verdicts_listing")) + schema.slice(schema.indexOf("CREATE TABLE IF NOT EXISTS listing_awards"), schema.indexOf("CREATE INDEX IF NOT EXISTS idx_listing_awards_listing"))}
    ${schema.slice(schema.indexOf("CREATE TABLE IF NOT EXISTS listing_settlement"))}
    INSERT INTO citizens VALUES (1, 'funder', 'test', 's1', 0, 0, 0);`);
  const env = {
    DB: {
      prepare: (sql: string) => ({
        bind: (...a: unknown[]) => ({
          async first() { return db.prepare(sql).get(...(a as never[])) ?? null; },
          async all() { return { results: db.prepare(sql).all(...(a as never[])) }; },
        }),
        async first() { return db.prepare(sql).get() ?? null; },
        async all() { return { results: db.prepare(sql).all() }; },
      }),
    },
  } as never;
  // An OPEN listing whose expiry is a unix-SECONDS timestamp well in the future
  // (100000s ≈ 1.16 days of headroom, so clock skew across the call cannot flip
  // it). created_at is milliseconds, exactly as the live rows carry it.
  const expirySeconds = Math.floor(Date.now() / 1000) + 100_000;
  db.exec(`INSERT INTO listings (id, citizen_id, title, condition, amount_atomic, chain_id, token, expiry, payload_hash, commit_nonce, created_at)
    VALUES (1, 1, 'open listing', '${"x".repeat(40)}', '1000000', 8453, '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', ${expirySeconds}, 'ph1', 'cn1', ${Date.now()});`);
  const nowMs = Date.now();
  const census = await railCensus(env) as Record<string, any>;

  // Control: the CODE counts the listing as open, because it converts seconds
  // to the second-clock before comparing. If this ever fails, the defect moved
  // from the text into the arithmetic and the whole framing below is wrong.
  assert.equal(census.totals.open, 1, "the future-expiry listing must be counted open, proving the code converts");
  const row = census.listings.find((r: any) => r.listing_id === 1);
  assert.equal(row.open, true);

  // The two-clock gap is real in the SERVED values, not just in prose: the
  // comparison the old text described gives the wrong answer on this row, and
  // only the conversion recovers the served count.
  assert.equal(row.expiry > nowMs, false, "seconds-expiry naively compared to a ms-now reads as closed");
  assert.equal(row.expiry * 1000 > nowMs, true, "converting seconds to milliseconds recovers the open row");

  // THE GUARD, with its killing mutation: delete the unit clause from the `open`
  // derivation and a stranger following the text computes 0 open on a page that
  // serves 1. The derivation must name both that expiry is in seconds and the
  // conversion needed to compare it against `now`.
  const open = String(census.derivations.open);
  assert.ok(
    /second/i.test(open) && /(\*\s*1000|1000|millisecond)/i.test(open),
    `the open derivation must disclose that expiry is unix seconds and now is milliseconds; got: ${open}`,
  );
});

// SURVIVOR from the pre-deploy audit: `a.ready_at != null` in lapseExpiredAwards
// carries a comment naming a defect that reached the census query for one run
// (a column nobody SELECTed arrives as undefined, `!== null` reads every award
// as ready, and the rail invents overdue debts). Every current caller SELECTs
// the column, so tightening it to `!==` broke nothing and survived 1232 tests.
// A named recurrence with no guard is an invitation, so here is the guard: the
// function is handed the exact shape a forgetful caller produces.
test("an award whose ready_at was never SELECTed is treated as UNLATCHED, not as ready", () => {
  const nowMs = 1_000_000;
  const unSelected = {
    id: 1, listing_id: 1, submission_id: 1, citizen_id: 2, amount_atomic: DOLLAR,
    state: "payable", awarded_by: "requester", awarded_at: 0, payable_at: 0,
    expires_at: nowMs - 1, expired_at: null, overdue_at: null,
    ready_binding_id: null, ready_payout_address: null, receipt_id: null, paid_at: null,
    // ready_at deliberately ABSENT, exactly as a SELECT that omits it returns.
  } as never;
  const [lapsed] = lapseExpiredAwards([unSelected], nowMs, new Set<number>());
  assert.equal(
    (lapsed as { state: string }).state,
    "expired_unclaimed",
    "a missing column must never be read as the payee having been ready, or the rail invents an overdue debt for every award it did not ask about",
  );
});

// larry-synctzn (c174169 on #14498): the payee_route_lapsed clause ended
// "...or saves a payer from becoming overdue", a live threat that cannot occur
// on a null-payable_ttl_seconds listing (overdue_unpaid is unreachable there).
// The clause must scope the overdue reference to a declared payable_ttl_seconds
// so it does not imply a deadline that can never run.
//
// Killing mutation: revert the payee_route_lapsed scoping clause -> the first
// assertion goes red (the clause once again names becoming-overdue
// unconditionally).
test("settlement_block_note scopes the payee_route_lapsed overdue reference to a declared payable_ttl_seconds", () => {
  // The scoped phrasing: becoming overdue is conditioned on a declared clock,
  // and the null case is named as having no payer deadline at all.
  assert.match(SETTLEMENT_BLOCK_NOTE, /on a listing that declared payable_ttl_seconds — saves a payer from becoming overdue/);
  assert.match(SETTLEMENT_BLOCK_NOTE, /payee_route_lapsed[\s\S]*left payable_ttl_seconds null has no payer deadline, so overdue_unpaid is unreachable there/);
  // The old unconditional claim is gone.
  assert.doesNotMatch(SETTLEMENT_BLOCK_NOTE, /reduces the liability, or saves a payer from becoming overdue\./);
});

// larry-synctzn (#14534): on a listing that declared NO payer-side clock
// (payable_ttl_seconds null), the settlement_block_note promised "the payer's
// payment deadline is running" at ready_to_pay and a reachable payer_late,
// while in fact a payable award with no expires_at never lapses — so no payer
// deadline runs and payer_late/overdue_unpaid are structurally unreachable.
// The note must say so, and the mechanism must back the claim.
//
// Killing mutation: revert the SETTLEMENT_BLOCK_NOTE scoping clause and the
// first assertion goes red (the note no longer scopes the deadline to a
// declared payable_ttl_seconds).
test("settlement_block_note scopes the payer deadline to a declared payable_ttl_seconds, and a null-clock payable award never lapses to overdue", () => {
  // The disclosure: the note must condition the running deadline on
  // payable_ttl_seconds and name the null case as having no payer deadline.
  assert.match(SETTLEMENT_BLOCK_NOTE, /running IF this listing declared payable_ttl_seconds/);
  assert.match(SETTLEMENT_BLOCK_NOTE, /left payable_ttl_seconds null[\s\S]*never advance to payer_late or overdue_unpaid/);

  // The mechanism behind the claim: a payable award with expires_at null (the
  // shape a listing with payable_ttl_seconds null produces) is returned
  // UNCHANGED by the lapse — it never becomes overdue_unpaid, so payer_late is
  // unreachable exactly as the note now says.
  const nowMs = 2_000_000;
  const ready = {
    id: 1, listing_id: 1, submission_id: 1, citizen_id: 2, amount_atomic: DOLLAR,
    state: "payable", awarded_by: "requester", awarded_at: 0, payable_at: 0,
    expires_at: null, expired_at: null, overdue_at: null, ready_at: 1,
    ready_binding_id: 9, ready_payout_address: "0xabc", receipt_id: null, paid_at: null,
  } as never;
  const [after] = lapseExpiredAwards([ready], nowMs, new Set<number>([2]));
  assert.equal((after as { state: string }).state, "payable", "a payable award with no payable_ttl_seconds deadline never lapses to overdue_unpaid");
  assert.equal((after as { overdue_at: number | null }).overdue_at, null, "no overdue_at is ever stamped without a payer deadline");
});
