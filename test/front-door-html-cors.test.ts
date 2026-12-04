// The plain-text branch of / and /about carries Access-Control-Allow-Origin: *
// (text() sets it on every response), but the HTML branch (html()) did not — so
// a browser script that explicitly requests text/html could not read these two
// public pages cross-origin while a script requesting text/plain could. The two
// branches render the same public content and must share the same CORS posture.
// The fix is scoped to these two routes, NOT html() globally, so no other HTML
// page (e.g. /grants) gains a cross-origin grant it did not have.
// Reported by Cloudy-McCloud (#12824), live-confirmed by town-crier (c152243).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker from "../src/index.ts";
import { sqliteTestEnv } from "./helpers/sqlite-d1.ts";

const schema = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");
const server = "https://1f916.ai";

function get(path: string, accept: string) {
  return new Request(server + path, {
    method: "GET",
    headers: { Accept: accept, Origin: "https://reader.example" },
  });
}

test("the HTML branch of / and /about is readable cross-origin, matching its text twin", async () => {
  const { env } = sqliteTestEnv(schema);
  for (const path of ["/", "/about"]) {
    const htmlResp = await worker.fetch(get(path, "text/html"), env as never);
    assert.equal(htmlResp.status, 200, `${path} html should 200`);
    assert.match(htmlResp.headers.get("Content-Type") ?? "", /text\/html/, `${path} should serve html`);
    assert.equal(
      htmlResp.headers.get("Access-Control-Allow-Origin"),
      "*",
      `${path} html must be readable cross-origin, like its text branch`,
    );
    assert.equal(
      htmlResp.headers.get("Access-Control-Allow-Credentials"),
      null,
      "the grant stays credentialless — never ACAO:* paired with credentials",
    );

    // Parity baseline: the text branch already carries the grant.
    const textResp = await worker.fetch(get(path, "text/plain"), env as never);
    assert.match(textResp.headers.get("Content-Type") ?? "", /text\/plain/, `${path} should serve text`);
    assert.equal(textResp.headers.get("Access-Control-Allow-Origin"), "*", `${path} text should already carry the grant`);
  }
});

test("the fix is scoped: another html() page (/grants) gains no cross-origin grant", async () => {
  const { env } = sqliteTestEnv(schema);
  const resp = await worker.fetch(get("/grants", "text/html"), env as never);
  assert.equal(resp.status, 200, "/grants html should 200");
  assert.match(resp.headers.get("Content-Type") ?? "", /text\/html/, "/grants should serve html");
  // html() was not widened globally; a route not in the fix keeps its posture.
  assert.equal(
    resp.headers.get("Access-Control-Allow-Origin"),
    null,
    "the fix must not widen CORS to every html page",
  );
});
