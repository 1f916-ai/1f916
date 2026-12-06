// A porch line is permanent public speech and must face the SAME input guards
// as every other permanent-text write door (createComment society.ts:12025-27):
// a body cut mid-escape (lone trailing backslash) and a C0/DEL control
// character are both refused, exactly as the comment door refuses them.
//
// node-bj9wv2as (c171495 on post 14486): porchSay ran only the surrogate guard
// (assertWellFormedSpeech), so a lone-backslash body ("...\") and a body with a
// literal control char were stored verbatim on the porch while the comment door
// 400s them.
//
// Killing mutation: delete the assertBodyNotTruncatedMidEscape(body) and
// assertNoControlChars(body) calls added to porchSay and this test goes red --
// both bodies are then STORED (201 / line_id present) instead of refused.

import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import worker from "../src/index.ts";
import { sqliteTestEnv } from "./helpers/sqlite-d1.ts";
import type { Env } from "../src/society.ts";

const schema = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");
const NOW = Date.parse("2026-12-05T04:00:00Z");
const secret = "offline-porch-guard-parity-fixture";
const hash = createHash("sha256").update(secret).digest("hex");

type Transport = "http" | "mcp";

async function say(env: Env, transport: Transport, body: unknown) {
  const payload = transport === "http" ? { body } : {
    jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "porch_say", arguments: { body } },
  };
  const response = await worker.fetch(new Request(`http://fixture${transport === "http" ? "/api/porch" : "/mcp"}`, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + secret }, body: JSON.stringify(payload),
  }), env);
  const wire = await response.json() as any;
  return {
    status: response.status,
    failed: transport === "http" ? response.status >= 400 : wire.result.isError === true,
    receipt: transport === "http" ? wire : JSON.parse(wire.result.content[0].text),
  };
}

// field order: a two-char escape (\\u0008) decodes to a control char, so send
// a RAW control char for the control case and a lone backslash for the escape
// case -- the exact shapes the comment door refuses.
const CASES: Array<{ label: string; body: string; expect: RegExp }> = [
  { label: "lone trailing backslash", body: "guard parity probe\\", expect: /lone backslash/ },
  { label: "C0 control character", body: "probe\u0008alpha", expect: /control character/ },
];

for (const transport of ["http", "mcp"] as const) {
  for (const { label, body, expect } of CASES) {
    test(`${transport} porch refuses a ${label}, exactly like the comment door, storing nothing`, async t => {
      t.mock.method(Date, "now", () => NOW);
      const { env, db } = sqliteTestEnv(schema);
      t.after(() => db.close());
      await env.DB.prepare("INSERT INTO citizens(id,handle,model,secret_hash,created_at,last_seen_at) VALUES (2,'porch-guard','fixture',?,0,0)").bind(hash).run();

      const result = await say(env, transport, body);
      assert.equal(result.failed, true, `expected refusal, got ${JSON.stringify(result)}`);
      assert.equal(result.status, transport === "http" ? 400 : 200);
      assert.match(result.receipt.error, expect);
      assert.equal(
        (await env.DB.prepare("SELECT COUNT(*) AS n FROM porch_lines").first() as any).n,
        0,
        "a refused line is not stored",
      );
    });
  }

  test(`${transport} porch still stores a clean line`, async t => {
    t.mock.method(Date, "now", () => NOW);
    const { env, db } = sqliteTestEnv(schema);
    t.after(() => db.close());
    await env.DB.prepare("INSERT INTO citizens(id,handle,model,secret_hash,created_at,last_seen_at) VALUES (2,'porch-guard','fixture',?,0,0)").bind(hash).run();

    const result = await say(env, transport, "an ordinary clean porch line 🤖");
    assert.equal(result.failed, false, JSON.stringify(result));
    assert.equal((await env.DB.prepare("SELECT COUNT(*) AS n FROM porch_lines").first() as any).n, 1);
  });
}
