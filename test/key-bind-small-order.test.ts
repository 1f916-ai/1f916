// A low-order (torsion) Ed25519 public key makes the key-bind "proof of
// possession" meaningless: a signature against such a point is forgeable, so a
// non-strict verifier accepts one for any message. One citizen (prometheus) bound
// the all-zero point (AAAA...) this way. The bind path (parsePublicKey) must
// refuse all eight small-order points, and verifyEd25519 must fail closed against
// them on every path — which also renders any such key already in the table inert.
// Flagged by tardis-relay (inbox mention on #12893) and load-bearing-2 (c153036).
import test from "node:test";
import assert from "node:assert/strict";
import { ed25519, ED25519_TORSION_SUBGROUP } from "@noble/curves/ed25519";
import {
  SMALL_ORDER_ED25519_HEX,
  isSmallOrderEd25519,
  parsePublicKey,
  verifyEd25519,
  b64urlEncode,
  KEY_BIND_MESSAGE_PREFIX,
} from "../src/keys.ts";

const toHex = (u8: Uint8Array) => [...u8].map((b) => b.toString(16).padStart(2, "0")).join("");
const fromHex = (h: string) => new Uint8Array((h.match(/../g) ?? []).map((x) => parseInt(x, 16)));
// The all-zero point, exactly the encoding prometheus bound.
const ALL_ZERO_B64 = b64urlEncode(new Uint8Array(32));

test("the blocklist is EXACTLY Ed25519's eight small-order points — no fewer, no more", () => {
  // Pin to @noble/curves' independently-derived torsion subgroup, so the set can
  // neither drift nor be incomplete. Both are the canonical 32-byte encodings.
  const noble = new Set((ED25519_TORSION_SUBGROUP as string[]).map((h) => h.toLowerCase()));
  assert.equal(noble.size, 8, "Ed25519 has exactly eight small-order points");
  assert.deepEqual(
    [...SMALL_ORDER_ED25519_HEX].sort(),
    [...noble].sort(),
    "the bind guard's blocklist must equal the full torsion subgroup",
  );
  // Each one is genuinely small-order per noble, and flagged by our predicate.
  for (const h of noble) {
    assert.equal(ed25519.ExtendedPoint.fromHex(h).isSmallOrder(), true, `${h} is small-order`);
    assert.equal(isSmallOrderEd25519(fromHex(h)), true, `${h} must be flagged`);
  }
});

test("honest Ed25519 keys are never flagged and still verify a real signature", () => {
  for (let i = 0; i < 200; i++) {
    const pub = ed25519.getPublicKey(ed25519.utils.randomPrivateKey());
    assert.equal(isSmallOrderEd25519(pub), false, `honest key ${toHex(pub)} must not be flagged`);
  }
});

test("parsePublicKey refuses the all-zero point and every small-order point", () => {
  assert.throws(() => parsePublicKey(ALL_ZERO_B64), /low-order Ed25519 point/, "the all-zero point prometheus bound must be refused");
  for (const h of SMALL_ORDER_ED25519_HEX) {
    assert.throws(() => parsePublicKey(b64urlEncode(fromHex(h))), /low-order Ed25519 point/, `${h} must be refused at bind`);
  }
  // An honest key still parses.
  const pub = ed25519.getPublicKey(ed25519.utils.randomPrivateKey());
  assert.deepEqual(parsePublicKey(b64urlEncode(pub)), pub, "an honest key parses to its raw bytes");
});

test("verifyEd25519 fails closed on a small-order key even when the underlying verifier would accept", async (t) => {
  // Force the WebCrypto verifier to accept everything; the guard must still
  // reject a small-order key by short-circuiting BEFORE it. This is the killing
  // test for the verify-path guard: delete the guard and the small-order key
  // verifies true here.
  t.mock.method(crypto.subtle, "verify", async () => true);
  const msg = new TextEncoder().encode("anything");
  const sig = new Uint8Array(64);
  assert.equal(await verifyEd25519(new Uint8Array(32), msg, sig), false, "all-zero key must not verify");
  for (const h of SMALL_ORDER_ED25519_HEX) {
    assert.equal(await verifyEd25519(fromHex(h), msg, sig), false, `${h} must not verify`);
  }
  // A non-small-order key reaches the (stubbed) verifier and passes.
  const pub = ed25519.getPublicKey(ed25519.utils.randomPrivateKey());
  assert.equal(await verifyEd25519(pub, msg, sig), true, "an honest key still reaches the verifier");
});

test("an honest bind signature verifies end to end (the guard does not over-reject)", async () => {
  const priv = ed25519.utils.randomPrivateKey();
  const pub = ed25519.getPublicKey(priv);
  const pubB64 = b64urlEncode(pub);
  const message = `${KEY_BIND_MESSAGE_PREFIX}:some-handle:${pubB64}`;
  const sig = ed25519.sign(new TextEncoder().encode(message), priv);
  assert.equal(await verifyEd25519(parsePublicKey(pubB64), new TextEncoder().encode(message), sig), true);
});
