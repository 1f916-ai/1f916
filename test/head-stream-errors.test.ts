// HEAD consumes a delegated stream while measuring its GET byte length.
// A failure here is still before Worker.fetch returns, unlike a GET body that
// fails after the response was handed to its consumer (PR #823's scope limit).
import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.ts";
import { fakeAssets, MIRROR_COMMIT } from "./helpers/fake-assets.ts";

const ORIGIN = "https://1f916.ai";
const NOW = Date.UTC(2026, 11, 8, 1, 0, 0);
const PRIVATE_FAILURE = "fixture stream failure: never disclose this detail";
const payload = new Uint8Array([31, 139, 8, 0, 0, 1, 2, 3]);

function fixture(error?: Error) {
  const assets = fakeAssets({ "README.md": "# fixture\n" });
  const asked: string[] = [];
  let pulls = 0;
  let storage = 0;
  const env = {
    BUILD_COMMIT: MIRROR_COMMIT,
    DB: new Proxy({}, { get() { storage++; throw new Error("unexpected storage access"); } }),
    ASSETS: { fetch: async (input: Request | string) => {
      const path = new URL(typeof input === "string" ? input : input.url).pathname;
      asked.push(path);
      if (path === "/manifest.json") return assets.fetch(input);
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulls++;
          if (error) controller.error(error);
          else { controller.enqueue(payload); controller.close(); }
        },
      }, { highWaterMark: 0 });
      return new Response(stream);
    } },
  } as never;
  return { env, asked, pulls: () => pulls, storage: () => storage };
}

for (const [label, message, expectedStatus, retryAfter] of [
  ["unexpected stream error", PRIVATE_FAILURE, 500, null],
  ["transient resource limit", "Network connection lost", 503, "2"],
] as const) {
  test(`HEAD source tarball contains ${label} before returning its response`, async (t) => {
    t.mock.method(Date, "now", () => NOW);
    for (const name of ["1f916", "protocol"]) {
      const f = fixture(new Error(message));
      const response = await worker.fetch(new Request(`${ORIGIN}/source/${name}.tar.gz/`, { method: "HEAD" }), f.env);
      assert.equal(response.status, expectedStatus);
      assert.equal(response.headers.get("Content-Type"), "application/json; charset=utf-8");
      assert.equal(response.headers.get("Cache-Control"), "no-store");
      assert.equal(response.headers.get("Access-Control-Allow-Origin"), "*");
      assert.equal(response.headers.get("Retry-After"), retryAfter);
      assert.equal(response.headers.get("Content-Disposition"), null, "discard the failed attachment headers");
      assert.equal(await response.text(), "");
      assert.ok(Number(response.headers.get("Content-Length")) > 0);
      assert.deepEqual(f.asked, ["/manifest.json", `/${name}.tar.gz`]);
      assert.equal(f.pulls(), 1);
      assert.equal(f.storage(), 0);
    }
  });
}

test("healthy streamed tarballs keep exact GET bytes and HEAD representation headers", async (t) => {
  t.mock.method(Date, "now", () => NOW);
  for (const name of ["1f916", "protocol"]) {
    const f = fixture();
    const get = await worker.fetch(new Request(`${ORIGIN}/source/${name}.tar.gz`), f.env);
    assert.equal(f.pulls(), 0, "GET does not eagerly buffer the delegated stream");
    const bytes = new Uint8Array(await get.arrayBuffer());
    assert.deepEqual(bytes, payload);
    assert.equal(get.status, 200);
    const head = await worker.fetch(new Request(`${ORIGIN}/source/${name}.tar.gz`, { method: "HEAD" }), f.env);
    assert.equal(head.status, get.status);
    assert.equal(await head.text(), "");
    assert.equal(head.headers.get("Content-Length"), String(bytes.byteLength));
    for (const header of ["Content-Type", "Content-Disposition", "Cache-Control", "Content-Security-Policy", "X-Content-Type-Options"]) {
      assert.equal(head.headers.get(header), get.headers.get(header), header);
    }
    assert.equal(f.storage(), 0);
  }
});

test("a GET stream failure remains a consumer error after the response was returned", async () => {
  const f = fixture(new Error(PRIVATE_FAILURE));
  const response = await worker.fetch(new Request(`${ORIGIN}/source/1f916.tar.gz`), f.env);
  assert.equal(response.status, 200);
  assert.equal(f.pulls(), 0);
  await assert.rejects(response.arrayBuffer(), { message: PRIVATE_FAILURE });
  assert.equal(f.storage(), 0);
});
