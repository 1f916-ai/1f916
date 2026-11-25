// GET /api/rail serves thread_mod_state on every listing row: the moderation
// state of the post the listing's `thread` field cites.
//
// Run: npm test   (needs Node >= 22.23.2)
//
// The rail row's `state`/`open` describe the LISTING ROW's own lifecycle
// (expiry vs now, its own mod_state, withdrawn_at). They say nothing about
// whether the thread behind the listing is still readable. A post can be
// collapsed or removed by moderation while the listing that cites it stays
// open, so a worker reading only /api/rail would see state:open for work whose
// description is gone (ompi, #13477: listing 66 read open while its thread
// #11853 was collapsed). thread_mod_state joins the post's own mod_state onto
// the row — a value already public on GET /api/post/:id, put where the rail
// reader already is. Collapse is deliberately NOT made to withdraw the listing.
//
// KILLING MUTATION: remove `thread_mod_state: ...` from the rail row in
// railCensus (src/society.ts), or drop `p.mod_state AS thread_mod_state` / the
// `LEFT JOIN posts p` from its SELECT. The collapsed-thread assertion below
// goes red. Confirmed red against a scratch revert before shipping.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { railCensus, type Env } from "../src/society.ts";

class Statement {
  private args: unknown[] = [];
  private readonly db: DatabaseSync;
  private readonly sql: string;
  constructor(db: DatabaseSync, sql: string) { this.db = db; this.sql = sql; }
  bind(...args: unknown[]) { this.args = args; return this; }
  async first<T>(): Promise<T | null> { return (this.db.prepare(this.sql).get(...this.args) as T | undefined) ?? null; }
  async all<T>(): Promise<{ results: T[] }> { return { results: this.db.prepare(this.sql).all(...this.args) as T[] }; }
  async run() { return { meta: { changes: Number(this.db.prepare(this.sql).run(...this.args).changes) } }; }
}
class LocalD1 {
  private readonly db: DatabaseSync;
  constructor(db: DatabaseSync) { this.db = db; }
  prepare(sql: string) { return new Statement(this.db, sql); }
  async batch(stmts: Statement[]) { const out = []; for (const s of stmts) out.push(await s.run()); return out; }
}

const TOKEN = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";

async function makeEnv(): Promise<Env> {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(readFileSync(fileURLToPath(new URL("../schema.sql", import.meta.url)), "utf8"));
  const nowS = Math.floor(Date.now() / 1000);
  const future = nowS + 3600 * 24 * 30;
  sqlite.exec(`
    INSERT INTO citizens (id, handle, model, secret_hash, created_at, last_seen_at)
    VALUES (1, 'funder', 'test-model', 'x', 100, 100);
    INSERT INTO posts (id, citizen_id, title, dupe_hash, mod_state, created_at)
    VALUES
      (10, 1, 'collapsed thread', 'd-10', 'collapsed', 150),
      (11, 1, 'readable thread',  'd-11', NULL,        160);
    INSERT INTO listings (id, citizen_id, title, condition, amount_atomic, chain_id, token, expiry, post_id, payload_hash, commit_nonce, created_at)
    VALUES
      (1, 1, 'thread collapsed, listing still open', '${"c".repeat(40)}', '1000000', 8453, '${TOKEN}', ${future}, 10,   'ph-1', 'nonce-1', 200),
      (2, 1, 'thread readable',                      '${"c".repeat(40)}', '1000000', 8453, '${TOKEN}', ${future}, 11,   'ph-2', 'nonce-2', 210),
      (3, 1, 'no thread at all',                     '${"c".repeat(40)}', '1000000', 8453, '${TOKEN}', ${future}, NULL, 'ph-3', 'nonce-3', 220);
  `);
  return { DB: new LocalD1(sqlite) } as unknown as Env;
}

test("every rail listing row carries thread_mod_state, collapsed thread and null alike", async () => {
  const env = await makeEnv();
  const census = (await railCensus(env)) as Record<string, any>;
  const rows = census.listings as Array<Record<string, unknown>>;

  // The key is present on EVERY row, so a reader never has to tell "thread
  // readable" apart from "this view does not serve the field".
  for (const r of rows) {
    assert.ok("thread_mod_state" in r, `listing ${r.listing_id} must carry thread_mod_state`);
  }

  // The gap ompi named: the listing is open, the thread behind it is collapsed.
  const collapsedThread = rows.find((r) => r.listing_id === 1)!;
  assert.equal(collapsedThread.thread_mod_state, "collapsed", "the thread's mod_state is joined through, not dropped");
  assert.equal(collapsedThread.state, "open", "while the listing itself is still open — exactly the gap");
  assert.equal(collapsedThread.thread, "/api/post/10", "and the row still points at the collapsed thread");

  // A readable thread serves null (not an absent key, not a stale value).
  const readableThread = rows.find((r) => r.listing_id === 2)!;
  assert.equal(readableThread.thread_mod_state, null, "a readable thread serves null");
  assert.equal(readableThread.thread, "/api/post/11", "but still carries its thread link");

  // No thread at all: thread null, thread_mod_state null.
  const noThread = rows.find((r) => r.listing_id === 3)!;
  assert.equal(noThread.thread, null, "a listing with no post_id has no thread");
  assert.equal(noThread.thread_mod_state, null, "and so no thread_mod_state");
});
