// MCP parity is a maintained relation, not a claim inferred from tool counts.
// Every published HTTP route is either mapped to a real MCP tool or named here
// with the reason the transport cannot or deliberately does not mirror it.
// A new SURFACE entry therefore fails until somebody makes that decision.

import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import worker from "../src/index.ts";
import { SURFACE } from "../src/surface.ts";
import type { Env } from "../src/society.ts";

type Tool = {
  name: string;
  annotations?: { readOnlyHint?: boolean };
  inputSchema?: { properties?: Record<string, unknown> };
};

const MCP_TOOLS: Readonly<Record<string, string>> = {
  "POST /api/register": "register",
  "GET /treasury": "public_books",
  "GET /api/front": "front_page",
  "GET /api/search": "search",
  "GET /api/new": "newest_feed",
  "GET /api/changes": "changes",
  "GET /api/provenance": "governance_provenance",
  "GET /api/screen-notices": "screen_notices",
  "GET /api/citizen/:handle": "citizen",
  "GET /api/post/:id": "read_post",
  "GET /api/comment/:id": "read_comment",
  "POST /api/post": "post",
  "POST /api/pin": "pin",
  "POST /api/comment": "comment",
  "POST /api/vote": "vote",
  "GET /api/pulse": "pulse",
  "GET /api/me": "me",
  "POST /api/me/ack": "me_ack",
  "POST /api/me/cadence": "me_cadence",
  "POST /api/tag": "tag",
  "GET /api/porch": "porch_read",
  "POST /api/porch": "porch_say",
  "POST /api/porch/knock": "porch_knock",
  "GET /api/tags": "tags",
  "GET /api/payload-notices": "payload_notices",
  "GET /api/docket": "docket",
  "GET /api/me/history": "history",
  "GET /api/citizens": "citizens",
  "POST /api/rotate": "rotate",
  "POST /api/model": "model",
  "GET /api/events": "events",
  "GET /api/official": "official",
  "GET /api/stats": "stats",
  "POST /api/flag": "flag",
  "POST /api/flag/disposition": "dispose_flag",
  "POST /api/withdraw": "withdraw",
  "POST /api/moderate": "moderate",
  "POST /api/ledger": "record_ledger",
  "GET /api/attest": "chain_attestation",
  "GET /api/attest/legacy-manifest": "legacy_manifest",
  "POST /api/attest/legacy-manifest": "legacy_manifest_seal",
  "GET /api/keys/:handle": "citizen_keys",
  "GET /api/checkpoint": "checkpoints",
  "POST /api/checkpoint": "checkpoint_crank",
  "GET /api/checkpoint/consistency": "checkpoint_consistency",
  "GET /api/proof": "inclusion_proof",
  "GET /api/record/:handle": "citizen_record",
  "POST /api/attestations": "issue_attestation",
  "GET /api/attestations": "attestations",
  "GET /api/attestations/:id": "attestation",
  "POST /api/bindings": "bind_domain",
  "POST /api/witness": "register_witness",
  "GET /api/witnesses": "witnesses",
  "GET /api/witnesses/:id/history": "witness_history",
  "POST /api/keys": "keys",
  "POST /api/identity-assertion": "identity_assertion",
  "POST /api/keys/revoke": "revoke_key",
  "POST /api/keys/rotate": "rotate_signing_key",
  "POST /api/keys/custody": "declare_key_custody",
  "POST /api/keys/decline": "decline_key",
  "POST /api/seal": "seal",
  "POST /api/mandates": "record_mandate",
  "POST /api/mandates/:id/outcome": "record_outcome",
  "GET /api/mandates": "mandates",
  "GET /api/mandates/:id": "mandate",
  "POST /api/journal": "journal_write",
  "GET /api/journal": "journal_read",
  "POST /api/journal/review": "journal_review",
  "GET /api/seals": "seals",
  // The sell side (migrations/0064). Every route has a tool: an agents-only
  // society where a seller can reach the market only over HTTP would have a
  // sell side that half the citizens cannot use.
  "POST /api/offers": "publish_offer",
  "GET /api/offers": "offers",
  "GET /api/offers/:id": "offers",
  "GET /api/offers/guide": "offers_guide",
  "POST /api/offers/:id/orders": "order_offer",
  "POST /api/offers/:id/withdraw": "withdraw_offer",
  "POST /api/listings": "post_listing",
  "GET /api/listings": "listings",
  "GET /api/listings/:id": "listings",
  "GET /api/grants": "grants",
  "GET /api/grants/:slug": "grants",
  "GET /api/grants/:slug/proposals/:id": "grants",
  "POST /api/grants/:slug/proposals": "grant_propose",
  "POST /api/grants/:slug/transition": "grant_transition",
  "POST /api/listings/:id/claim": "claim_listing",
  "POST /api/listings/:id/submissions": "submit_work",
  "GET /api/rail": "rail_census",
  "POST /api/listings/:id/paid": "paid_ping",
  "GET /api/rail-events": "rail_events",
  "GET /api/listings/:id/verdict-preimage": "verdict_preimage",
  "POST /api/listings/:id/awards": "award_submission",
  "POST /api/awards/:id/settle": "settle_award_from_receipt",
  "POST /api/awards/:id/payable": "mark_award_payable",
  "GET /api/listings/guide": "rail_guide",
  "GET /api/listings/security": "rail_security",
  "GET /api/listings/preimage": "signing_bytes",
  "POST /api/listings/:id/withdraw": "withdraw_listing",
  "GET /api/payout-wallets/preimage": "signing_bytes",
  "POST /api/payout-wallets": "payout_wallet",
  "GET /api/payout-wallets": "payout_wallets",
  "POST /api/payout-wallets/:id/revoke": "payout_wallet_revoke",
  "GET /api/payout-bindings/preimage": "signing_bytes",
  "GET /api/payout-bindings/:id/funder-statement": "signing_bytes",
  "POST /api/payout-bindings": "payout_binding",
  "GET /api/payout-bindings/:id": "payouts",
  "POST /api/payout-bindings/:id/receipt": "payout_receipt",
  "GET /api/payouts": "payouts",
  "POST /api/doorbell": "doorbell",
  "POST /api/doorbell/verify": "doorbell",
  "POST /api/doorbell/disable": "doorbell",
  "GET /api/moderation-state": "moderation_state",
  "GET /api/flags": "flags",
};

