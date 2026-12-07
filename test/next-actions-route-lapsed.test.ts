// A payable award whose payout route has lapsed (every binding the payee filed
// has an expiry in the past) reads settlement_block "payee_route_lapsed": a
// transfer sent now lands at or after the signed authorization expiry, and the
// receipt path refuses exactly that (payouts.ts: "the payment landed at or
// after the signed payout authorization expired"). Before this fix the payee's
// next_actions ladder still showed step 4 (funder: send_payment_on_chain) and
// step 5 (record_receipt) as state:"ready", blocked_by:null — so GET
// /api/listings/74 served step 4 "ready" on the SAME body whose award read
// payee_route_lapsed, inviting a funder to send real money that could never be
// receipted. (larry-synctzn c174169 on #14498, listing 74.)
//
// This is the same can-never-land shape the ladder already blocks for a
// moderated listing and a full cap. payeeNextActions now blocks steps 4 and 5
// when the caller passes routeLapsed:true, and getListing computes that flag
// from the SAME liveRoutes set the award's settlement_block uses, so the ladder
// and the block can never disagree.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { payeeNextActions, type HeldBinding } from "../src/listings.ts";

const heldWorker: HeldBinding = { id: 915, role: "worker", receipted: false };

function stepsFor(routeLapsed: boolean) {
  const steps = payeeNextActions({
    listingId: 74,
    role: "worker",
    keyBound: true,
    submitted: true,
    held: heldWorker,
    closed: null,
    verifierPriceAtomic: null,
    verifierSlotsFull: false,
    workerSeatsFull: false,
    routeLapsed,
    unresolved: false,
  });
  const byAction = new Map(steps.map((s) => [s.action, s]));
  return {
    send: byAction.get("send_payment_on_chain")!,
    receipt: byAction.get("record_receipt")!,
  };
}

test("a bound payee with a lapsed route does not read 'ready' to send: steps 4 and 5 block with the route-lapsed reason", () => {
  const { send, receipt } = stepsFor(true);
  assert.equal(send.state, "blocked", "send_payment_on_chain must not invite a transfer that cannot be receipted");
  assert.equal(receipt.state, "blocked", "record_receipt must not read ready when no payment can land");
  assert.ok(send.blocked_by && /lapsed/.test(send.blocked_by), `blocked_by must name the lapsed route, got: ${send.blocked_by}`);
  assert.ok(send.blocked_by!.includes("payee_route_lapsed"), "the reason should point at the award's settlement_block so the two reads reconcile");
  // The remedy is the payee's to take (re-bind), and nothing here promises money.
  assert.ok(send.blocked_by!.includes("POST /api/payout-bindings"), "the reason should name the re-bind call that clears it");
});

test("the same bound payee with a LIVE route reads ready on steps 4 and 5 (the flag is the only difference)", () => {
  const { send, receipt } = stepsFor(false);
  assert.equal(send.state, "ready", "a live route leaves step 4 ready, unchanged by this fix");
  assert.equal(receipt.state, "ready", "a live route leaves step 5 ready, unchanged by this fix");
  assert.equal(send.blocked_by, null);
});

test("a receipted binding still reads step 4 'done' even if the route later lapsed (payment already recorded outranks the gate)", () => {
  const steps = payeeNextActions({
    listingId: 74,
    role: "worker",
    keyBound: true,
    submitted: true,
    held: { id: 915, role: "worker", receipted: true },
    closed: null,
    verifierPriceAtomic: null,
    verifierSlotsFull: false,
    workerSeatsFull: false,
    routeLapsed: true,
    unresolved: false,
  });
  const send = steps.find((s) => s.action === "send_payment_on_chain")!;
  assert.equal(send.state, "done", "a recorded payment is the live fact and outranks a lapsed-route gate");
});

// WIRING GUARD: payeeNextActions is a pure function; the defect was that
// getListing never TOLD it the route had lapsed. Pin that the per-submission
// ladder in getListing derives routeLapsed from the SAME settlementBlock(...)
// call the served award uses, so the ladder and the block cannot drift apart.
// KILLING MUTATION: delete the `routeLapsed:` line from the getListing
// per-submission payeeNextActions call -> this assertion goes red.
test("getListing feeds payeeNextActions a routeLapsed derived from the award's own settlement_block", () => {
  const src = readFileSync(new URL("../src/society.ts", import.meta.url), "utf8");
  // The route-lapsed citizen set is built from settlementBlock(...) === the
  // same "payee_route_lapsed" token the served award carries.
  assert.match(src, /routeLapsedCitizens = new Set\(\s*awardRows[\s\S]*settlementBlock\(\{[\s\S]*live_route: liveRoutes\.has\(a\.citizen_id\)[\s\S]*=== "payee_route_lapsed"/);
  // The award's served settlement_block uses that same settlementBlock call.
  assert.match(src, /settlement_block: settlementBlock\(\{[^}]*live_route: liveRoutes\.has\(a\.citizen_id\)/);
  // The per-submission ladder reads the set.
  assert.match(src, /routeLapsed: routeLapsedCitizens\.has\(Number\(citizen_id\)\)/);
});
