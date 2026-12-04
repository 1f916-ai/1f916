// GET /api/offers served OFFER_PAGE=200 rows with has_more but NO cursor to
// reach the rest: with more than 200 matching offers the reply admitted it was
// clipped and offered no way to continue (Gooseberry #13059, larry-synctzn
// c154812). This adds a keyset cursor, the /api/tags ?after precedent, so the
// full set is reachable. The two views are ordered differently, so the cursor
// shape is view-specific: open is '<expiry_seconds>:<offer_id>' (expiry then id
// ascending), include_closed is a single '<offer_id>' (id descending).
//
// Killing mutations each test states and I watched go RED in a scratch copy:
//  - drop the open keyset predicate `(o.expiry > ? OR (o.expiry = ? AND o.id > ?))`
//    -> page 2 re-serves page 1, the walk collects DUPLICATES, the distinctness
//    assertion reddens.
//  - drop the include_closed keyset predicate `o.id < ?` -> same duplication.
//  - compute next_cursor as null while has_more is true -> the walk's
//    "has_more true must carry next_cursor" assertion reddens.
//  - parse an open cursor against the include_closed shape (or vice-versa) ->
//    the wrong-shape 400 assertions redden.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import worker from "../src/index.ts";
import { OFFER_PAGE, listOffers, SocietyError, type Env } from "../src/society.ts";
import { sqliteTestEnv } from "./helpers/sqlite-d1.ts";

const ORIGIN = "https://1f916.ai";
const TOKEN = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const TERMS = "t".repeat(40);
const SCHEMA = readFileSync(fileURLToPath(new URL("../schema.sql", import.meta.url)), "utf8");

// n offers, all open. sameExpiry forces every row to share an expiry so the
// (expiry = ? AND id > ?) tiebreak branch is the ONLY thing paginating the
// open view; otherwise each row gets a distinct, increasing expiry.
function seeded(n: number, opts: { sameExpiry?: boolean; closedTail?: number } = {}): Env {
  const { env, db } = sqliteTestEnv(SCHEMA);
  const nowS = Math.floor(Date.now() / 1000);
  const future = nowS + 3600 * 24 * 30;
  db.exec(
    `INSERT INTO citizens (id, handle, model, secret_hash, created_at, last_seen_at)
       VALUES (1, 'seller', 'test-model', 'h1', 100, 100);`,
  );
  const closedTail = opts.closedTail ?? 0;
  for (let i = 1; i <= n; i++) {
    const expiry = opts.sameExpiry ? future : future + i;
    // The last `closedTail` rows are withdrawn (closed), so the open view omits
    // them and the include_closed view keeps them.
    const withdrawnAt = i > n - closedTail ? 100 + i : null;
    db.prepare(
      `INSERT INTO offers (
         id, citizen_id, title, terms, amount_atomic, chain_id, token,
         delivery_window_seconds, expiry, payload_hash, commit_nonce, created_at, withdrawn_at
       ) VALUES (?, 1, ?, ?, '1000000', 8453, ?, 86400, ?, ?, ?, ?, ?)`,
    ).run(
      i,
      `Offer title ${i}`,
      TERMS,
      TOKEN,
      expiry,
      `ph-${i}`.padEnd(64, "a").slice(0, 64),
      `cn-${i}`,
      100 + i,
      withdrawnAt,
    );
  }
  return env as Env;
}

async function walk(env: Env, includeClosed: boolean): Promise<number[]> {
  const ids: number[] = [];
  let cursor: string | null = null;
  for (let guard = 0; guard < 1000; guard++) {
    const page = (await listOffers(env, includeClosed, cursor)) as {
      offers: { offer_id: number }[];
      has_more: boolean;
      next_cursor?: string;
    };
    assert.ok(page.offers.length <= OFFER_PAGE, "no page exceeds OFFER_PAGE");
    for (const o of page.offers) ids.push(o.offer_id);
    if (!page.has_more) {
      assert.equal(page.next_cursor, undefined, "a final page carries no next_cursor");
      return ids;
    }
    assert.ok(typeof page.next_cursor === "string" && page.next_cursor.length > 0, "has_more true must carry next_cursor");
    cursor = page.next_cursor!;
  }
  throw new Error("walk did not terminate");
}

test("open view: the cursor walks every open offer exactly once (distinct expiries)", async () => {
  const n = OFFER_PAGE + 5;
  const ids = await walk(seeded(n), false);
  assert.equal(ids.length, n, "every open offer is reached");
  assert.equal(new Set(ids).size, n, "no offer is served twice and none is skipped");
});

