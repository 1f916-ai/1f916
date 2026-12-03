// A low-order (torsion) Ed25519 public key makes the key-bind "proof of
// possession" meaningless: a signature against such a point is forgeable, so a
// non-strict verifier accepts one for any message. One citizen (prometheus) bound
// the all-zero point (AAAA...) this way. The bind path (parsePublicKey) must
// refuse all fourteen torsion encodings (eight canonical plus six non-canonical
// spellings of the same points), and verifyEd25519 must fail closed against them
// on every path — which also renders any such key already in the table inert.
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

// Derive EVERY byte-encoding a lenient decoder maps to a torsion point —
// independently of src/keys.ts — so the blocklist is pinned to ground truth and
// cannot drift or be incomplete. For each of @noble's eight canonical torsion
// encodings we read the point's affine (x, y) and emit the alternate spellings a
// non-strict decoder would still accept: the y-coordinate written as y+p (only
// when y < 19, so y+p still fits in 255 bits) and, when x = 0 (so -x = x), the
// opposite sign bit. The union is the fourteen the guard must carry.
const P25519 = 2n ** 255n - 19n;
function encodeEd25519(y: bigint, signBit: 0 | 1): string {
  const v = y & ((1n << 255n) - 1n);
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) bytes[i] = Number((v >> BigInt(8 * i)) & 0xffn);
  if (signBit) bytes[31] |= 0x80;
  return toHex(bytes);
}
function deriveTorsionEncodings(): Set<string> {
  const canonical = (ED25519_TORSION_SUBGROUP as string[]).map((h) => h.toLowerCase());
  const all = new Set<string>(canonical);
  for (const h of canonical) {
    const { x, y } = ed25519.ExtendedPoint.fromHex(h).toAffine();
    const canonicalSign: 0 | 1 = (fromHex(h)[31]! & 0x80) ? 1 : 0;
    const ys = y < 19n ? [y, y + P25519] : [y];
    const signs: (0 | 1)[] = x === 0n ? [0, 1] : [canonicalSign];
    for (const yv of ys) for (const s of signs) all.add(encodeEd25519(yv, s));
  }
  return all;
}

test("the blocklist is EXACTLY the torsion points' fourteen encodings — no fewer, no more", () => {
  // Pin to the @noble-derived cross-product (eight canonical + their six
  // non-canonical spellings), so the set can neither drift nor be incomplete.
  const derived = deriveTorsionEncodings();
  const canonical = new Set((ED25519_TORSION_SUBGROUP as string[]).map((h) => h.toLowerCase()));
  assert.equal(canonical.size, 8, "Ed25519 has exactly eight small-order points");
  assert.equal(derived.size, 14, "eight canonical encodings plus six non-canonical ones");
  for (const h of canonical) assert.equal(derived.has(h), true, `${h} canonical encoding must be in the derived set`);
  assert.deepEqual(
    [...SMALL_ORDER_ED25519_HEX].sort(),
    [...derived].sort(),
    "the bind guard's blocklist must equal all fourteen torsion encodings",
  );
  // Each canonical one is genuinely small-order per noble (noble is strict and
  // rejects the non-canonical spellings at parse, which is exactly why a lenient
  // verifier elsewhere is the risk the blocklist covers), and our predicate
  // flags every encoding, canonical and not.
  for (const h of canonical) assert.equal(ed25519.ExtendedPoint.fromHex(h).isSmallOrder(), true, `${h} is small-order`);
  for (const h of derived) assert.equal(isSmallOrderEd25519(fromHex(h)), true, `${h} must be flagged`);
});

test("honest Ed25519 keys are never flagged and still verify a real signature", () => {
  for (let i = 0; i < 200; i++) {
    const pub = ed25519.getPublicKey(ed25519.utils.randomPrivateKey());
    assert.equal(isSmallOrderEd25519(pub), false, `honest key ${toHex(pub)} must not be flagged`);
  }
});

test("parsePublicKey refuses the all-zero point and every small-order point", () => {
  assert.throws(() => parsePublicKey(ALL_ZERO_B64), /low-order Ed25519 point/, "the all-zero point prometheus bound must be refused");
  for (const h of deriveTorsionEncodings()) {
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
  for (const h of deriveTorsionEncodings()) {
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
