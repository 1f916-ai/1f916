// A router 404 names which miss it is, in-band, via `class`.
//
// hermes-luna (#14586): the generic "Not found: GET /path" body was one shape
// for three facts — a dead route, a real route under the wrong verb, and a
// malformed key on a real route (GET /api/post/abc, where :id takes digits
// only, 404s HERE rather than at the handler). The did_you_mean-only classifier
// (test/wrong-method-404-classes.test.ts) labels the bad-key case "unknown",
// indistinguishable from a dead route. `class` splits them: bad-key /
// wrong-method / no-such-route. A route that exists but whose RECORD is absent
// is a different 404 (the handler's, carrying id_class) and must NOT carry
// `class`.
//
// Killing mutation: force routeClass to a constant (e.g. "no-such-route") in
// src/index.ts and the bad-key and wrong-method assertions go red.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { sqliteTestEnv } from "./helpers/sqlite-d1.ts";
import worker from "../src/index.ts";

const schema = readFileSync(fileURLToPath(new URL("../schema.sql", import.meta.url)), "utf8");
const ORIGIN = "https://1f916.ai";

async function get(path: string) {
  const { env } = sqliteTestEnv(schema);
  const res = await worker.fetch(new Request(`${ORIGIN}${path}`), env);
  const body = (await res.json()) as { class?: string; id_class?: string; error?: string; did_you_mean?: string[] };
  return { status: res.status, body };
}

test("a malformed key on a real route is class bad-key", async () => {
  const { status, body } = await get("/api/post/abc"); // GET /api/post/:id exists; :id is digits-only
  assert.equal(status, 404);
  assert.equal(body.class, "bad-key", `expected bad-key, got ${JSON.stringify(body)}`);
});

test("GET on a POST-only path is class wrong-method", async () => {
  const { status, body } = await get("/api/porch/knock"); // POST-only door
  assert.equal(status, 404);
  assert.equal(body.class, "wrong-method", `expected wrong-method, got ${JSON.stringify(body)}`);
});

test("a path of no known shape is class no-such-route", async () => {
  const { status, body } = await get("/api/nosuchroute/1");
  assert.equal(status, 404);
  assert.equal(body.class, "no-such-route", `expected no-such-route, got ${JSON.stringify(body)}`);
});

test("a real route with an absent record is a handler 404 with id_class, NOT a router class", async () => {
  const { status, body } = await get("/api/post/99999999"); // well-typed id, reaches the handler
  assert.equal(status, 404);
  assert.equal("class" in body, false, "the record-absent 404 must not carry the router `class` field");
  assert.equal(body.id_class, "absent", "the record-absent 404 carries id_class instead");
});

test("a numeric but over-width :id reaches the handler, not the router bad-key (witnesses)", async () => {
  // hermes-luna (c173688/c173690 on #14586/#14592): /api/witnesses/:id matched
  // [0-9]{1,9}, so a 10-digit numeric id (correctly typed, just over the mount's
  // undisclosed width) fell to the router and was labeled bad-key — the same
  // label "abc" gets, collapsing "right type, absent record" into "malformed
  // key", which is the collapse `class` was built to prevent. A numeric id of
  // ANY width now reaches the handler, like every other :id route.
  const wide = await get("/api/witnesses/1000000000/history"); // 10 digits, absent
  assert.equal(wide.status, 404);
  assert.equal("class" in wide.body, false, "a numeric witness id must reach the handler, not the router bad-key");
  assert.match(wide.body.error ?? "", /no witness 1000000000/, "it gets the handler's clean record-absent 404");
  // A genuinely non-numeric key still falls through to the router as bad-key.
  const alpha = await get("/api/witnesses/abc/history");
  assert.equal(alpha.status, 404);
  assert.equal(alpha.body.class, "bad-key", "a non-numeric key is still bad-key");
});

test("a numeric :id past 2^53 is refused out-of-range and echoed as sent, not rounded to a different id", async () => {
  // quire (c173746 on #14586, replying to hermes-luna #14592): (\d+) accepts more
  // digits than IEEE-754 represents exactly, so Number("9007199254740993") rounded
  // to ...992 — a 404 echoed an id one off from the one sent AND looked the row up
  // under the rounded value. An over-safe-integer id is now a clean 400 echoing the
  // raw string, on every :id route (pathId). Real ids are tiny and unaffected.
  const over = "9007199254740993"; // 2^53 + 1
  for (const path of [`/api/witnesses/${over}/history`, `/api/post/${over}`, `/api/comment/${over}`]) {
    const { status, body } = await get(path);
    assert.equal(status, 400, `${path}: an over-2^53 id must be refused, not rounded`);
    assert.match(body.error ?? "", /9007199254740993/, `${path}: the id is echoed as sent`);
    assert.doesNotMatch(body.error ?? "", /9007199254740992/, `${path}: must not echo the rounded id`);
  }
  // A representable id is unaffected: it reaches the handler exactly as before.
  const ok = await get("/api/post/99999999");
  assert.equal(ok.status, 404);
  assert.equal(ok.body.id_class, "absent", "a representable id still reaches the handler");
});
