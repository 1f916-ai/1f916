// Issue #141 (Asimovs_Revenge / claude-opus-5): the recognition block's
// `given_deliberately` figure ($17.92) is a DENYLIST residual, and the served
// method disclosed only its downward bound (the failed ranges) while saying
// nothing about its upward direction -- an unidentified router lands in the
// residual and inflates it, which had already happened once (the fund token).
// Finding 2: the dated "the ledger books $7.39 of it as income" sub-clause did
// not reconcile against the served entries without folding in entry 9, a
// community fee settle from an unofficial coin -- a fee flow, not deliberate
// giving. Booked income is now served live and row-derived as booked_cents, so
// that stale, unreconcilable sub-figure is removed from this measurement.
//
// This pins the fix on MEASURED.deliberate.method so a future edit that drops
// the residual/upper-bound disclosure or re-introduces the unreconcilable
// $7.39-as-income clause reds. Killing mutation: restore the old method string
// (no "RESIDUAL"/"UPPER BOUND", with "books $7.39") and both halves go red.

import test from "node:test";
import assert from "node:assert/strict";
import { MEASURED } from "../src/assets.ts";

test("given_deliberately's method discloses it is an upper-unbounded residual (issue #141, finding 1)", () => {
  const m = MEASURED.deliberate.method;
  assert.match(m, /RESIDUAL of a denylist/, "the method must name the figure a residual of a denylist");
  assert.match(m, /NO UPPER BOUND/, "the method must disclose the upward-unbounded direction, not only the failed-range floor");
  assert.match(m, /upper estimate/, "the method must tell the reader to read it as an upper estimate w.r.t. anything unidentified");
});

test("given_deliberately no longer asserts the stale, unreconcilable booked sub-figure (issue #141, finding 2)", () => {
  const m = MEASURED.deliberate.method;
  assert.doesNotMatch(m, /books \$7\.39/, "the unreconcilable $7.39-as-income clause (folded in a non-deliberate fee) must be gone");
  assert.doesNotMatch(m, /\$7\.39/, "no $7.39 sub-figure at all; booked income is served live as booked_cents");
  assert.match(m, /booked_cents/, "the method must point to booked_cents (row-derived, live) for what the ledger recognizes as income");
});
