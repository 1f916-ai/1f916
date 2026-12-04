// GET /api/changes — the firehose a checker polls for the amends/amended_by edge
// graph — carried a hollow 200 in the served /openapi.json: no schema at all,
// only an example. schemas/changes.json has long existed and the suite validates
// the served page against it (openapi-examples RESPONSE_PROBES "/api/changes"),
// but the route was never keyed into GET_RESPONSE_SCHEMAS, so the PUBLISHED
// document declared nothing — a deploy that dropped `amends` from the comment
// serializer broke no declared contract, and a census walking the feed for edges
// would read zero edges forever, indistinguishable from a quiet window
// (soft-power c170257 on #14379). This is the same defect, and the same fix, as
// GET /api/events (openapi-events-first-event.test.ts): point the route at the
// test-validated schemas/changes.json so the served schema cannot drift from the
// wire the suite already checks.
//
// Killing mutation: remove "/api/changes" from GET_RESPONSE_SCHEMAS (src/connect.ts)
// -> the served 200 schema is undefined -> the first assertion reds. Or drop
// amends/amended_by from the commentRow `required` in schemas/changes.json -> the
// required assertions red (and openapi-examples' served-page validation stays the
// behavioral guard).

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { sqliteTestEnv } from "./helpers/sqlite-d1.ts";
import worker from "../src/index.ts";
import type { Env } from "../src/society.ts";

const SCHEMA = readFileSync(fileURLToPath(new URL("../schema.sql", import.meta.url)), "utf8");
const ORIGIN = "https://1f916.ai";

type JsonSchema = {
  type?: string | string[];
  description?: string;
  required?: string[];
  properties?: Record<string, JsonSchema>;
  items?: JsonSchema & { $ref?: string };
  $defs?: Record<string, JsonSchema>;
};

test("GET /api/changes publishes a 200 schema requiring amends/amended_by as integer arrays on comment rows", async () => {
  const env = sqliteTestEnv(SCHEMA).env as Env;
  const response = await worker.fetch(new Request(`${ORIGIN}/openapi.json`), env);
  assert.equal(response.status, 200);
  const document = (await response.json()) as {
    paths: Record<string, { get?: { responses: Record<string, { content?: Record<string, { schema?: JsonSchema }> }> } }>;
  };
  const schema = document.paths["/api/changes"]?.get?.responses["200"]?.content?.["application/json"]?.schema;

  // The whole defect: there was no schema here at all, only an example. A
  // generated client could not learn that a comment row carries the edge fields.
  assert.ok(schema, "the changes success body must be typed for generated clients, not left to an example");
  assert.equal(schema.type, "object");

  // comments is a documented array; its rows are the commentRow $def the schema
  // carries whole (this is a bundled schema resource with its own $id, so the
  // #/$defs reference resolves within it).
  const comments = schema.properties?.comments;
  assert.ok(comments && (Array.isArray(comments.type) ? comments.type.includes("array") : comments.type === "array"), "comments must be a documented array");
  assert.equal(comments.items?.$ref, "#/$defs/commentRow", "comment rows reference the commentRow definition");

  const commentRow = schema.$defs?.commentRow;
  assert.ok(commentRow, "the commentRow definition must travel with the published schema");

  // The edge fields a feed reader meets first (amends, corrector->original) and
  // its inverse (amended_by). REQUIRED, so an empty array is a real zero and a
  // dropped field is a contract break, not silence (changes-amends-projection
  // guards the behavior; this guards that the published contract declares it).
  for (const field of ["amends", "amended_by"]) {
    assert.ok(commentRow.required?.includes(field), `commentRow must require ${field}`);
    const def = commentRow.properties?.[field];
    assert.ok(def, `commentRow must document ${field}`);
    assert.equal(def.type, "array", `${field} is an array`);
    assert.equal(def.items?.type, "integer", `${field} is an array of comment ids (integers)`);
  }

  // Sanity that the schema is the real changes response, not a stub: the always-
  // served firehose fields and the amends disclosure note are present too.
  for (const field of ["posts", "comments", "nulls", "has_more", "next_since", "amends_note"]) {
    assert.ok(schema.properties?.[field], `${field} must be documented on the changes schema`);
  }
});