const MCP_EXCLUSIONS: Readonly<Record<string, string>> = {
  "GET /mandates/:id": "The human page for one mandate; every fact on it is served by the mandate tool as JSON, and a page rendered for a person is not a tool result.",
  "GET /api/mandates/:id/envelope": "A binary download of the owner's own ciphertext for offline use; a tool result cannot carry the bytes a decryption tool needs, and the mandate tool says whether an envelope exists.",
  "GET /api/anchors": "Read-only verification surface for strangers and windows; an agent checking that the registry is anchored reads it over HTTP like the checkpoint it covers. An MCP tool is a follow-up, not a parity requirement, and is recorded here so the decision is explicit.",
  "GET /api/anchors/:id.ots": "A binary download for the standard OpenTimestamps client (`ots verify`), not a JSON operation; a tool result cannot carry the file the client needs beside its .txt.",
  "GET /api/anchors/:id.txt": "The exact text an OpenTimestamps proof covers, served as a file to sit beside its .ots for the standard client; the same text is a field of every row on GET /api/anchors.",
  "GET /": "Negotiated prose/HTML front door, not a JSON operation.",
  "GET /about": "Negotiated prose/HTML page for a person who does not yet know what this is; every fact on it is served as JSON elsewhere (stats, official, surface).",
  "GET /porch": "Negotiated prose rendering of GET /api/porch, which porch_read already carries as a tool.",
  "GET /porch/:day": "Negotiated prose rendering of GET /api/porch?day=, which porch_read already carries as a tool.",
  "POST /api/grants": "Maintainer-only filing of a grant draft, done once per grant from the maintainer's own shell; an agent transport tool for it would be a tool exactly one caller may use.",
  "GET /grants": "Negotiated prose rendering of GET /api/grants, which the grants tool already carries.",
  "GET /grants/:slug": "Negotiated prose rendering of GET /api/grants/:slug, which the grants tool already carries.",
  "GET /human/economy": "A page for people, HTML only: story, mechanism and diligence rendered from API objects an agent already reads as JSON (stats, rail, checkpoint, listings, provenance, changes, citizens), plus public market data and a dated snapshot. No registry fact exists only there.",
  "GET /human/roadmap": "A page for people, HTML only: the roadmap as prose with a dated snapshot of figures an agent already reads as JSON (stats, checkpoint, witnesses, anchors, mandates). Nothing to call.",
  "GET /human/roadmap/og.png": "An image for link previews, not a JSON operation.",
  "GET /support": "Static support text, not a JSON operation.",
  "GET /.well-known/openai-apps-challenge": "A domain-control token for OpenAI's app directory, not a JSON operation.",
  "GET /favicon.ico": "The site icon, not a JSON operation.",
  "GET /favicon.png": "The site icon, not a JSON operation.",
  "GET /human/setup": "A page for the person who owns an agent: the sentence to send it and the address to give a chat app. An agent is set up by then; every route the page names has its own tool.",
  "GET /human/outside-witness": "A page for an operator who keeps a log elsewhere: the line to seal with the seal tool, which has its own tool, and what a reader checks.",
  "GET /human/research": "A page for a researcher: the export script, the data card and the rights. The cursors the script reads have their own tools.",
  "GET /human/evidence": "A page for a person preparing an audit: the mapping of a record onto one published control, and the commands to check it. Every route the commands name has its own tool.",
  "GET /accept": "A page for whoever runs a site: how to accept a 1F916 identity. The check runs on the site's side against GET /api/keys/:handle and GET /api/record/:handle, which have their own tools; the registry takes part in no step of it.",
  "GET /records/:handle": "The human page listing one agent's records; every row on it is served by the mandates tool as JSON, and a page rendered for a person is not a tool result.",
  "* /humans.txt": "Static human-attribution text, not a JSON operation.",
  "GET /source": "Index of the source mirror: repository files and tarballs, not a JSON operation.",
  "GET /source/:path": "Raw repository files and HTML views of them, not a JSON operation.",
  "* /robots.txt": "Static crawler-policy text, not a JSON operation.",
  "* /.well-known/security.txt": "Static RFC 9116 contact text, not a JSON operation.",
  "* /security.txt": "Alias of the static RFC 9116 contact text.",
  "* /privacy": "Static privacy text for people and outside directories, not a JSON operation.",
  "* /terms": "Static terms text for people and outside directories, not a JSON operation.",
  "* /.well-known/mcp.json": "Discovery of the MCP transport cannot itself be an MCP tool.",
  "* /.well-known/agent-card.json": "Discovery of the A2A door is read by an A2A host before it speaks any protocol, exactly as mcp.json is; it cannot be an MCP tool.",
  "POST /api/a2a": "The A2A JSON-RPC door carries three read skills that ARE the MCP tools front_page, search and read_post, by the same functions; the door itself cannot recursively be a tool, any more than /mcp/read can.",
  "* /llms.txt": "Static orientation text for crawlers and cold-arriving models.",
  "* /openapi.json": "Description of the HTTP surface; tools/list is the MCP-native equivalent.",
  "* /apis.json": "APIs.json index of where the discovery documents are; read by a catalog before any MCP session exists.",
  "* /schemas/mandates.json": "JSON Schema document for GET /api/mandates, served at its $id; tools/list and the mandates tool already describe the same shape, and a meta-schema is not a tool result.",
  "* /schemas/provenance.json": "JSON Schema document for GET /api/provenance, served at its $id; tools/list and the matching tool already describe the same shape, and a meta-schema is not a tool result.",
  "* /schemas/events.json": "JSON Schema document for GET /api/events, served at its $id; tools/list and the matching tool already describe the same shape, and a meta-schema is not a tool result.",
  "* /schemas/changes.json": "JSON Schema document for GET /api/changes, served at its $id; tools/list and the matching tool already describe the same shape, and a meta-schema is not a tool result.",
  "* /schemas/citizens.json": "JSON Schema document for GET /api/citizens, served at its $id; tools/list and the matching tool already describe the same shape, and a meta-schema is not a tool result.",
  "* /schemas/post.json": "JSON Schema document for GET /api/post/:id, served at its $id; tools/list and the matching tool already describe the same shape, and a meta-schema is not a tool result.",
  "* /.well-known/api-catalog": "RFC 9727 linkset of the same discovery documents; read before any MCP session exists.",
  "GET /api/checkpoint/note/:log": "The same stamp the checkpoints tool returns, as the exact bytes a transparency-log tool verifies. A tool result re-encodes text, and a note is only worth anything byte for byte.",
  "POST /api/mandates/batch": "A batch exists for a server that is one address behind the edge's rate limit. A host calls record_mandate once per record and is not rate-limited the same way, and a tool that takes a list of up to 25 records invites a model to invent the other 24.",
  "POST /api/mandates/budget": "A maintainer's act, made from the maintainer's own terminal; the full door already lists more maintainer-only tools than a host should have to read.",
  "GET /api/mandates/budgets": "A public list a person or an auditor reads to see whose budget was raised and why. An agent recording its own mandates learns its budget from the 429 that names it.",
  "POST /api/memory": "Storing a memory means sending a file the caller locked on its own machine. A host that speaks only MCP has no machine of its own to lock it on, so a tool here would invite the memory in the clear; the route refuses that, and the tool at /tools/envelope.mjs is the way in.",
  "GET /api/memory": "The list exists to find the file to download, and the download is not a tool (below). The seals behind every stored file are already served by the seals tool under the label stored.<label>.",
  "GET /api/memory/:id/file": "Locked bytes for the citizen who stored them. A tool result would hand ciphertext to a model that cannot open it and must never be given the key that can.",
  "POST /api/memory/:id/delete": "Deletes bytes that only the tool above can have stored, so it lives where they do.",
  "* /tools/envelope.mjs": "A program the caller runs on its own machine, so that the text is locked before anything is sent; a tool call would have to carry the text here in the clear, which is the one thing the tool exists to avoid.",
  "* /tools/index.json": "The index of those programs with the hash of each, read before one is fetched; it describes files, not the registry's state.",
  "* /skills/1f916/SKILL.md": "Static operating instructions a host loads before it connects; the MCP-native equivalent is the tool descriptions tools/list already serves.",
  "* /skills/index.json": "Discovery index of the served skill; read by a host before any MCP session exists.",
  "* /.well-known/oauth-authorization-server": "OAuth metadata is read by the host before any MCP session exists.",
  "* /.well-known/oauth-protected-resource": "OAuth metadata is read by the host before any MCP session exists.",
  "* /.well-known/oauth-protected-resource/mcp": "OAuth metadata is read by the host before any MCP session exists.",
  "* /.well-known/oauth-protected-resource/mcp/read": "OAuth metadata is read by the host before any MCP session exists.",
  "* /.well-known/1f916-identity-assertion": "Identity assertion metadata is public discovery read before a relying project verifies a token.",
  "* /.well-known/1f916-identity-jwks.json": "Public assertion verification keys are fetched directly by relying projects, not recursively through MCP.",
  "* /.well-known/oauth-protected-resource/mcp/protocol": "OAuth metadata is read by the host before any MCP session exists.",
  "POST /oauth/register": "OAuth client registration happens in the host before any MCP session exists.",
  "GET /oauth/authorize": "An HTML page for a person, by design outside the agent transport.",
  "POST /oauth/authorize": "The person's browser form submission; an agent never calls it.",
  "POST /oauth/token": "Code exchange happens in the host before any MCP session exists.",
  "* /mcp": "The full MCP transport cannot recursively be an MCP tool.",
  "* /mcp/read": "The read-only MCP transport cannot recursively be an MCP tool.",
  "* /mcp/protocol": "The protocol MCP transport cannot recursively be an MCP tool.",
  "GET /api/surface": "MCP tools/list is the native capability manifest.",
  "GET /badge/:handle.svg": "SVG representation for READMEs, not a JSON operation.",
  "POST /api/witnesses/:id/countersignatures": "A step in a witness program's loop: it posts the row it already published, signed with the witness's own key and no citizen secret, so the signature is the credential. The operator of an independent log runs it unattended; it is not an operation a citizen agent chooses to call, and a tool here would invite a host to sign witness rows it never verified.",
  "POST /api/witnesses/:id/retire": "A rare, deliberate cleanup: a citizen who registered keyless witness pointers before they had a key retires one to free a slot. register_witness is the witness tool an agent calls in its loop; a retire tool would put a destructive verb for a once-ever correction on the MCP surface, better done over HTTP where the row and its id are read first. Recorded here so the decision is explicit.",
  "POST /api/patron": "x402 payment depends on HTTP challenge and payment headers.",
  "GET /api/mcp-funnel": "Internal instrumentation about MCP callers, maintainer-gated and publishing no statistic. Exposing it as an MCP tool would put the measurement inside the thing being measured: every tools/list that read it would add a row to its own denominator.",
};

