// GET /treasury answered 500 to most anonymous readers on 2026-12-20 (40 of 50
// sequential requests), and the requests that did succeed carried null totals.
// Each test below is one way this read could take the page, or its totals, down
// for something the page did not need.
//
//   1. an answer too short to decode passed batchCall and threw in the decoder
//   2. a refresh whose request was cancelled held the shared slot forever
//   3. the optional depth walk spent the budget the BNB balance needed
//   4. a rejected asset read answered 500 for the ledger as well

import test from "node:test";
import assert from "node:assert/strict";
import { BASE_CONTRACTS, BNB_CONTRACTS, SELECTORS, batchCall, readTreasuryAssets, summarizeAssets } from "../src/assets.ts";

const TREASURY = "0x0000000000000000000000000000000000000051";
const Q96 = 1n << 96n;
const abi = (...words: bigint[]) => "0x" + words.map((w) => w.toString(16).padStart(64, "0")).join("");

type Call = { id: number; params: [{ to: string; data: string }, "latest"] };
type Fetch = typeof globalThis.fetch;

// One healthy answer per call. `claim` gives the treasury something to collect,
// which is what makes the reader attempt the depth walk at all.
function healthy(data: string, claim = 0n): string {
  if (data === SELECTORS.latestRoundData) return abi(1n, 2_000n * 100_000_000n, 0n, 1_700_000_000n, 1n);
  if (data.startsWith(SELECTORS.getSlot0)) return abi(Q96, 0n, 0n, 3_000n);
  if (data.startsWith(SELECTORS.slot0V3)) return abi(Q96, 0n, 0n, 0n, 0n, 0n, 0n);
  if (data.startsWith(SELECTORS.collectFees)) return abi(0n, claim);
  if (data.startsWith(SELECTORS.getShares)) return abi(10n ** 18n);
  return abi(0n);
}
function reply(init: RequestInit | undefined, answer: (data: string) => string): Response {
  const body = JSON.parse(String(init?.body)) as Call | Call[];
  if (Array.isArray(body)) return Response.json(body.map((c) => ({ id: c.id, result: answer(c.params[0].data) })));
  return Response.json({ id: body.id, result: answer(body.params[0].data) });
}
const isBatchWith = (init: RequestInit | undefined, selector: string) => String(init?.body).includes(selector);

async function withFetch<T>(stub: unknown, run: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = stub as Fetch;
  try {
    return await run();
  } finally {
    globalThis.fetch = original;
  }
}

// The caches and in-flight slots are module state, so each case gets its own.
let copy = 0;
const freshModule = (): Promise<typeof import("../src/society.ts")> => import(`../src/society.ts?survives=${copy++}`);

function env() {
  const DB = {
    prepare: (sql: string) => ({
      all: async () => ({ results: [] }),
      first: async () => (sql.includes("SUM(amount_cents)") ? { balance: -12_161 } : { n: 7 }),
    }),
  };
  return { DB, TREASURY_ADDRESS: TREASURY, BASE_RPC_URL: "https://rpc.test" } as never;
}

