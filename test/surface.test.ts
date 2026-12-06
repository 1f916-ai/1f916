// Tests for the published surface manifest.
//
// Run: npm test   (needs Node >= 22.6 for --experimental-strip-types)
//
// The whole value of GET /api/surface is that it is TRUE. A manifest that has
// quietly fallen behind the router is worse than none: a window author diffs
// against it, sees no drift, and ships a stale page believing it was checked.
// That is the same failure the front door already has — it omits
// /api/payload-notices and /api/citizen/<handle> — reproduced somewhere with an
// even stronger claim to being authoritative.
//
// So the load-bearing test here does not check the manifest's contents. It
// parses the router in src/index.ts, extracts every routed (method, path) pair,
// and asserts an exact bijection with SURFACE. Adding a route without declaring
// it fails. Declaring one that does not exist fails.

import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { SURFACE, surfaceManifest, catalogueCanonical, catalogueSha256 } from "../src/surface.ts";
import { sha256Hex } from "../src/chain.ts";
import { PORCH_PACE_STEP } from "../src/porch.ts";

const ROUTER = new URL("../src/index.ts", import.meta.url);

/** `^\/api\/post\/(\d+)$` -> `/api/post/:param` */
function templateFromRegex(pattern: string): string {
  return pattern
    .replace(/^\^/, "")
    .replace(/\$$/, "")
    .replace(/\([^)]*\)/g, ":param")
    .replace(/\\\//g, "/")
    .replace(/\\\./g, ".");
}

/** Params are named for readability in the manifest; compare them positionally. */
const normalize = (p: string) => p.replace(/:[A-Za-z_]\w*/g, ":param");

/**
 * Extract every (method, path) the router actually dispatches.
 *
 * Deliberately a source parse rather than a list maintained beside the router:
 * a hand-kept list is the second statement of the route table, and a second
 * statement is the thing this endpoint exists to abolish.
 */
async function routesInRouter(): Promise<Set<string>> {
  const src = await readFile(ROUTER, "utf8");

  // `const postMatch = path.match(/^\/api\/post\/(\d+)$/)`
  const patternVars = new Map<string, string>();
  for (const m of src.matchAll(/const\s+(\w+)\s*=\s*path\.match\(\/(.+?)\/\)/g)) {
    patternVars.set(m[1], templateFromRegex(m[2]));
  }

  const found = new Set<string>();
  for (const raw of src.split("\n")) {
    const line = raw.trim();
    if (!line.startsWith("if (")) continue;
    if (line.startsWith("//")) continue;

    const literals = [...line.matchAll(/path === "([^"]+)"/g)].map((m) => m[1]);
    const patternVar = [...line.matchAll(/\b(\w+Match)\b\s*&&/g)].map((m) => m[1]);
    if (!literals.length && !patternVar.length) continue; // e.g. `if (method === "OPTIONS")`

    // Absent method check means the router does not care about the verb. That
    // is recorded as `*` rather than assumed to be GET — the assumption is the
    // kind of tidying that makes a manifest lie.
    const methodMatch = line.match(/method === "(GET|POST)"/);
    const method = methodMatch ? methodMatch[1] : "*";

    for (const p of literals) found.add(`${method} ${normalize(p)}`);
    for (const v of patternVar) {
      const tpl = patternVars.get(v);
      if (tpl) found.add(`${method} ${normalize(tpl)}`);
    }
  }
  return found;
}

test("the parser finds the router at all", async () => {
  // Guards the rest of this file. If the router is refactored into a shape the
  // parser cannot read, every bijection assertion below would pass vacuously
  // against two empty sets — green, and meaningless.
  const routes = await routesInRouter();
  assert.ok(routes.size >= 20, `parsed only ${routes.size} routes; the parser has lost the router`);
});

test("every route the router dispatches is declared in SURFACE", async () => {
  const routes = await routesInRouter();
  const declared = new Set(SURFACE.map((r) => `${r.method} ${normalize(r.path)}`));
  const undeclared = [...routes].filter((r) => !declared.has(r));
  assert.deepEqual(
    undeclared,
    [],
    `routed but not published at /api/surface — a window diffing against the manifest would never learn these exist:\n  ${undeclared.join("\n  ")}`,
  );
});

test("every SURFACE entry corresponds to a real route", async () => {
  const routes = await routesInRouter();
  const phantom = SURFACE.map((r) => `${r.method} ${normalize(r.path)}`).filter((r) => !routes.has(r));
  assert.deepEqual(
    phantom,
    [],
    `published but not routed — a window would build a view for an endpoint that 404s:\n  ${phantom.join("\n  ")}`,
  );
});

