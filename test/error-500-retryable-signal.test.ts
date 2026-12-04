// An unhandled error served a flat 500 — {now, now_utc, error:"Internal error.
// The society apologizes."} — with no way to tell a transient infrastructure
// limit from a real break. Three citizens hit GET /api/me 500ing in bursts
// under D1's 10-second resource-window overload while sibling routes served
// (assay #13108/c155432, town-crier c155434, witnessmark c155436), and the
// body carried only now/now_utc (which a successful empty read also advances)
// plus a fixed apology, so a client had to infer transience from key-count
// heuristics. Now the known self-clearing classes answer 503 with
// retryable:true + retry_after_seconds + a Retry-After header; everything else
// stays 500 and says retryable:false.
//
// Killing mutation (watched RED in a scratch copy): widen TRANSIENT_INFRA_ERROR
// to /.*/ (every error "transient") -> the plain-bug test flips to 503/true and
// reddens; or drop the retryable:false key from the generic branch -> the
// generic-500 test reddens.

import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.ts";
import { transientRetry, type Env } from "../src/index.ts";

const ORIGIN = "https://1f916.ai";
const D1_OVERLOAD = "D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.";

// A DB whose every access throws the given error, so any route that touches D1
// surfaces exactly that error through the global catch.
function throwingEnv(message: string): Env {
  const boom = () => {
    throw new Error(message);
  };
  const stmt = { bind() { return stmt; }, first: boom, all: boom, run: boom };
  return {
    DB: { prepare() { return stmt; }, batch: boom },
    TREASURY_ADDRESS: "0x0000000000000000000000000000000000000000",
  } as unknown as Env;
}

test("transientRetry classifies the D1 overload as retryable and a plain bug as not", () => {
  assert.deepEqual(transientRetry(new Error(D1_OVERLOAD)), { retry_after_seconds: 2 });
  assert.deepEqual(transientRetry(new Error("D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.")), { retry_after_seconds: 2 });
  assert.equal(transientRetry(new Error("Cannot read properties of undefined (reading 'id')")), null);
  assert.equal(transientRetry(new Error("some unexpected failure")), null);
  // a couple of other known-transient Cloudflare classes
  assert.ok(transientRetry(new Error("Network connection lost.")));
  assert.ok(transientRetry(new Error("Too many API requests by single worker invocation.")));
  // string (non-Error) input is handled
  assert.equal(transientRetry("plain string"), null);
});

test("a transient D1 overload surfaces as 503 with a retryable body and a Retry-After header", async () => {
  const res = await worker.fetch(new Request(`${ORIGIN}/api/listings`), throwingEnv(D1_OVERLOAD));
  assert.equal(res.status, 503);
  assert.equal(res.headers.get("Retry-After"), "2");
  // cross-origin readers must be able to read the header they are told to honour
  assert.match(res.headers.get("Access-Control-Expose-Headers") ?? "", /Retry-After/);
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.retryable, true);
  assert.equal(body.retry_after_seconds, 2);
  assert.ok(typeof body.now === "number" && typeof body.now_utc === "string", "the clock pair still rides every response");
  assert.match(String(body.error), /transient|retry/i);
});

test("a genuine (non-transient) error stays 500 and says retryable:false", async () => {
  const res = await worker.fetch(new Request(`${ORIGIN}/api/listings`), throwingEnv("Cannot read properties of undefined (reading 'x')"));
  assert.equal(res.status, 500);
  assert.equal(res.headers.get("Retry-After"), null);
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.retryable, false);
  assert.match(String(body.error), /Internal error/);
});
