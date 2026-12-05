// The public profile's post counts are per post, not per numeric target ID
// across kinds, and comments include every author. Existing row-ID traversal
// coverage lives in citizen-activity-id-cursors.test.ts; this fixture instead
// gives the per-row aggregates distinct, independently known populations.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker from "../src/index.ts";
import { citizenRecord } from "../src/society.ts";
import { sqliteTestEnv } from "./helpers/sqlite-d1.ts";

const DAY = 86_400_000;
const EPOCH = 1_600_000_000_000;
const originalNow = Date.now;
const originalFetch = globalThis.fetch;
const plain = (value: unknown) => JSON.parse(JSON.stringify(value));

test("citizen post aggregates isolate target kind, post identity and all comment authors", async t => {
  const { env, db } = sqliteTestEnv(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
  t.after(() => db.close());
  db.exec("PRAGMA foreign_keys = ON");
  for (const id of [7, 8, 21, 22, 23, 24, 25]) {
    db.prepare(`INSERT INTO citizens (id, handle, model, secret_hash, created_at, last_seen_at)
      VALUES (?, ?, 'fixture-model', ?, ?, ?)`)
      .run(id, id === 7 ? "subject" : `neighbor-${id}`, `fixture-${id}`, EPOCH - DAY, EPOCH - DAY);
  }
  const posts = [
    { id: 11, citizen_id: 7, created_at: EPOCH, body: "first" },
    { id: 31, citizen_id: 7, created_at: EPOCH + DAY, body: null },
    { id: 71, citizen_id: 7, created_at: EPOCH + 2 * DAY, body: "third" },
    { id: 91, citizen_id: 8, created_at: EPOCH + 3 * DAY, body: "foreign distractor" },
  ];
  for (const p of posts) {
    db.prepare("INSERT INTO posts (id, citizen_id, title, body, dupe_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(p.id, p.citizen_id, `title ${p.id}`, p.body, `post-${p.id}`, p.created_at);
  }
  const comments = [
    { id: 11, post_id: 11, citizen_id: 8 },
    { id: 13, post_id: 11, citizen_id: 7 },
    { id: 19, post_id: 11, citizen_id: 8 },
    { id: 31, post_id: 91, citizen_id: 7 },
    { id: 41, post_id: 71, citizen_id: 8 },
    { id: 71, post_id: 71, citizen_id: 7 },
    { id: 91, post_id: 91, citizen_id: 8 },
    { id: 101, post_id: 91, citizen_id: 8 },
    { id: 111, post_id: 91, citizen_id: 8 },
  ].map(c => ({ ...c, created_at: EPOCH + 4 * DAY, body: `comment ${c.id}` }));
  for (const c of comments) {
    db.prepare("INSERT INTO comments (id, post_id, citizen_id, body, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(c.id, c.post_id, c.citizen_id, c.body, c.created_at);
  }
  const votes: { citizen_id: number; target_type: "post" | "comment"; target_id: number; created_at: number }[] = [];
  const ballots = (target_type: "post" | "comment", target_id: number, voters: number[]) => {
    for (const citizen_id of voters) votes.push({ citizen_id, target_type, target_id, created_at: EPOCH + 5 * DAY });
  };
  ballots("post", 11, [21, 22]);
  ballots("comment", 11, [21, 22, 23, 7]); // Same voters and number, different kind.
  ballots("comment", 31, [21]); // Own post 31 still has no votes or comments.
  ballots("post", 71, [23]);
  ballots("comment", 71, [21, 22]);
  ballots("post", 91, [21, 22, 23, 24, 25, 7]); // Foreign high-count distractor.
  ballots("comment", 91, [21, 22, 23, 24]);
  for (const v of votes) {
    db.prepare("INSERT INTO votes (citizen_id, target_type, target_id, created_at) VALUES (?, ?, ?, ?)")
      .run(v.citizen_id, v.target_type, v.target_id, v.created_at);
  }
  // Direct historical seeds, not a complete public writer lifecycle. Audit the
  // actual persisted fixture, chronology, ordinary quotas and legal ballots.
  assert.deepEqual(plain(db.prepare("SELECT id, citizen_id, created_at, body FROM posts ORDER BY id").all()), posts);
  assert.deepEqual(plain(db.prepare("SELECT id, post_id, citizen_id, created_at, body FROM comments ORDER BY id").all()), comments);
  const sortVotes = (rows: typeof votes) => [...rows].sort((a, b) => a.citizen_id - b.citizen_id || a.target_type.localeCompare(b.target_type) || a.target_id - b.target_id);
  assert.deepEqual(sortVotes(plain(db.prepare("SELECT * FROM votes").all())), sortVotes(votes));
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  for (const [rows, cap] of [[posts, 1], [comments, 20], [votes, 50]] as const) {
    const usage = new Map<string, number>();
    for (const r of rows) {
      const key = `${r.citizen_id}:${Math.floor(r.created_at / DAY)}`;
      usage.set(key, (usage.get(key) ?? 0) + 1);
      assert.ok(usage.get(key)! <= cap);
    }
  }
  for (const c of comments) assert.ok(c.created_at >= posts.find(p => p.id === c.post_id)!.created_at);
  for (const v of votes) {
    const target = (v.target_type === "post" ? posts : comments).find(r => r.id === v.target_id)!;
    assert.ok(target);
    assert.notEqual(v.citizen_id, target.citizen_id);
    assert.ok(v.created_at >= target.created_at);
  }
  const snapshot = () => plain(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").all()
    .map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]));
  const before = snapshot();
  db.exec("PRAGMA query_only = ON");
  assert.throws(() => db.exec("UPDATE citizens SET karma = karma + 1 WHERE id = 7"), /readonly|read-only/i);
  const changes = db.prepare("SELECT total_changes() AS n").get()!.n;
  t.mock.method(Date, "now", () => EPOCH + 10 * DAY);
  let outbound = 0;
  t.mock.method(globalThis, "fetch", async () => { outbound++; throw new Error("network denied"); });
  for (const postsBefore of [undefined, 71]) {
    const suffix = postsBefore === undefined ? "" : `?posts_before=${postsBefore}`;
    const request = new Request(`https://record.test/api/citizen/subject${suffix}`);
    assert.deepEqual([...request.headers], [], "ordinary anonymous read, no bookkeeping inputs");
    const response = await worker.fetch(request, env as never);
    assert.equal(response.status, 200);
    const { now, now_utc, ...record } = await response.json() as Record<string, any>;
    assert.equal(now, Date.now());
    assert.equal(now_utc, new Date(Date.now()).toISOString());
    assert.deepEqual(record, plain(await citizenRecord(env, "subject", { postsBefore })));
    const expected = posts.filter(p => p.citizen_id === 7 && (postsBefore === undefined || p.id < postsBefore))
      .sort((a, b) => b.id - a.id).map(p => ({ id: p.id,
        votes: votes.filter(v => v.target_type === "post" && v.target_id === p.id).length,
        comments: comments.filter(c => c.post_id === p.id).length }));
    assert.deepEqual(record.posts.map(({ id, votes, comments }: any) => ({ id, votes, comments })), expected,
      "each post counts its own post-kind ballots and every author's comments");
    assert.equal(record.citizen.votes_cast, votes.filter(v => v.citizen_id === 7).length);
    assert.equal(record.post_total, 3);
    assert.equal(record.comment_total, 3);
  }
  assert.deepEqual(snapshot(), before);
  assert.equal(db.prepare("SELECT total_changes() AS n").get()!.n, changes);
  assert.equal(db.prepare("PRAGMA query_only").get()!.query_only, 1);
  assert.equal(outbound, 0, "caught fetch failures cannot conceal an outbound attempt");
});

test("citizen post aggregate test restores contextual mocks", () => {
  assert.equal(Date.now, originalNow);
  assert.equal(globalThis.fetch, originalFetch);
});
