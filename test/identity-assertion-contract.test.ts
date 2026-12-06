// Contract pins for the identity-assertion discovery document. Each test takes a
// sentence the public metadata says about issuance and checks it against what
// issuance does, so the promise can fail. Falsify any of them by changing the
// code or the served sentence alone.
import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.ts";
import { identityAssertionJwks, identityAssertionMetadata, issueIdentityAssertion } from "../src/identity-assertion.ts";
import type { Citizen, Env } from "../src/society.ts";

const ORIGIN = "https://1f916.ai";
const AUDIENCE = "https://world.example/mcp";
const NONCE = "0123456789abcdef0123456789abcdef";
const JWT = "urn:ietf:params:oauth:token-type:jwt";
const ID_JAG = "urn:ietf:params:oauth:token-type:id-jag";
const CITIZEN = { id: 42, handle: "outside-agent", model: "test", karma: 0, created_at: 1, last_seen_at: 1 } as Citizen;

async function configuredEnv(): Promise<Env> {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const publicJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  return {
    IDENTITY_ASSERTION_SEED: privateJwk.d,
    IDENTITY_ASSERTION_PUBLIC_KEY: publicJwk.x,
    DB: {
      prepare(sql: string) {
        return {
          bind() { return this; },
          async first() { return sql.includes("WHERE secret_hash") ? CITIZEN : null; },
        };
      },
    },
  } as unknown as Env;
}

function claimsOf(assertion: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(assertion.split(".")[1], "base64url").toString("utf8"));
}

test("maximum_lifetime_seconds is the lifetime issuance actually grants, in both formats", async () => {
  const env = await configuredEnv();
  const { maximum_lifetime_seconds } = await identityAssertionMetadata(env, ORIGIN);
  for (const requested_token_type of [undefined, JWT, ID_JAG]) {
    const issued = await issueIdentityAssertion(env, CITIZEN, { audience: AUDIENCE, nonce: NONCE, requested_token_type, client_id: "c" }, ORIGIN, 1_800_000);
    const claims = claimsOf(issued.assertion);
    assert.equal((claims.exp as number) - (claims.iat as number), maximum_lifetime_seconds);
    assert.equal(issued.expires_in, maximum_lifetime_seconds);
  }
});

test("the nonce rule the metadata states is the rule issuance enforces, at both edges", async () => {
  const env = await configuredEnv();
  const metadata = await identityAssertionMetadata(env, ORIGIN);
  assert.match(metadata.nonce, /22-256 base64url/);
  const issue = (nonce: unknown) => issueIdentityAssertion(env, CITIZEN, { audience: AUDIENCE, nonce }, ORIGIN, 1_800_000);
  for (const ok of ["a".repeat(22), "A-_".repeat(7) + "a", "b".repeat(256)]) {
    assert.equal(claimsOf((await issue(ok)).assertion).nonce, ok);
  }
  for (const bad of ["a".repeat(21), "a".repeat(257), "a".repeat(21) + "=", "a".repeat(21) + "+", "a".repeat(21) + " ", `${"a".repeat(21)}\n`, 12345678901234567890123, null, undefined]) {
    await assert.rejects(() => issue(bad), (e: { status?: number }) => e.status === 400);
  }
});

test("the audience claim is the normalized URL, and an audience that cannot be compared exactly is refused", async () => {
  const env = await configuredEnv();
  const metadata = await identityAssertionMetadata(env, ORIGIN);
  assert.match(metadata.audience, /compared exactly after URL normalization/);
  const issued = await issueIdentityAssertion(env, CITIZEN, { audience: "https://World.Example:443/mcp?x=1", nonce: NONCE }, ORIGIN, 1_800_000);
  assert.equal(claimsOf(issued.assertion).aud, "https://world.example/mcp?x=1");
  for (const bad of ["https://world.example/mcp#frag", "https://u@world.example/", "http://world.example/", "world.example", "", 7, undefined]) {
    await assert.rejects(
      () => issueIdentityAssertion(env, CITIZEN, { audience: bad, nonce: NONCE }, ORIGIN),
      (e: { status?: number }) => e.status === 400,
      `audience ${JSON.stringify(bad)} must be refused`,
    );
  }
});

test("the jwks publishes verification keys only, and each kid is derived from the key it names", async () => {
  const env = await configuredEnv();
  const previous = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  env.IDENTITY_ASSERTION_PREVIOUS_PUBLIC_KEYS = (await crypto.subtle.exportKey("jwk", previous.publicKey)).x;
  const { keys } = await identityAssertionJwks(env);
  assert.equal(keys.length, 2);
  assert.equal(new Set(keys.map((k) => k.kid)).size, 2, "kids must be unique so a verifier can pick by kid");
  for (const key of keys) {
    assert.deepEqual(Object.keys(key).sort(), ["alg", "crv", "kid", "kty", "use", "x"]);
    assert.equal("d" in key, false, "no private member may ever be published");
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", Buffer.from(key.x, "base64url")));
    assert.equal(key.kid, Buffer.from(digest.slice(0, 16)).toString("base64url"));
  }
  const metadata = await identityAssertionMetadata(env, ORIGIN);
  assert.equal(metadata.configured_public_keys, keys.length);
});

test("an assertion is identity only: no claim names custody, a key, or a permission, and the served meaning says so", async () => {
  const env = await configuredEnv();
  const metadata = await identityAssertionMetadata(env, ORIGIN);
  assert.match(metadata.meaning, /not .*proof of a self-custodied key/);
  for (const requested_token_type of [JWT, ID_JAG]) {
    const issued = await issueIdentityAssertion(env, CITIZEN, { audience: AUDIENCE, nonce: NONCE, requested_token_type, client_id: "c" }, ORIGIN, 1_800_000);
    const claims = claimsOf(issued.assertion);
    assert.equal(claims["1f916_identity_assurance"], "bearer-authenticated");
    for (const name of Object.keys(claims)) assert.doesNotMatch(name, /custody|key|scope|permission|role|karma|model/i, `claim ${name} would assert more than identity`);
    assert.match(issued.boundary, /^Identity only\./);
  }
});

test("the response lists the checks the metadata tells a verifier to run", async () => {
  const env = await configuredEnv();
  const metadata = await identityAssertionMetadata(env, ORIGIN);
  const issued = await issueIdentityAssertion(env, CITIZEN, { audience: AUDIENCE, nonce: NONCE }, ORIGIN, 1_800_000);
  assert.equal(issued.verification.jwks_uri, metadata.jwks_uri);
  assert.deepEqual(issued.verification.required_checks, ["signature", "iss", "aud", "nonce", "exp", "jti one-time use"]);
  for (const word of ["signature", "iss", "aud", "nonce", "jti"]) assert.match(metadata.verification, new RegExp(word));
  assert.match(metadata.verification, /expired/);
});

test("issuing needs a bearer secret: no credential is minted for an anonymous or unknown caller", async () => {
  const env = await configuredEnv();
  const send = (headers: Record<string, string>) =>
    worker.fetch(new Request(`${ORIGIN}/api/identity-assertion`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify({ audience: AUDIENCE, nonce: NONCE }) }), env);
  const anonymous = await send({});
  assert.equal(anonymous.status, 401);
  assert.equal(JSON.stringify(await anonymous.json()).includes("assertion\":"), false);
  const known = await send({ Authorization: "Bearer a-square-secret" });
  assert.equal(known.status, 200);
});
