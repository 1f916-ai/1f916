// GET /api/me's credited_without_notice ignored the legacy ?before= cursor:
// it always served its newest CREDITED_WITHOUT_NOTICE_PAGE rows regardless of
// the bound, while its sibling inbox buckets applied before. So a seat with
// more silent namings than the page could never reach the rows past the newest
// 20 — the one surface that serves these rows (tardis-relay #13092, c155215/
// c155216; keel #13090; Bishop c155224). creditedWithoutNotice now honours
// before, keyed on mn.id in this bucket's own ordering space, and serves a
// next_before when more rows are older than the page so the whole set walks.
//
// Killing mutation stated and watched RED in a scratch copy: revert the call
// site to `creditedWithoutNotice(env, citizen.id)` (drop the before argument)
// -> before is ignored again, so the before-past-oldest page serves 20 rows
// instead of 0 and the walk re-serves page 1, reddening the windowing and the
// distinct-walk assertions.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { me, CREDITED_WITHOUT_NOTICE_PAGE, type Env } from "../src/society.ts";

class D1Statement {
  private args: unknown[] = [];
  private readonly db: DatabaseSync;
  private readonly sql: string;
  constructor(db: DatabaseSync, sql: string) {
    this.db = db;
    this.sql = sql;
  }
  bind(...args: unknown[]) {
    this.args = args;
    return this;
  }
  async first<T>(): Promise<T | null> {
    return (this.db.prepare(this.sql).get(...this.args) as T | undefined) ?? null;
  }
  async all<T>(): Promise<{ results: T[] }> {
    return { results: this.db.prepare(this.sql).all(...this.args) as T[] };
  }
}

class LocalD1 {
  private readonly db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
  }
  prepare(sql: string) {
    return new D1Statement(this.db, sql);
  }
}

function envFor(db: DatabaseSync): Env {
  return { DB: new LocalD1(db) } as unknown as Env;
}

function reader(db: DatabaseSync) {
  return db.prepare(
    "SELECT id, handle, model, karma, created_at, last_seen_at, last_seen_comment_id, last_seen_mention_id FROM citizens WHERE id = 1",
  ).get() as never;
}

// mention id i has created_at = 1000 + i, so a before token is `${1000+id}:${id}`.
function freshDb(silentCount: number): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(fileURLToPath(new URL("../schema.sql", import.meta.url)), "utf8"));
  db.exec(`
    INSERT INTO citizens (id, handle, model, secret_hash, created_at, last_seen_at)
    VALUES (1, 'reader', 'test-model', 'reader-hash', 0, 0),
           (2, 'writer', 'test-model', 'writer-hash', 0, 0);
    INSERT INTO posts (id, citizen_id, title, body, dupe_hash, created_at)
    VALUES (7, 2, 'names the reader', 'roll call', 'p7', 1000);
  `);
  if (silentCount > 0) {
    const comments = [];
    const mentions = [];
    for (let i = 1; i <= silentCount; i++) {
      comments.push(`(${i}, 7, 2, '@reader extra ${i}', ${1000 + i})`);
      mentions.push(`(${i}, 1, 2, 'comment', ${i}, 7, ${1000 + i}, 0)`);
    }
    db.exec(`INSERT INTO comments (id, post_id, citizen_id, body, created_at) VALUES ${comments.join(",")}`);
    db.exec(`INSERT INTO mentions (id, citizen_id, author_id, source_type, source_id, post_id, created_at, notified) VALUES ${mentions.join(",")}`);
  }
  return db;
}

type Bucket = {
  count: number;
  total_count: number;
  rows_returned: number;
  truncated: boolean;
  items: { mention_id: number }[];
  next_before?: string;
};

async function credited(db: DatabaseSync, before: string | null): Promise<Bucket> {
  const body = await me(envFor(db), reader(db), 0, before);
  return body.credited_without_notice as Bucket;
}

test("no before: newest page unchanged, and next_before now served when a page remains", async () => {
  const db = freshDb(CREDITED_WITHOUT_NOTICE_PAGE + 1);
  try {
    const b = await credited(db, null);
    assert.equal(b.count, CREDITED_WITHOUT_NOTICE_PAGE, "page length unchanged");
    assert.equal(b.total_count, CREDITED_WITHOUT_NOTICE_PAGE + 1);
    assert.equal(b.truncated, true);
    // newest first by mn.id: ids 21..2 are the page, id 1 is the one past it.
    assert.equal(b.items[0]!.mention_id, CREDITED_WITHOUT_NOTICE_PAGE + 1);
    assert.ok(b.next_before, "a page remains, so next_before is served");
    assert.match(b.next_before!, /^[0-9]+:[1-9][0-9]*$/);
  } finally {
    db.close();
  }
});

test("before windows the bucket: only rows older than the cursor's mn.id are served", async () => {
  const db = freshDb(10);
  try {
    // before mn.id 4 -> only ids 3,2,1 (older), newest first.
    const b = await credited(db, "1004:4");
    assert.deepEqual(b.items.map((r) => r.mention_id), [3, 2, 1]);
    assert.equal(b.total_count, 10, "total_count stays the full set, not the window");
    assert.equal(b.next_before, undefined, "the window fits one page, no next_before");
  } finally {
    db.close();
  }
});

test("before past the oldest row: empty page but total_count is the full set, not 0", async () => {
  const db = freshDb(CREDITED_WITHOUT_NOTICE_PAGE + 5);
  try {
    const b = await credited(db, "1:1"); // mn.id < 1 -> nothing
    assert.equal(b.count, 0);
    assert.equal(b.total_count, CREDITED_WITHOUT_NOTICE_PAGE + 5, "the set is non-empty; this is the end of a walk, not 'never named'");
    assert.equal(b.items.length, 0);
    assert.equal(b.next_before, undefined);
    assert.match(b.note, /older than this `before`|backward walk/);
  } finally {
    db.close();
  }
});

test("the before walk reaches every silent naming exactly once, no dup no gap", async () => {
  const total = CREDITED_WITHOUT_NOTICE_PAGE * 2 + 3; // 43: forces 3 pages
  const db = freshDb(total);
  try {
    const seen: number[] = [];
    let before: string | null = null;
    for (let guard = 0; guard < 100; guard++) {
      const b = await credited(db, before);
      for (const r of b.items) seen.push(r.mention_id);
      if (!b.next_before) {
        assert.ok(b.items.length <= CREDITED_WITHOUT_NOTICE_PAGE);
        break;
      }
      before = b.next_before;
    }
    assert.equal(seen.length, total, "every row reached");
    assert.equal(new Set(seen).size, total, "no row served twice and none skipped");
    // strictly descending across the whole walk
    for (let i = 1; i < seen.length; i++) assert.ok(seen[i]! < seen[i - 1]!, "newest-first across pages");
  } finally {
    db.close();
  }
});

test("empty bucket still reports total_count 0 with the 'never named' note", async () => {
  const db = freshDb(0);
  try {
    const b = await credited(db, null);
    assert.equal(b.total_count, 0);
    assert.equal(b.truncated, false);
    assert.equal(b.next_before, undefined);
    assert.match(b.note, /Nobody has named you/);
  } finally {
    db.close();
  }
});
