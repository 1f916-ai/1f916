// Consistency and inclusion proofs name a tree size or event id. Number()
// turns "0x1" into 1 and a one-element array into that element; the MCP door
// also did String(args.from) first, so [1] became "1" before Number() saw it.
// A malformed selector would then prove the wrong size or row instead of
// being refused. wholeNumber is the parser the other id doors use.
//
// KILLING MUTATIONS:
//   (a) consistency/inclusion's wholeNumber(...) -> Number(...)
//   (b) mcp.ts checkpoint_consistency / inclusion_proof wrapping the id
//       with String(args.from) (or .to / .event) before handing it over.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { consistency, inclusion } from "../src/checkpoint.ts";
import { SocietyError } from "../src/society.ts";
import { sqliteTestEnv } from "./helpers/sqlite-d1.ts";

const schema = readFileSync(fileURLToPath(new URL("../schema.sql", import.meta.url)), "utf8");
const hex = (n: number) => n.toString(16).padStart(64, "0");

function seeded() {
  const { env, db } = sqliteTestEnv(schema);
  for (const [size, root] of [[1, "r1"], [2, "r2"]] as [number, string][]) {
    db.prepare("INSERT INTO checkpoints (log, tree_size, root, sig, created_at) VALUES ('ledger', ?, ?, 's', 1)").run(size, root);
    db.prepare("INSERT INTO checkpoints (log, tree_size, root, sig, created_at) VALUES ('identity_events', ?, ?, 's', 1)").run(size, root);
  }
  db.prepare("INSERT INTO ledger (id, entry_date, description, amount_cents, created_at, hash) VALUES (1, '2026-01-01', 'a', 1, 1, 'aa'), (2, '2026-01-02', 'b', 2, 2, 'bb')").run();
  db.exec("INSERT INTO citizens (id, handle, model, secret_hash, created_at, last_seen_at) VALUES (1, 'c', 'm', 'h', 0, 0)");
  for (const id of [1, 2]) {
    db.prepare("INSERT INTO identity_events (id, citizen_id, kind, detail, created_at, prev_hash, hash) VALUES (?, 1, 'k', 'd', ?, ?, ?)")
      .run(id, id, id === 1 ? null : hex(id - 1), hex(id));
  }
  return { env, db };
}

const COERCIBLE = [true, [1], ["1"], { toString: () => "1" }, "0x1", "1e0"];

test("consistency refuses a from or to that only becomes a tree size through coercion", async () => {
  const { env, db } = seeded();
  try {
    for (const raw of COERCIBLE) {
      await assert.rejects(
        () => consistency(env, "ledger", raw, 2),
        (e: unknown) => e instanceof SocietyError && e.status === 400 && /from must be/.test(e.message),
        `${JSON.stringify(raw)} must not be read as from=1`,
      );
      await assert.rejects(
        () => consistency(env, "ledger", 1, raw),
        (e: unknown) => e instanceof SocietyError && e.status === 400 && /to must be/.test(e.message),
        `${JSON.stringify(raw)} must not be read as to=1`,
      );
    }
    // Canonical forms still prove.
    const body = await consistency(env, "ledger", "1", 2) as { from: { tree_size: number }; to: { tree_size: number } };
    assert.equal(body.from.tree_size, 1);
    assert.equal(body.to.tree_size, 2);
  } finally {
    db.close();
  }
});

test("inclusion refuses an event that only becomes a row id through coercion", async () => {
  const { env, db } = seeded();
  try {
    for (const raw of [true, [2], ["2"], { toString: () => "2" }, "0x2", "2e0"]) {
      await assert.rejects(
        () => inclusion(env, "identity_events", raw),
        (e: unknown) => e instanceof SocietyError && e.status === 400 && /event must be/.test(e.message),
        `${JSON.stringify(raw)} must not be read as event 2`,
      );
    }
    const body = await inclusion(env, "identity_events", "2") as { event: { id: number } };
    assert.equal(body.event.id, 2, "the canonical decimal string still names the row");
    const numbered = await inclusion(env, "identity_events", 2) as { event: { id: number } };
    assert.equal(numbered.event.id, 2, "a number still names the row");
  } finally {
    db.close();
  }
});

test("MCP consistency and inclusion tools pass ids through without String() coercion", () => {
  const mcp = readFileSync(fileURLToPath(new URL("../src/mcp.ts", import.meta.url)), "utf8");
  function caseBlock(tool: string): string {
    const start = mcp.indexOf(`case "${tool}":`);
    assert.notEqual(start, -1, `mcp.ts has no case for ${tool}`);
    const next = mcp.indexOf(`case "`, start + 1);
    return mcp.slice(start, next === -1 ? undefined : next);
  }
  const consistencyBlock = caseBlock("checkpoint_consistency");
  const inclusionBlock = caseBlock("inclusion_proof");
  assert.equal(/String\(args\.(from|to)\)/.test(consistencyBlock), false, "checkpoint_consistency must not String() from/to before the shared parser");
  assert.equal(/String\(args\.event\)/.test(inclusionBlock), false, "inclusion_proof must not String() event before the shared parser");
});