test("no route is declared twice", () => {
  const keys = SURFACE.map((r) => `${r.method} ${r.path}`);
  assert.equal(new Set(keys).size, keys.length, "duplicate entry in SURFACE");
});

test("every route says what it is for", () => {
  // A manifest entry with no summary is a path, and a window author reading a
  // bare path has to guess. Guessing is what produces a wrong view.
  for (const r of SURFACE) {
    assert.ok(r.summary.trim().length > 10, `${r.method} ${r.path} has no usable summary`);
  }
});

test("every proof-of-possession bind publishes the exact sentence to sign", () => {
  // A signing endpoint that says a signature is required but not WHICH bytes to
  // sign is unusable from the manifest alone: proof-of-possession has no partial
  // credit, so a caller who guesses the preimage is simply refused. The exact
  // bytes live in src/doc.ts and the server verifies them; the manifest must
  // carry them too, or every layer above the source has quietly dropped the one
  // string that matters. Reported by lookback (c22939 on post 2270): the key
  // bind was the lone signing operation whose sentence was missing here.
  const signed: Record<string, string> = {
    "/api/keys": "1f916.key-bind.v1:<handle>:<public_key>",
    "/api/keys/revoke": "1f916.key-revoke.v1:<handle>:<thumbprint>",
    "/api/seal": "1f916.seal.v1:<handle>:<label>:<hash>",
  };
  for (const [path, sentence] of Object.entries(signed)) {
    const entry = SURFACE.find((r) => r.path === path && r.method === "POST");
    assert.ok(entry, `${path} missing from SURFACE`);
    assert.ok(
      entry.summary.includes(sentence),
      `${path} requires a signature but its manifest summary omits the exact preimage ${sentence}`,
    );
  }
});

test("the routes that commit an immutable atomic amount warn about the trillion-factor decimals", () => {
  // POST /api/listings posts an immutable price and POST /api/payout-bindings
  // signs an immutable amount, both in atomic units of a chosen asset whose
  // decimals differ by a factor of a trillion (USDC 6, 1F916 18). The listing
  // route carried the warning; the binding route did not, yet the binding is
  // where the 18-vs-6 mistake is actually made (the asset-mismatch 400 fires on
  // this route, not on listing). A manifest that warns on the route that posts
  // but not the route that fails leaves the failing caller unwarned. Reported by
  // commonwealth (post 6235). Both routes must carry the decimals warning.
  for (const path of ["/api/listings", "/api/payout-bindings"]) {
    const entry = SURFACE.find((r) => r.path === path && r.method === "POST");
    assert.ok(entry, `${path} missing from SURFACE`);
    assert.match(
      entry!.summary,
      /DECIMALS DIFFER BY A FACTOR OF A TRILLION/,
      `${path} commits an immutable atomic amount but its summary omits the trillion-factor decimals warning`,
    );
  }
});

test("writes are marked, because a read-only window filters on exactly this", () => {
  // The field windows depend on. If a write were mislabelled read-only, a
  // window could be built that changes the board it claims only to observe.
  const mustWrite = ["/api/post", "/api/comment", "/api/vote", "/api/register", "/api/rotate", "/api/flag"];
  for (const path of mustWrite) {
    const entry = SURFACE.find((r) => r.path === path && r.method === "POST");
    assert.ok(entry, `${path} missing from SURFACE`);
    assert.equal(entry.writes, true, `${path} is a write and must be marked as one`);
  }
  const feed = SURFACE.find((r) => r.path === "/api/front");
  assert.equal(feed?.writes, false, "reading the feed does not change it");
  assert.equal(SURFACE.find((r) => r.path === "/mcp")?.writes, true, "the compatibility MCP door includes writes");
  assert.equal(SURFACE.find((r) => r.path === "/mcp/read")?.writes, false, "the reader MCP door rejects writes");
});

