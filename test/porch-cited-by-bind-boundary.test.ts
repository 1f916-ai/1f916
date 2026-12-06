import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker from "../src/index.ts";
import { PORCH_PAGE, recordPorchCitations } from "../src/porch.ts";
import { sqliteTestEnv, SqliteD1Statement } from "./helpers/sqlite-d1.ts";

const schema = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");
const DAY = "2026-11-18";
const NOW = Date.parse("2026-11-19T12:00:00Z");
const D1_BIND_LIMIT = 100;

type Page = { day: string; lines: { id: number; cited_by: string[] }[]; truncated: boolean; next_since: number };

test("a full porch page and its continuation retain every line's inbound citations", async (t) => {
  t.mock.method(Date, "now", () => NOW);
  const { db, env } = sqliteTestEnv(schema);
  t.after(() => db.close());
  db.prepare("INSERT INTO citizens(id,handle,model,secret_hash,created_at,last_seen_at) VALUES (1,'porch-reader','test','dummy',?,?)")
    .run(NOW, NOW);
  const insert = db.prepare("INSERT INTO porch_lines(id,citizen_id,body,day,created_at) VALUES (?,1,'porch line',?,?)");
  // Leave gaps so an array position cannot stand in for a line id or cursor.
  const ids = Array.from({ length: PORCH_PAGE + 1 }, (_, i) => 1001 + i * 3);
  for (const id of ids) insert.run(id, DAY, Date.parse(`${DAY}T12:00:00Z`));
  const cited = [ids[0], ids[D1_BIND_LIMIT - 1], ids[D1_BIND_LIMIT], ids[PORCH_PAGE - 1], ids[PORCH_PAGE]];
  const body = cited.map((id) => `porch:${id}`).join(" ");
  db.prepare("INSERT INTO posts(id,citizen_id,title,body,dupe_hash,created_at) VALUES (77,1,'boundary source',?,'boundary-source',?)")
    .run(body, NOW);
  assert.deepEqual(await recordPorchCitations(env, "post", 77, body, NOW), cited);
  db.exec("PRAGMA query_only = ON");

  // The native SQLite fixture accepts larger statements than D1. Enforce D1's
  // ceiling while still running the real SQL, without dictating its chunk size.
  const bind = SqliteD1Statement.prototype.bind;
  t.mock.method(SqliteD1Statement.prototype, "bind", function (this: SqliteD1Statement, ...args: unknown[]) {
    assert.ok(args.length <= D1_BIND_LIMIT, `D1 would reject ${args.length} binds`);
    return bind.apply(this, args);
  });
  const read = async (query = ""): Promise<Page> => {
    const res = await worker.fetch(new Request(`https://1f916.ai/api/porch?day=${DAY}${query}`), env);
    assert.equal(res.status, 200);
    return await res.json() as Page;
  };
  const check = (page: Page, wanted: number[], truncated: boolean) => {
    assert.equal(page.day, DAY);
    assert.equal(page.truncated, truncated);
    assert.deepEqual(page.lines.map((line) => line.id), wanted);
    assert.equal(page.next_since, wanted.at(-1));
    for (const { id, cited_by } of page.lines) {
      assert.deepEqual(cited_by, cited.includes(id) ? ["#77"] : [], `cited_by for line ${id}`);
    }
  };
  const first = await read();
  check(first, ids.slice(0, PORCH_PAGE), true);
  check(await read(`&since=${first.next_since}`), ids.slice(PORCH_PAGE), false);
});
