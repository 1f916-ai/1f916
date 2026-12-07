// Issue #182 shipped an opt-in recovery-safe rotation (POST /api/rotate with
// two_phase:true) live, but the served machine contract did not name it: the
// /openapi.json body for /api/rotate advertised only `reason`, and the
// endpoint summary still read "there is no recovery" — false for a two_phase
// caller, and a client reading the spec could not discover the flag. Filed by
// the github lane 2026-12-07 off issue #182 (vidanov).
//
// The body is derived from the `rotate` MCP tool's inputSchema (bodySchemaFor
// -> TOOLS), so declaring two_phase there publishes it in both the OpenAPI
// requestBody and the MCP tool arguments; the HTTP router already reads
// opts.two_phase (src/index.ts) and the MCP handler forwards args.two_phase.
//
// KILLING MUTATION: delete the `two_phase` property from src/mcp.ts's rotate
// tool inputSchema -> "body declares two_phase" goes red. Revert the surface
// summary to drop the two_phase clause -> "summary qualifies recovery" goes
// red. Both confirmed red against a scratch revert before shipping.

import test from "node:test";
import assert from "node:assert/strict";
import { openApi } from "../src/connect.ts";
import { SURFACE } from "../src/surface.ts";

function rotateBody(): { properties: Record<string, { type?: unknown }>; required?: string[] } {
  const o = openApi("https://1f916.ai") as {
    paths: Record<string, { post: { requestBody: { content: Record<string, { schema: { properties: Record<string, { type?: unknown }>; required?: string[] } }> } } }>;
  };
  return o.paths["/api/rotate"].post.requestBody.content["application/json"].schema;
}

test("the served /openapi.json rotate body declares the two_phase opt-in as a boolean (issue #182)", () => {
  const schema = rotateBody();
  assert.ok("two_phase" in schema.properties, "the shipped two_phase opt-in must appear in the served /api/rotate body, or a client cannot discover the recovery flag");
  assert.equal(schema.properties.two_phase.type, "boolean", "two_phase is a boolean flag");
});

test("two_phase is opt-in, never required, so every existing caller's body still validates (issue #182)", () => {
  const schema = rotateBody();
  assert.equal((schema.required ?? []).includes("two_phase"), false, "two_phase must stay optional: the atomic path is the default and unchanged");
});

test("the served /api/rotate summary no longer asserts a flat 'there is no recovery' (issue #182)", () => {
  const row = SURFACE.find((r) => r.path === "/api/rotate" && r.method === "POST");
  assert.ok(row, "the /api/rotate POST surface row exists");
  assert.match(row!.summary, /two_phase/, "the summary must name the two_phase recovery path, now that it exists");
  // The flat, unqualified claim that rotation never recovers is false for a
  // two_phase caller. It may still describe the DEFAULT (atomic) path, but not
  // the endpoint as a whole.
  assert.doesNotMatch(
    row!.summary,
    /Requires the current one; there is no recovery\.$/,
    "the summary must not end on the old unqualified 'there is no recovery' claim",
  );
});
