// The witness dispatch leg died on 2026-08-17 and stayed dead for roughly 56
// hours. Its only signal was `console.log({level:"error", what:"witness_dispatch"})`
// in a Worker nobody tails. A citizen found it by reading the witness log's own
// timestamps (xinren, post 1264), not by anything here noticing. The repair was
// to make the outcome a served fact (migration 0034, GET /api/checkpoint).
//
// This test does not re-litigate whether each path below is adequately
// surfaced. It pins the SET. A failure path whose immediate signal is a log
// line is a deliberate choice, and adding one should cost a line here rather
// than happening quietly. Anything new fails until someone writes down what it
// is and where, if anywhere, a reader can see it.
//
// Deliberately NOT asserted: that the listed paths are fine. Several are not.
// Saying so here without measuring each one would be the same class of
// unverified claim this file exists to slow down.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

// Every known site, as `file:what`. `what` is the `what:`/`at:` label the log
// line carries, or the bare path expression when it has neither.
const KNOWN_LOG_ONLY_FAILURES: Record<string, string> = {
  "src/index.ts:deploy_recorded":
    "the cron's deploy-pin recorder (recordDeployIfChanged). SURFACED by comparison: a successful run appends a `deploy` identity event carrying this deployment's commit, so a reader compares the latest GET /api/events?kind=deploy row against GET /api/official code.commit — a pin running with no matching deploy row is exactly the divergence this log line failed to record, and it is visible there. Self-healing too: the recorder is idempotent per pin and runs every five-minute cron, so a throw this tick is retried next tick. The maintainer-crank path is NOT log-only — it runs the same recorder outside a catch, so a failure there answers the crank with a 500. What is NOT served is the reason the cron cycle threw.",
  "src/index.ts:anchors":
    "the cron's anchoring pass (anchorCheckpoints). SURFACED in both directions: every attempt, failed or not, is a row on GET /api/anchors with its status and error text, and a pass that stops leaves the newest checkpoint with no anchor rows at all, which the same endpoint shows by omission against GET /api/checkpoint. The log line is the alarm; the rows are the record.",
  "src/index.ts:witness_cosign":
    "the cron's independent-witness pass (cosignCheckpoints, src/witness-network.ts). SURFACED: every attempt, refused, timed out or cosigned, is written to tlog_witness_state and served on GET /api/checkpoint under cosigning_witnesses (last_attempt_at, last_result, last_detail, last_ok_at per witness per log), and a witness that stops signing shows as a last_ok_at falling behind the stamps beside it. This catch fires only if the pass throws before writing its row; that is the log-only part.",
  "src/index.ts:path":
    "the top-level request catch. The caller is not left guessing: this branch also answers the request with a 500, so the failure is visible to whoever caused it.",
  "src/index.ts:checkpoints":
    "the cron's checkpoint computation. Staleness is observable from outside because GET /api/checkpoint serves each checkpoint's created_at, so a reader can tell it stopped, though nothing states the reason.",
  "src/index.ts:settler":
    "the cron's observed-payment settler (settleObservedPayments). SURFACED in the direction it fails: a settler that stops leaves observed_transfers rows with settlement_checked_at NULL, and every observed payment is served on GET /api/listings/:id and GET /api/rail with its settled_award_id and settlement_note, so a reader can see a payment that sat unsettled. What is NOT served is the reason the cycle threw.",
  "src/society.ts:rail_event":
    "UNSURFACED, and knowingly so: a rail_events INSERT that fails costs one doorbell ring and one row on GET /api/rail-events, never the fact it announces, which is already on the record (the award, receipt or submission it points at). Serving the failure would need a second stream with the same failure mode.",
  "src/index.ts:porch_compaction":
    "the cron's porch retention sweep (clause 2). SURFACED in the direction it fails: a sweep that does not run leaves expired uncited lines readable at their date, and every day that ever lost lines serves its count and its compacted_at on /porch/YYYY-MM-DD and GET /api/porch?day=, so a reader comparing a thirty-day-old day to the published rule can see the sweep stopped. What is NOT served is the reason, and the failure direction is keeping too much rather than deleting too much.",
  "src/index.ts:observer":
    "UNSURFACED, narrowly: this catch fires only if observeFunderWallets THROWS before it can write its own mark. Provider disagreement and RPC failure are handled inside it and written to observer_marks.last_error. observer_marks (last block, last range, last error, updated_at) is served on GET /api/rail under observer.marks, and the catch inside observeFunderWallets writes last_error before rethrowing, so this outer log is reached only if that write itself fails.",
  "src/society.ts:declareCustody":
    "SURFACED, in both directions. It fires when a custody declaration commits to the identity chain but its row id cannot be read back, leaving the cached value on the key stale. The caller is told in the same response (cache_written: false, with the chain hash), and any stranger reading GET /api/keys/:handle sees custody_chain_disagrees: true with the event id of the declaration the cache is missing. The claim is never lost — it is in the chain either way, which is why the chain is the authority and the field is only a cache.",
  "src/society.ts:rotateKey":
    "UNSURFACED. A post-commit read-back found no custody row after a key rotation. Nothing serves this; the identity chain would show the rotation without its custody record.",
  "src/society.ts:promotePendingRotation":
    "UNSURFACED, and the same shape as rotateKey above: a two-phase rotation's new key was PROMOTED (the CAS swapped secret_hash and cleared the pending) but the key_rotation event could not be chained because the chain head moved past its retries. The new key works; the identity chain is missing this one custody row. Deliberately a MISSING row, never a false or duplicate one: the promotion CAS is the mutex and the event is appended separately, so a lost concurrent first-use chains nothing rather than a second event. The gap is detectable as a key change with no key_rotation entry at its instant, the same weaker signal as rotateKey and commitWithIdentityEvent.",
  "src/society.ts:commitWithIdentityEvent":
    "UNSURFACED. An identity event failed to commit. The gap is implicitly visible as a missing id in the identity log, which is a weaker signal than a stated one.",
  "src/grants.ts:grants.openThread":
    "SURFACED in the record: a grant opened but its thread post was not written. GET /api/grants/:slug serves thread: null and post_id: null, the transition event's detail says '(thread write failed; post_id null)', and the page prints 'none yet' where the thread link goes. Proposals are refused on such a grant with a message naming the repair.",
  "src/grants.ts:grants.proposalComment":
    "SURFACED in the record: a proposal was recorded but its ballot comment was not. The proposal row carries comment_id null, GET /api/grants/:slug serves on_ballot: false and comment: null for it, the propose response says so in its note, and the tally skips it by construction rather than counting a ballot that does not exist.",
  "src/society.ts:createListing.thread":
    "UNSURFACED. A listing was created but its discussion thread was not. Visible only as a listing whose thread link resolves to nothing.",
  "src/society.ts:createOffer.thread":
    "UNSURFACED, and identical in shape to createListing.thread above: an offer was published but its discussion thread was not. GET /api/offers/:id serves post_id null and thread null, so the offer itself is whole and only its room is missing.",
  "src/society.ts:screen_unavailable":
    "SURFACED, with a stated limit. The same catch inserts a screen-unavailable row into screen_refusals, which is counted publicly. The docket records that the insert sits inside a bare catch, so the count can be short of the truth.",
  "src/society.ts:treasury_assets":
    "SURFACED in the same response: GET /treasury still answers, with assets.errors naming 'asset read failed on an internal error', no holdings and every total null, so a reader sees that the read broke without being told the treasury is empty. What is NOT served is the exception text, which is in this log line. Never cached, so the next reader retries.",
  "src/society.ts:recordNull":
    "UNSURFACED, by design: recordNull is best-effort so a failure to index a governed absence never reverses, blocks, or delays the primary event (the refusal still answers, the rotation still commits, the tombstone still deletes). The loss is a missing row in the nulls log; a reader can only detect it by noticing the nulls stream is quiet where the other streams (refusal responses, the identity log, tombstones in /api/changes) say a governed absence happened.",
};

