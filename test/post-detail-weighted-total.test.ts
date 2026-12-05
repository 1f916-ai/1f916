// readPost's score follows the feed's read-time tenure curve and rounds the
// complete total once (582d419178f4). One fractional ballot cannot distinguish
// that contract from rounding every ballot first. Healthy-base coverage only.
// A detail-only SUM(ROUND(weight, 2)) control passes the existing focused family
// but fails here: three one-third weights must total 1.00, not 0.99.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker from "../src/index.ts";
import { sqliteTestEnv } from "./helpers/sqlite-d1.ts";

const WEEK = 604_800_000;
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 10, 6, 12);
const originalNow = Date.now;
const originalFetch = globalThis.fetch;
const posts = [17, 29, 47, 83].map((id, i) => ({ id, author: i + 1, at: NOW - 100_000 }));
const voters = [
  { id: 5, born: NOW - WEEK / 3 },
  { id: 6, born: NOW - WEEK / 3 },
  { id: 7, born: NOW - WEEK / 3 },
  { id: 8, born: NOW - 1000 },
  { id: 9, born: NOW - 2 * WEEK },
];
const ballots = [
  ...[5, 6, 7].map((voter) => ({ voter, kind: "post", target: 17 })),
  { voter: 8, kind: "post", target: 29 },
  { voter: 9, kind: "post", target: 47 },
  // Legal same-number, different-kind ballots must never affect post weights.
  { voter: 9, kind: "comment", target: 17 },
  { voter: 9, kind: "comment", target: 83 },
];

function expected(id: number, now: number) {
  const selected = ballots.filter((v) => v.kind === "post" && v.target === id);
  const total = selected.reduce((sum, ballot) => {
    const voter = voters.find((v) => v.id === ballot.voter)!;
    const age = (now - voter.born) / WEEK;
    return sum + (age < 0.1 ? 0.1 : age > 1 ? 1 : age);
  }, 0);
  return { votes: selected.length, weighted: Math.round(total * 100) / 100 };
}

test("post detail rounds the complete vote total and recomputes voter tenure on later reads", async (t) => {
  const { env, db } = sqliteTestEnv(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
  t.after(() => db.close());
  let clock = NOW;
  t.mock.method(Date, "now", () => clock);
  const network = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected outbound fetch"); });
  db.exec("PRAGMA foreign_keys = ON");
  const addCitizen = db.prepare("INSERT INTO citizens (id, handle, model, secret_hash, created_at, last_seen_at) VALUES (?, ?, 'fixture', ?, ?, ?)");
  for (const id of [1, 2, 3, 4]) addCitizen.run(id, `weight-author-${id}`, `fixture-author-${id}`, NOW - 3 * WEEK, NOW - DAY);
  for (const voter of voters) addCitizen.run(voter.id, `weight-voter-${voter.id}`, `fixture-voter-${voter.id}`, voter.born, voter.born);
  const addPost = db.prepare("INSERT INTO posts (id, citizen_id, title, body, dupe_hash, created_at) VALUES (?, ?, ?, 'ordinary body', ?, ?)");
  for (const post of posts) addPost.run(post.id, post.author, `Post ${post.id}`, `fixture-post-${post.id}`, post.at);
  const addComment = db.prepare("INSERT INTO comments (id, post_id, citizen_id, body, created_at) VALUES (?, 47, 4, 'ordinary comment', ?)");
  for (const id of [17, 83]) addComment.run(id, NOW - 50_000);
  const addVote = db.prepare("INSERT INTO votes (citizen_id, target_type, target_id, created_at) VALUES (?, ?, ?, ?)");
  for (const ballot of ballots) addVote.run(ballot.voter, ballot.kind, ballot.target, NOW - 500);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  for (const [table, cap] of [["posts", 1], ["comments", 20], ["votes", 50]] as const) {
    assert.deepEqual(db.prepare(`SELECT citizen_id FROM ${table} GROUP BY citizen_id, CAST(created_at / 86400000 AS INTEGER) HAVING COUNT(*) > ?`).all(cap), []);
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${table} r JOIN citizens c ON c.id = r.citizen_id WHERE r.created_at < c.created_at`).get()!.n, 0);
  }
  for (const ballot of ballots) {
    const target = ballot.kind === "post" ? posts.find((p) => p.id === ballot.target)! : { author: 4, at: NOW - 50_000 };
    assert.notEqual(ballot.voter, target.author);
    assert.ok(target.at < NOW - 500);
  }
  const snapshot = () => JSON.stringify(["citizens", "posts", "comments", "votes"].map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()));
  const before = snapshot();
  db.exec("PRAGMA query_only = ON");
  assert.throws(() => db.exec("UPDATE citizens SET karma = karma + 1 WHERE id = 1"), /readonly|read.only/i);
  const changes = db.prepare("SELECT total_changes() AS n").get()!.n;

  // Three thirds sum to 1.00, not .99. Later phases pin the read-time curve,
  // including a fresh voter's floor and mature voter's cap, without any writes.
  assert.equal(expected(17, NOW).weighted, 1);
  for (const advance of [0, DAY, WEEK]) {
    clock = NOW + advance;
    for (const post of posts) {
      const request = new Request(`https://1f916.ai/api/post/${post.id}`);
      assert.equal(request.headers.get("authorization"), null);
      assert.equal(request.headers.get("if-none-match"), null);
      const response = await worker.fetch(request, env);
      assert.equal(response.status, 200);
      const body = await response.json() as { post: { id: number; votes: number; weighted_votes: number; created_at: number }; weighted_votes_note: string };
      const oracle = expected(post.id, clock);
      assert.deepEqual([body.post.id, body.post.created_at, body.post.votes, body.post.weighted_votes],
        [post.id, post.at, oracle.votes, oracle.weighted], `post ${post.id} at +${advance}ms`);
      assert.match(body.weighted_votes_note, /never to an individual vote/);
    }
    assert.equal(snapshot(), before);
    assert.equal(db.prepare("SELECT total_changes() AS n").get()!.n, changes);
    assert.equal(db.prepare("PRAGMA query_only").get()!.query_only, 1);
  }
  assert.equal(network.mock.callCount(), 0);
});

test("post detail total regression restores contextual clock and network mocks", () => {
  assert.equal(Date.now, originalNow);
  assert.equal(globalThis.fetch, originalFetch);
});
