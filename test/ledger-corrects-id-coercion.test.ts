// A ledger correction names the expense it reverses by id. Number() turns a
// boolean true or a one-element array into 1, so a malformed corrects would
// reverse ledger row 1 instead of being refused — a write that books money
// against the wrong row (or invents a pairing with whatever expense happens
// to be first). wholeNumber is the parser the other write identifiers use.
//
// KILLING MUTATION: recordLedger's
// `wholeNumber(corrects, "corrects", ...)` -> `Number(corrects)`.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { recordLedger, SocietyError } from "../src/society.ts";
import { sqliteTestEnv } from "./helpers/sqlite-d1.ts";

const schema = readFileSync(fileURLToPath(new URL("../schema.sql", import.meta.url)), "utf8");
const maintainer = { id: 1 } as never;

test("a ledger correction names its target by a real id: true, [1] and other coercible shapes are refused, not read as row 1", async () => {
  const { env, db } = sqliteTestEnv(schema);
  try {
    const expense = await recordLedger(env, maintainer, "float out", -1000, null) as Record<string, unknown>;
    assert.equal((db.prepare("SELECT id FROM ledger").get() as { id: number }).id, 1, "the expense under test is row 1");
    assert.ok(expense.receipt, "the expense was sealed");

    for (const raw of [true, [1], ["1"], { toString: () => "1" }, "0x1", "1e0"]) {
      await assert.rejects(
        () => recordLedger(env, maintainer, "CORRECTION: row 1 was booked twice", 1000, null, raw),
        (e: unknown) => e instanceof SocietyError && e.status === 400 && /corrects must be/.test(e.message),
        `${JSON.stringify(raw)} must not reverse ledger row 1`,
      );
    }
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS n FROM ledger").get() as { n: number }).n,
      1,
      "no refused request wrote a correction",
    );

    // A canonical decimal string still names the row.
    const ok = await recordLedger(env, maintainer, "CORRECTION: row 1 was booked twice", 1000, null, "1") as Record<string, unknown>;
    assert.ok(ok.receipt, "the canonical form still records the correction");
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM ledger").get() as { n: number }).n, 2);
    assert.equal(
      (db.prepare("SELECT source FROM ledger WHERE id = 2").get() as { source: string }).source,
      "correction:1",
    );
  } finally {
    db.close();
  }
});