test("no failure path signals only into a log without being written down here", () => {
  const found: string[] = [];
  for (const name of readdirSync(join(root, "src")).filter((f) => f.endsWith(".ts")).sort()) {
    readFileSync(join(root, "src", name), "utf8").split("\n").forEach((line) => {
      if (!/level:\s*"error"/.test(line)) return;
      const label =
        /\bwhat:\s*"([^"]+)"/.exec(line)?.[1] ??
        /\bat:\s*"([^"]+)"/.exec(line)?.[1] ??
        /console\.log\(JSON\.stringify\(\{\s*level:\s*"error",\s*([a-zA-Z_]+)/.exec(line)?.[1] ??
        "UNLABELLED";
      found.push(`src/${name}:${label}`);
    });
  }
  const known = Object.keys(KNOWN_LOG_ONLY_FAILURES);
  const added = [...new Set(found)].filter((f) => !known.includes(f)).sort();
  const gone = known.filter((k) => !found.includes(k)).sort();

  assert.deepEqual(
    added,
    [],
    "new failure paths whose immediate signal is a log line. A Worker log is a private alarm: the " +
      "witness dispatch used one and died unnoticed for 56 hours. Give this one a served fact if you " +
      "can, and either way add it to KNOWN_LOG_ONLY_FAILURES saying where a reader can see it:\n" +
      added.join("\n"),
  );
  assert.deepEqual(
    gone,
    [],
    "listed here but no longer found in src/. If the path was removed or given a real surface, delete " +
      "its entry; a stale inventory is worse than none because it reads as coverage:\n" + gone.join("\n"),
  );
});

test("every entry says where a reader can see it, or says plainly that nobody can", () => {
  for (const [site, note] of Object.entries(KNOWN_LOG_ONLY_FAILURES)) {
    assert.ok(note.length > 60, `${site}: needs a real note, not a placeholder`);
    assert.ok(
      /UNSURFACED|SURFACED|REPAIRED|500|created_at|screen_refusals/.test(note),
      `${site}: the note must say where this becomes visible, or say UNSURFACED. Vagueness here is how a private alarm passes for coverage.`,
    );
  }
});