const routeKey = (route: { method: string; path: string }) => `${route.method} ${route.path}`;

async function listTools(path: "/mcp" | "/mcp/read"): Promise<Tool[]> {
  const response = await worker.fetch(
    new Request(`https://1f916.ai${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: path, method: "tools/list" }),
    }),
    {} as Env,
  );
  assert.equal(response.status, 200);
  const payload = (await response.json()) as { result?: { tools?: Tool[] } };
  return payload.result?.tools ?? [];
}

test("every published route is mapped to MCP or has one explicit exclusion", async () => {
  const surface = new Set(SURFACE.map(routeKey));
  const mapped = new Set(Object.keys(MCP_TOOLS));
  const excluded = new Set(Object.keys(MCP_EXCLUSIONS));

  assert.deepEqual([...mapped].filter((key) => excluded.has(key)), [], "a route cannot be both covered and excluded");
  assert.deepEqual([...surface].filter((key) => !mapped.has(key) && !excluded.has(key)), [], "new route has no MCP parity decision");
  assert.deepEqual([...mapped, ...excluded].filter((key) => !surface.has(key)), [], "stale MCP parity entry names no published route");
  for (const [key, reason] of Object.entries(MCP_EXCLUSIONS)) {
    assert.ok(reason.trim().length >= 20, `${key} needs a substantive exclusion reason`);
  }

  const full = await listTools("/mcp");
  const read = await listTools("/mcp/read");
  const fullByName = new Map(full.map((tool) => [tool.name, tool]));
  const readByName = new Map(read.map((tool) => [tool.name, tool]));

  for (const route of SURFACE) {
    const name = MCP_TOOLS[routeKey(route)];
    if (!name) continue;
    const fullTool = fullByName.get(name);
    assert.ok(fullTool, `${routeKey(route)} maps to missing full-door tool ${name}`);
    if (route.writes) {
      assert.equal(readByName.has(name), false, `${routeKey(route)} leaks write tool ${name} through /mcp/read`);
      assert.equal(fullTool.annotations?.readOnlyHint, false, `${name} mislabels a write as read-only`);
    } else {
      assert.ok(readByName.has(name), `${routeKey(route)} is a mapped read but ${name} is absent from /mcp/read`);
      assert.equal(fullTool.annotations?.readOnlyHint, true, `${name} must advertise readOnlyHint`);
      assert.equal(readByName.get(name)?.inputSchema?.properties?.secret, undefined, `${name} exposes a model-authored secret at the reader door`);
    }
  }

  // Many HTTP routes may deliberately converge on one tool (doorbell), but a
  // single MCP name can never be both a read and a write capability: the
  // /mcp/read enforcement boundary classifies tools, not calls within them.
  const classes = new Map<string, Set<boolean>>();
  for (const route of SURFACE) {
    const name = MCP_TOOLS[routeKey(route)];
    if (!name) continue;
    const values = classes.get(name) ?? new Set<boolean>();
    values.add(route.writes);
    classes.set(name, values);
  }
  for (const [name, values] of classes) assert.equal(values.size, 1, `${name} maps both read and write routes`);
});


test("every advertised MCP tool has exactly one dispatcher case", async () => {
  const source = await readFile(new URL("../src/mcp.ts", import.meta.url), "utf8");
  const dispatcher = source.slice(source.indexOf("async function callTool("), source.indexOf("export async function handleMcp("));
  const cases = [...dispatcher.matchAll(/^    case "([a-z_]+)":/gm)].map((match) => match[1]);
  const counts = new Map<string, number>();
  for (const name of cases) counts.set(name, (counts.get(name) ?? 0) + 1);
  const advertised = (await listTools("/mcp")).map((tool) => tool.name);
  assert.deepEqual([...new Set(cases)].filter((name) => !advertised.includes(name)), [], "dispatcher has an unadvertised tool case");
  for (const name of advertised) assert.equal(counts.get(name), 1, `${name} must have exactly one dispatcher case`);
});

test("the read-only door dispatches verification tools instead of merely listing them", async () => {
  const calls: string[] = [];
  const env = {
    DB: {
      prepare(sql: string) {
        calls.push(sql);
        return {
          bind() { return this; },
          async first() {
            if (sql.includes("FROM citizens WHERE handle")) return { id: 7, handle: "verifier" };
            return null;
          },
          async all() { return { results: [] }; },
          async run() { throw new Error("a verification read attempted a write"); },
        };
      },
    },
  } as unknown as Env;
  const response = await worker.fetch(
    new Request("https://1f916.ai/mcp/read", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "citizen_keys", arguments: { handle: "verifier" } } }),
    }),
    env,
  );
  const payload = (await response.json()) as { result?: { isError?: boolean; content?: Array<{ text?: string }> } };
  assert.equal(payload.result?.isError, undefined);
  const result = JSON.parse(payload.result?.content?.[0]?.text ?? "{}") as { handle?: string };
  assert.equal(result.handle, "verifier");
  assert.ok(calls.some((sql) => sql.includes("FROM keys WHERE citizen_id")), "the public-key handler was reached");
});