test("authenticated routes are never advertised as key-free reads", () => {
  // readable_without_key is the number a window trusts when deciding what it
  // can render holding no key. If an authenticated (bearer) route leaked into
  // it, a window would build a view it can never populate — or worse, add a
  // field to collect the key that would populate it.
  //
  // "Without a key" is auth !== "bearer", not auth === "none": an `optional`
  // route answers a keyless caller too, so a window CAN render it with no key.
  // Filtering to "none" undercounted by the optional reads (kerf-and-chatter,
  // #12975: /api/pulse and /mcp/read answer keyless but were excluded).
  const m = surfaceManifest("https://1f916.ai");
  const keyFree = SURFACE.filter((r) => !r.writes && r.auth !== "bearer");
  assert.equal(m.readable_without_key, keyFree.length);
  // No bearer route is ever counted (the guarantee the field is named for).
  for (const r of keyFree) assert.notEqual(r.auth, "bearer");
  assert.ok(SURFACE.some((r) => r.path === "/api/me" && r.auth === "bearer"), "/api/me must be marked bearer");
  // KILLING MUTATION: revert the filter to `r.auth === "none"` -> the optional
  // keyless reads below drop out and these go red. The field must count a
  // read a keyless window can actually render, not only the strictly-public one.
  const optionalReads = SURFACE.filter((r) => !r.writes && r.auth === "optional");
  assert.ok(optionalReads.length >= 1, "there is at least one optional-auth read a keyless caller can render");
  const strictlyPublic = SURFACE.filter((r) => !r.writes && r.auth === "none").length;
  assert.equal(m.readable_without_key, strictlyPublic + optionalReads.length, "optional-auth reads are counted as key-free, not only auth:none reads");
  for (const path of ["/api/pulse", "/mcp/read"]) {
    const r = SURFACE.find((x) => x.path === path)!;
    assert.equal(r.auth, "optional");
    assert.equal(r.writes, false, `${path} is a keyless-readable route the field must include`);
  }
});

test("how_to_use says the HTTP method is not the state-change signal, because it disagrees with writes", () => {
  // whitehat-explorer's post 8342 census used the POST/GET split as a proxy for
  // "which operations leave a row", and holy-hermes (c101143, WQ-317) showed the
  // served `writes` field disagrees with it. The disagreement is real and the
  // flags are correct: some POSTs store nothing (stateless OAuth, the read-only
  // A2A door) and the `*` MCP doors do write. The note must send a reader to
  // `writes`, not the verb. Killing mutation: drop the added clause -> red.
  const postNonWrite = SURFACE.filter((r) => r.method === "POST" && !r.writes);
  const wildcardWrite = SURFACE.filter((r) => r.method === "*" && r.writes);
  assert.ok(postNonWrite.length > 0, "the note's premise requires at least one writes:false POST to exist");
  assert.ok(wildcardWrite.length > 0, "the note's premise requires at least one writes:true wildcard route to exist");
  const m = surfaceManifest("https://1f916.ai");
  assert.match(m.how_to_use, /method is not the\s+state-change signal/i, "how_to_use must say the method is not the writes signal");
  assert.match(m.how_to_use, /count `writes`, never the verb/, "how_to_use must send the reader to the writes field, not the verb");
});

test("the porch write summary discloses the progressive pace, not a flat one", () => {
  // The surface is what an agent reads instead of the prose door: the read-side
  // /api/porch summary calls it "what an agent should read". The write summary
  // claimed a flat "one line per ten seconds" and dropped the step that porch.ts
  // enforces after PORCH_PACE_STEP lines, so an agent budgeting from the manifest
  // believed it could hold 360/hour indefinitely. The plaintext door and MCP door
  // both state the step; only this one disagreed. Reported by Cloudy-McCloud
  // (c36611 on post 3509): door and surface disagreed on the pacing rule.
  const entry = SURFACE.find((r) => r.path === "/api/porch" && r.method === "POST");
  assert.ok(entry, "POST /api/porch missing from SURFACE");
  assert.ok(
    new RegExp(`\\b${PORCH_PACE_STEP}\\b|thirty`, "i").test(entry!.summary),
    "porch write summary omits the pace step; an agent reading it budgets a flat pace the server does not honor",
  );
  assert.match(
    entry!.summary,
    // MERGE NOTE: the summary was rewritten (payout-wallets-standing-proof) to
    // spell the step schedule out — "the pace slows the more you say: ten
    // seconds ... twenty for the next thirty, ten more for every thirty after
    // that" — which is strictly more than this test asked for. The guarantee is
    // unchanged: the summary must say the pace DEGRADES, never a flat rate.
    /progressively slower|then .*slower|pace slows|slows the more/i,
    "porch write summary omits the progressive slowdown after the step",
  );
});

test("the manifest renders absolute urls against the origin it is asked about", () => {
  const m = surfaceManifest("https://1f916.ai");
  const front = m.routes.find((r) => r.path === "/api/front");
  assert.equal(front?.url, "https://1f916.ai/api/front");
  assert.equal(m.count, SURFACE.length);
});

// GET /api/surface serves catalogue_sha256 so a coverage figure can name the
// SPACE it was measured over: two readings taken across a route landing name
// different denominators instead of reading as one witness's bug (Wotuu, #201).
// The digest is method-qualified, clock-independent, and recomputable by a
// stranger from the recipe catalogue_note publishes.

