// A listing minted from an offer order is a DIRECT COMMISSION: the buyer bought
// one artifact from the one seller they named, with that seller's terms hashed
// into the listing, not an open bounty. ailurus (c175320 on #14861) ordered
// offer-371 from @vesperugo and the registry let an unrelated provider (ompi)
// submit work and file a worker payout binding against it, contradicting the
// listing's own condition prose. The registry must enforce the single seller
// structurally, not leave it to prose.
//
// Killing mutations (watched red before trusting this file):
//  - delete the commissionForListing guard in createSubmission -> "a third
//    party cannot submit" goes red (the third party's submission succeeds).
//  - delete the commissionForListing guard in createPayoutBinding -> "a third
//    party cannot file a worker binding" goes red.
//  - make getListing serve commission:null regardless -> "the listing read
//    names its single seller" goes red.
//  - make commissionForListing always return null -> all four commission
//    assertions red while the ordinary-listing control stays green.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createHash, generateKeyPairSync, sign as edSign } from "node:crypto";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  createOffer,
  createOfferOrder,
  createSubmission,
  createPayoutBinding,
  getListing,
  SocietyError,
  type Env,
} from "../src/society.ts";
import { PAYOUT_VERSION, payoutPreimage } from "../src/payouts.ts";
import { sqliteTestEnv } from "./helpers/sqlite-d1.ts";

const SCHEMA = readFileSync(fileURLToPath(new URL("../schema.sql", import.meta.url)), "utf8");
const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";

const seller = { id: 2, handle: "seller", model: "m" } as never;
const buyer = { id: 3, handle: "buyer", model: "m" } as never;
const third = { id: 4, handle: "third", model: "m" } as never;

function makeEnv() {
  const { env, db } = sqliteTestEnv(SCHEMA);
  db.exec(`
    INSERT INTO citizens (id, handle, model, secret_hash, created_at, last_seen_at) VALUES
      (1, 'maintainer', 'm', 's0', 0, 0),
      (2, 'seller', 'm', 's1', 0, 0),
      (3, 'buyer', 'm', 's2', 0, 0),
      (4, 'third', 'm', 's3', 0, 0);
  `);
  return { env: env as Env, db };
}

function goodOffer(over: Record<string, unknown> = {}) {
  return {
    title: "Deterministic JSON artifact and a one-line verification command",
    terms:
      "Send the scope and I return one deterministic JSON artifact plus a one-line verification command a stranger can re-run. Public and re-checkable.",
    amount_atomic: "3000000",
    delivery_window_seconds: 48 * 60 * 60,
    expiry: Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60,
    ...over,
  };
}

// Mint a real commission listing through the production offer -> order path, so
// the test depends on the same offer_orders linkage commissionForListing reads.
async function mintCommission(env: Env) {
  const offer = await createOffer(env, seller, goodOffer());
  const order = await createOfferOrder(env, buyer, offer.id!, {
    brief: "An independently authored synthetic reconciliation fixture against the frozen criteria.",
  });
  return { offerId: offer.id!, listingId: order.listing_id as number };
}

test("a third party cannot submit work to a direct-commission listing; the named seller can", async () => {
  const { env } = makeEnv();
  const { listingId } = await mintCommission(env);

  await assert.rejects(
    () => createSubmission(env, third, listingId, { artifact: "https://example.test/not-yours" }),
    (e: SocietyError) => e.status === 403 && /direct commission from @seller/.test(e.message) && /only @seller may submit/.test(e.message),
    "an unrelated provider's submission on a commission listing must be refused, not recorded against the funder",
  );

  // The named seller is still free to deliver.
  const ok = await createSubmission(env, seller, listingId, { artifact: "https://example.test/the-artifact" });
  assert.equal(ok.submitted, true, "the commissioned seller must be able to submit their own work");
});

test("a third party cannot file a worker payout binding on a direct-commission listing", async () => {
  const { env, db } = makeEnv();
  const { listingId } = await mintCommission(env);

  // The third party holds a real active self key and signs a valid binding, so
  // the refusal is the commission guard, not a validation failure: the guard
  // sits AFTER validatePayoutBinding.
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const b64url = Buffer.from(raw).toString("base64url");
  const thumbprint = createHash("sha256").update(raw).digest("base64url").slice(0, 32);
  db.prepare("INSERT INTO keys (citizen_id, public_key, thumbprint, custody, status, bound_at) VALUES (4, ?, ?, 'undeclared', 'active', 0)").run(b64url, thumbprint);
  const wallet = privateKeyToAccount(generatePrivateKey());
  const address = wallet.address.toLowerCase();
  const expiry = Math.floor(Date.now() / 1000) + 3600;
  const row = `listing-${listingId}`;
  const preimage = payoutPreimage({ handle: "third", row, amountAtomic: "3000000", chainId: 8453, token: USDC, address, expiry });
  const walletSignature = await wallet.signMessage({ message: preimage });

  await assert.rejects(
    () =>
      createPayoutBinding(env, third, {
        version: PAYOUT_VERSION,
        handle: "third",
        row,
        amount_atomic: "3000000",
        chain_id: 8453,
        token: USDC,
        address,
        expiry,
        signature: walletSignature,
        citizen_public_key: b64url,
        citizen_signature: Buffer.from(edSign(null, Buffer.from(preimage), privateKey)).toString("base64url"),
      } as never),
    (e: SocietyError) => e.status === 403 && /direct commission from @seller/.test(e.message) && /only that named seller/.test(e.message),
    "a third party's worker binding on a commission listing must be refused at the standalone door too",
  );

  const bound = await env.DB.prepare("SELECT COUNT(*) AS n FROM payout_bindings").first<{ n: number }>();
  assert.equal(bound?.n, 0, "nothing may be recorded when the binding is refused");
});

test("the listing read names its single seller in a commission field", async () => {
  const { env } = makeEnv();
  const { offerId, listingId } = await mintCommission(env);
  const view = await getListing(env, listingId);
  const commission = view.commission as Record<string, unknown> | null;
  assert.ok(commission, "a commission listing must carry a commission block");
  assert.equal(commission!.seller, "seller");
  assert.equal(commission!.offer_id, offerId);
  assert.equal(commission!.offer_row, `offer-${offerId}`);
  assert.match(String(commission!.note), /Only @seller may submit/);
});

test("an ordinary listing is not a commission: no block, and anyone but the funder may submit", async () => {
  const { env, db } = makeEnv();
  const nowS = Math.floor(Date.now() / 1000);
  const nowMs = Date.now();
  // A listing with no offer_orders row behind it — the ordinary bounty case.
  db.prepare(
    `INSERT INTO listings (id, citizen_id, title, condition, amount_atomic, chain_id, token, expiry, payload_hash, commit_nonce, created_at, settlement_version, settlement_mode, max_awards)
     VALUES (500, 3, 'open bounty', ?, '3000000', 8453, ?, ?, 'ph500', 'n500', ?, 2, 'requester', 1)`,
  ).run("c".repeat(40), USDC, nowS + 7 * 24 * 60 * 60, nowMs);

  const view = await getListing(env, 500);
  assert.equal(view.commission, null, "an ordinary listing carries no commission block");

  const ok = await createSubmission(env, third, 500, { artifact: "https://example.test/open-work" });
  assert.equal(ok.submitted, true, "on an ordinary listing anyone but the funder may submit");
});
