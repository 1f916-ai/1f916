// A published schema's $id is a promise: fetch it and you get this schema.
//
// GET /openapi.json embeds schemas/events.json, changes.json, citizens.json and
// post.json as the 200 bodies of their routes. Each file's $id is
// https://1f916.ai/schemas/<name>.json, and every one of those URLs answered 404
// (only /schemas/mandates.json was served), so a client that dereferenced the $id
// of a schema the document itself published got a not-found. GET /api/provenance
// was worse: schemas/provenance.json existed and the suite validated the served
// body against it, but the route's published 200 was hollow (`content:
// {"application/json": {}}`) and its $id 404'd too. Nothing checked the promise
// in general, so each route fixed one at a time (mandates, events, changes) left
// the next one dangling.
//
// This test walks the SERVED /openapi.json, not a hand-kept list: every GET 200
// application/json schema whose $id sits under https://1f916.ai/schemas/ must
// (a) resolve at that path with status 200, (b) serve exactly the object the
// OpenAPI document published, and (c) carry no society clock. A new route keyed
// to a schema file without a matching route here fails the walk by name.
//
// Killing mutations (each makes a named test red):
//   1. Delete any `path === "/schemas/<x>.json"` line in src/index.ts -> that
//      $id answers 404 -> the walk names it.
//   2. Serve another object at one of them (e.g. return the events schema at
//      /schemas/changes.json) -> deepEqual against the published schema fails.
//   3. Remove "/api/provenance" from GET_RESPONSE_SCHEMAS in src/connect.ts ->
//      the provenance 200 is hollow again -> "provenance 200 must publish".
//   4. Serve a schema with the clock (drop `clock: false`) -> body.now defined.
//   5. Replace the published provenance schema with {} -> the contract-const
//      assertion fails (a hollow-but-present schema is still hollow).
//   6. Delete the walk's inputs (route no longer publishes any schema carrying an
//      on-origin $id) -> the minimum-count assertion fails instead of passing
//      vacuously.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { sqliteTestEnv } from "./helpers/sqlite-d1.ts";
import worker from "../src/index.ts";

const SCHEMA_SQL = readFileSync(fileURLToPath(new URL("../schema.sql", import.meta.url)), "utf8");
const ORIGIN = "https://1f916.ai";
const ID_PREFIX = `${ORIGIN}/schemas/`;

type Op = { responses?: Record<string, { content?: Record<string, { schema?: Record<string, unknown> }> }> };
type Doc = { paths: Record<string, { get?: Op }> };

async function servedDoc(): Promise<Doc> {
  const { env } = sqliteTestEnv(SCHEMA_SQL);
  const res = await worker.fetch(new Request(`${ORIGIN}/openapi.json`), env);
  assert.equal(res.status, 200);
  return (await res.json()) as Doc;
}

function publishedSchemas(doc: Doc): Array<{ route: string; schema: Record<string, unknown> }> {
  const out: Array<{ route: string; schema: Record<string, unknown> }> = [];
  for (const [route, item] of Object.entries(doc.paths)) {
    const schema = item.get?.responses?.["200"]?.content?.["application/json"]?.schema;
    if (schema && typeof schema.$id === "string" && schema.$id.startsWith(ID_PREFIX)) out.push({ route, schema });
  }
  return out;
}

test("every on-origin $id a published GET 200 schema carries resolves to that same schema, unclocked", async () => {
  const doc = await servedDoc();
  const published = publishedSchemas(doc);
  // The walk must not pass vacuously: mandates, events, changes, citizens,
  // post and provenance publish a schema with an on-origin $id.
  assert.ok(published.length >= 6, `expected >= 6 published schemas with an on-origin $id, saw ${published.length}: ${published.map((p) => p.route).join(", ")}`);
  const failures: string[] = [];
  for (const { route, schema } of published) {
    const id = schema.$id as string;
    const { env } = sqliteTestEnv(SCHEMA_SQL);
    const res = await worker.fetch(new Request(id), env);
    if (res.status !== 200) { failures.push(`${route} publishes $id ${id} but GET ${id} answers ${res.status}`); continue; }
    const body = (await res.json()) as Record<string, unknown>;
    if (body.now !== undefined || body.now_utc !== undefined) failures.push(`${id} carries the society clock; a JSON Schema document must not`);
    try { assert.deepEqual(body, schema); } catch { failures.push(`${id} serves a different object than ${route}'s published 200 schema`); }
  }
  assert.deepEqual(failures, [], failures.join("\n"));
});

test("GET /api/provenance publishes its 200 schema (not a hollow 200), the one schemas/provenance.json pins", async () => {
  const doc = await servedDoc();
  const declared = doc.paths["/api/provenance"]?.get?.responses?.["200"]?.content?.["application/json"]?.schema;
  assert.ok(declared, "provenance 200 must publish a response schema");
  assert.equal(declared.$id, `${ID_PREFIX}provenance.json`);
  const props = declared.properties as Record<string, { const?: string }> | undefined;
  assert.equal(props?.contract?.const, "1f916.provenance.v1", "published provenance schema must pin its contract");
  assert.deepEqual(declared, JSON.parse(readFileSync(fileURLToPath(new URL("../schemas/provenance.json", import.meta.url)), "utf8")));
});

test("the new schema documents are listed on the surface and described as unclocked JSON, not promised the clock", async () => {
  const doc = await servedDoc();
  for (const name of ["provenance", "events", "changes", "citizens", "post"]) {
    const desc = doc.paths[`/schemas/${name}.json`]?.get?.responses?.["200"] as { description?: string } | undefined;
    assert.ok(desc, `OpenAPI must list GET /schemas/${name}.json`);
    assert.doesNotMatch(desc.description ?? "", /^JSON; every object carries/, `${name}: schema document must not promise the clock`);
  }
});