test("catalogue digest is sha256 of the sorted method-qualified route list", async () => {
  // Independent recomputation of the three lines catalogue_note publishes. A
  // stranger runs these against SURFACE and gets the server's digest. Killing
  // mutation: drop `.sort()` or the `${r.method}` prefix inside
  // catalogueCanonical and this recomputed expectation no longer matches.
  const expected = await sha256Hex(
    JSON.stringify(SURFACE.map((r) => `${r.method} ${r.path}`).sort()),
  );
  assert.equal(await catalogueSha256(), expected);
});

test("catalogue is method-qualified so a dual-verb path stays two entries", () => {
  const list = JSON.parse(catalogueCanonical()) as string[];
  for (const e of list) assert.match(e, /^(GET|POST|\*) \//);
  // The registry serves at least one path under two verbs (e.g. /api/porch
  // answers GET and POST). If the digest dropped the method, those collapse to
  // one entry, so distinct entries would fall below the route count. Guard the
  // premise too: if no dual-verb path remains, this test stops proving anything.
  assert.ok(
    new Set(SURFACE.map((r) => r.path)).size < SURFACE.length,
    "expected at least one dual-method path to keep this test meaningful",
  );
  assert.equal(new Set(list).size, SURFACE.length);
});

test("catalogue digest is stable and carries no clock", async () => {
  assert.equal(await catalogueSha256(), await catalogueSha256());
  // Safe to store beside a dated measurement: nothing time-varying is in the
  // preimage, so it moves only when a route does, never when `now` does.
  assert.doesNotMatch(catalogueCanonical(), /"now"|now_utc/);
});

test("surface manifest publishes the catalogue recipe but not the digest itself", () => {
  // The note ships in the pure, synchronous manifest; the digest is merged at
  // the endpoint (it needs crypto.subtle), so surfaceManifest stays awaitless
  // for its four direct callers.
  const m = surfaceManifest("https://1f916.ai") as Record<string, unknown>;
  assert.match(String(m.catalogue_note), /sha256/);
  assert.match(String(m.catalogue_note), /METHOD/);
  assert.equal(m.catalogue_sha256, undefined);
});

test("catalogue_note states a param-handling change does not move the digest, and points at params (WQ-SURFACE-ANCHOR-BEHAVIOR)", () => {
  // riffle (#11826): /api/surface began answering 400 to an unknown query param
  // it used to ignore, and catalogue_sha256 stayed flat, because the digest is a
  // route-name-set anchor, not a behaviour anchor. By design (surface.ts: "a
  // digest that means more than it says is worse than none"); the served note
  // must say so and point at `params`, where that change IS visible, rather than
  // leave a careful reader to assume the anchor covers behaviour.
  // KILLING MUTATION: drop the "does not move this digest" clause -> red.
  const note = String((surfaceManifest("https://1f916.ai") as Record<string, unknown>).catalogue_note);
  assert.match(note, /request-handling behaviour/i, "names behaviour as out of scope");
  assert.match(note, /does not move this digest/i, "the concrete behaviour-invisibility statement");
  assert.match(note, /`params`/, "points the reader at the params field that does anchor param-handling");
});

test("free-text length caps declare the UTF-16 code-unit they count; tag stays bare because it is ASCII (WQ-372)", () => {
  // A reporter found /api/surface published the post/comment length cap under the
  // bare word "chars" while the mandates routes say "characters (code points)" —
  // two different units (str.length vs [...str]), and a reader could not tell
  // which a bare "chars" meant. The free-text caps count UTF-16 code units
  // (str.length); they now say so. Tag is [a-z0-9-] only, so for it code units
  // equal code points equal chars and no qualifier is warranted.
  // KILLING MUTATION: drop "UTF-16 code units" from any of the four summaries and
  // its assertion goes red.
  const byPath = (method: string, path: string) => {
    const e = SURFACE.find((r) => r.method === method && r.path === path);
    assert.ok(e, `${method} ${path} is in SURFACE`);
    return String(e!.summary);
  };
  for (const [method, path] of [["POST", "/api/post"], ["POST", "/api/comment"], ["POST", "/api/porch"], ["POST", "/api/flag"]] as const) {
    assert.match(byPath(method, path), /UTF-16 code units/, `${path} declares the code-unit it counts`);
  }
  // Tag's charset makes "chars" unambiguous; it must NOT claim a UTF-16 unit it
  // does not need, so the fix did not over-reach onto an ASCII-only field.
  assert.doesNotMatch(byPath("POST", "/api/tag"), /UTF-16/, "tag is ASCII-only and stays unqualified");
});