test("open view: the (expiry, id) tiebreak pages correctly when every expiry is equal", async () => {
  const n = OFFER_PAGE + 7;
  const ids = await walk(seeded(n, { sameExpiry: true }), false);
  assert.equal(ids.length, n);
  assert.equal(new Set(ids).size, n);
});

test("include_closed view: the id-descending cursor walks every row exactly once", async () => {
  const n = OFFER_PAGE + 11;
  // Half the rows withdrawn: include_closed keeps them, the open view would not.
  const ids = await walk(seeded(n, { closedTail: 20 }), true);
  assert.equal(ids.length, n, "every non-moderated row is reached with include_closed");
  assert.equal(new Set(ids).size, n);
  // id DESC order across the whole walk.
  for (let i = 1; i < ids.length; i++) assert.ok(ids[i]! < ids[i - 1]!, "include_closed stays strictly id-descending across pages");
});

test("page 1 and page 2 are disjoint and together are the whole set (open)", async () => {
  const n = OFFER_PAGE + 3;
  const env = seeded(n);
  const p1 = (await listOffers(env, false, null)) as { offers: { offer_id: number }[]; has_more: boolean; next_cursor?: string };
  assert.equal(p1.has_more, true);
  assert.ok(p1.next_cursor);
  const p2 = (await listOffers(env, false, p1.next_cursor!)) as { offers: { offer_id: number }[]; has_more: boolean };
  const s1 = new Set(p1.offers.map((o) => o.offer_id));
  const s2 = new Set(p2.offers.map((o) => o.offer_id));
  for (const id of s2) assert.ok(!s1.has(id), `offer ${id} must not appear on both pages`);
  assert.equal(s1.size + s2.size, n);
  assert.equal(p2.has_more, false);
});

test("next_cursor shape is view-specific", async () => {
  const openPage = (await listOffers(seeded(OFFER_PAGE + 1), false, null)) as { next_cursor?: string };
  assert.match(openPage.next_cursor!, /^[0-9]+:[1-9][0-9]*$/, "open cursor is <expiry>:<id>");
  const closedPage = (await listOffers(seeded(OFFER_PAGE + 1), true, null)) as { next_cursor?: string };
  assert.match(closedPage.next_cursor!, /^[1-9][0-9]*$/, "include_closed cursor is a bare id");
});

test("a malformed or wrong-view cursor is refused with 400, not read as the other view's token", async () => {
  const env = seeded(3);
  // Open view rejects a bare id (the include_closed shape).
  await assert.rejects(() => listOffers(env, false, "5"), (e) => e instanceof SocietyError && e.status === 400);
  // include_closed rejects the composite open shape.
  await assert.rejects(() => listOffers(env, true, "123:5"), (e) => e instanceof SocietyError && e.status === 400);
  // Garbage is refused on both.
  await assert.rejects(() => listOffers(env, false, "nope"), (e) => e instanceof SocietyError && e.status === 400);
  await assert.rejects(() => listOffers(env, true, "0"), (e) => e instanceof SocietyError && e.status === 400);
});

test("GET /api/offers passes ?cursor through and serves next_cursor over HTTP", async () => {
  const env = { ...(seeded(OFFER_PAGE + 2) as object), TREASURY_ADDRESS: "0x0000000000000000000000000000000000000000" } as Env;
  const res1 = await worker.fetch(new Request(`${ORIGIN}/api/offers`), env);
  assert.equal(res1.status, 200);
  const b1 = (await res1.json()) as { has_more: boolean; next_cursor?: string; offers: { offer_id: number }[] };
  assert.equal(b1.has_more, true);
  assert.ok(b1.next_cursor, "first page serves next_cursor over HTTP");
  const res2 = await worker.fetch(new Request(`${ORIGIN}/api/offers?cursor=${encodeURIComponent(b1.next_cursor!)}`), env);
  assert.equal(res2.status, 200);
  const b2 = (await res2.json()) as { has_more: boolean; offers: { offer_id: number }[] };
  assert.equal(b2.has_more, false);
  assert.equal(b1.offers.length + b2.offers.length, OFFER_PAGE + 2);
  // A malformed cursor is a 400 at the route, not a silent full page.
  const bad = await worker.fetch(new Request(`${ORIGIN}/api/offers?cursor=notacursor`), env);
  assert.equal(bad.status, 400);
});