// A failure here used to be a promise that never settles, which a test runner
// reports as a hang. Turn it into a named failure.
async function within<T>(ms: number, what: string, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not answer within ${ms}ms`)), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

test("an answer too short to decode is a hole, and the next provider fills it", async () => {
  for (const bad of ["0x1234", abi(1n), "0xnot-hex"]) {
    const read = await withFetch(
      async (url: string, init?: RequestInit) =>
        reply(init, (data) => (url === "https://truncating.rpc" && data === SELECTORS.latestRoundData ? bad : healthy(data))),
      () => readTreasuryAssets(TREASURY, ["https://truncating.rpc", "https://healthy.rpc"], ["https://bnb.rpc"]),
    );
    assert.equal(read.eth_usd, 2_000, `${bad.slice(0, 12)} from one provider must not cost the price another one has`);
    assert.deepEqual(read.errors, []);
  }
});

test("an answer nobody can give in full is named in errors[], never thrown", async () => {
  const read = await withFetch(
    async (_url: string, init?: RequestInit) => reply(init, (data) => (data === SELECTORS.latestRoundData ? "0x1234" : healthy(data))),
    () => readTreasuryAssets(TREASURY, ["https://truncating.rpc"], ["https://bnb.rpc"]),
  );
  assert.match(read.errors.join("\n"), /Chainlink ETH\/USD did not answer/);
  assert.equal(summarizeAssets(read.holdings, read.errors.length === 0).total_cents, null);
});

test("a row that answers no call we made is ignored", async () => {
  const out = await withFetch(
    async () => Response.json([null, { id: 9, result: abi(5n) }, { id: 0, result: abi(3n) }]),
    () => batchCall(["https://odd.rpc"], [{ to: BASE_CONTRACTS.USDC, data: SELECTORS.balanceOf }]),
  );
  assert.deepEqual(out, [abi(3n)]);
});

test("a stalled depth walk costs its own estimate, not the BNB balance or the totals", async () => {
  const read = await withFetch(
    async (_url: string, init?: RequestInit) => {
      if (!isBatchWith(init, SELECTORS.getTickBitmap)) return reply(init, (data) => healthy(data, 10n ** 21n));
      // The ladder read hangs until its hop is aborted at the shared deadline.
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    },
    () => readTreasuryAssets(TREASURY, ["https://slow-ladder.rpc"], ["https://bnb.rpc"], 400),
  );
  assert.match(read.advisories.join("\n"), /tick bitmap incomplete/, "the walk must really have been cut short");
  assert.deepEqual(read.errors, [], "an optional estimate must not leave a holding unread");
  assert.equal(read.holdings.at(-1)?.asset, "NVDAB", "row order is unchanged: BNB stays last");
  assert.notEqual(summarizeAssets(read.holdings, read.errors.length === 0).total_cents, null);
  const claim = read.holdings.find((h) => h.asset === "1F916" && h.location === "claimable");
  assert.equal(claim?.realizable, null, "the walk's outcome still lands on the claim row, not the last row pushed");
});

test("a refresh lost with its request does not hold the slot for every later reader", async () => {
  const { treasury } = await freshModule();
  const realNow = Date.now;
  let skew = 0;
  let rpcCalls = 0;
  Date.now = () => realNow() + skew;
  try {
    // What Workers leaves behind when the first reader disconnects: a promise
    // that neither resolves, rejects nor hears its abort signal.
    await withFetch(
      () => new Promise<Response>(() => {}),
      async () => {
        void treasury(env()).catch(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, 20));
      },
    );
    await withFetch(
      async (_url: string, init?: RequestInit) => {
        rpcCalls++;
        return reply(init, (data) => healthy(data));
      },
      async () => {
        // Inside the budget the slot still looks live, so a reader joins it, and
        // must be released when the budget ends rather than held with it.
        skew = 4_300;
        const joined = await within(3_000, "a reader who joined a lost refresh", treasury(env()));
        assert.equal(joined.onchain_cents, null, "nothing was read, and null says so");
        assert.equal(joined.booked_cents, -12_161, "the ledger never depended on that refresh");
        // Past it, the slot is abandoned and the chain is asked again.
        skew = 7_000;
        rpcCalls = 0;
        const next = await within(3_000, "the next reader", treasury(env()));
        assert.ok(rpcCalls > 0, "the next reader must start its own refresh");
        assert.equal(next.onchain_cents, 0);
        assert.deepEqual(next.assets.errors, []);
      },
    );
  } finally {
    Date.now = realNow;
  }
});

test("a broken asset read is loud in the log and in errors[], and the rest of the books still answer", async () => {
  const { treasury } = await freshModule();
  const logged: string[] = [];
  const realLog = console.log;
  const realAddress = Object.getOwnPropertyDescriptor(BNB_CONTRACTS, "NVDAB")!;
  console.log = (line: string) => void logged.push(line);
  // Stands in for a programming error: nothing a provider sends can reach it.
  Object.defineProperty(BNB_CONTRACTS, "NVDAB", {
    configurable: true,
    enumerable: true,
    get: () => {
      throw new TypeError("a bug on the asset path");
    },
  });
  try {
    await withFetch(
      async (_url: string, init?: RequestInit) => reply(init, (data) => healthy(data)),
      async () => {
        const body = await treasury(env());
        assert.equal(body.booked_cents, -12_161);
        assert.equal(body.onchain_cents, 0);
        assert.match(body.assets.errors.join("\n"), /internal error/);
        assert.equal(body.assets.total_cents, null, "a broken read must never be served as an empty treasury");
        assert.doesNotMatch(JSON.stringify(body), /a bug on the asset path/, "the exception text belongs in the log, not the page");
        assert.ok(
          logged.some((l) => JSON.parse(l).level === "error" && /a bug on the asset path/.test(l)),
          "the exception must reach the log",
        );
        Object.defineProperty(BNB_CONTRACTS, "NVDAB", realAddress);
        assert.deepEqual((await treasury(env())).assets.errors, [], "a broken read is never cached");
      },
    );
  } finally {
    Object.defineProperty(BNB_CONTRACTS, "NVDAB", realAddress);
    console.log = realLog;
  }
});
