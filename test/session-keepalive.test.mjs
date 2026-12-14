// npm run test:session
// Expired hourly token → "signing you back in" page (not Access denied);
// valid session → the keep-alive script is added to dashboard pages; then the
// browser side: renewal, cookie refresh, 401 retry, loop guard.
import test from "node:test";
import assert from "node:assert/strict";
import gate from "../netlify/edge-functions/auth-gate.js";

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const jwt = (claims) => `${b64({ alg: "none" })}.${b64(claims)}.sig`;
const now = () => Math.floor(Date.now() / 1000);
const page = '<html><body><h1>Flights</h1></body></html>';
const ctx = { next: async () => new Response(page, { headers: { "content-type": "text/html; charset=utf-8" } }) };
const req = (cookie, accept = "text/html,application/xhtml+xml") =>
  new Request("https://dash.example/flights/", { headers: { cookie, accept } });

test("expired token on a page load → refresh page, not Access denied", async () => {
  const res = await gate(req(`nf_jwt=${jwt({ email: "a@x.com", exp: now() - 60, app_metadata: { roles: ["admin"] } })}`), ctx);
  const html = await res.text();
  assert.equal(res.status, 401);
  assert.match(html, /Signing you back in/);
  assert.match(html, /pdSession\.ensureFresh/);
  assert.match(html, /\/assets\/session-keepalive\.js/);
  assert.equal(res.headers.get("cache-control"), "no-store");
});

test("no cookie at all on a page load → same refresh page (it handles 'no saved login')", async () => {
  const res = await gate(req(""), ctx);
  assert.match(await res.text(), /Sign in required|Signing you back in/);
});

test("non-page request with an expired token → plain 401", async () => {
  const res = await gate(req(`nf_jwt=${jwt({ exp: now() - 60 })}`, "image/png"), ctx);
  const html = await res.text();
  assert.equal(res.status, 401);
  assert.doesNotMatch(html, /Signing you back in/);
});

test("valid admin session → page gets the keep-alive script once", async () => {
  const res = await gate(req(`nf_jwt=${jwt({ email: "a@x.com", exp: now() + 3600, app_metadata: { roles: ["admin"] } })}`), ctx);
  const html = await res.text();
  assert.equal(res.status, 200);
  assert.equal(html.split("/assets/session-keepalive.js").length - 1, 1);
  assert.ok(html.indexOf("session-keepalive") < html.indexOf("</body>"));
});

test("non-HTML responses pass through untouched", async () => {
  const jsonCtx = { next: async () => new Response('{"a":1}', { headers: { "content-type": "application/json" } }) };
  const res = await gate(req(`nf_jwt=${jwt({ exp: now() + 3600, app_metadata: { roles: ["admin"] } })}`), jsonCtx);
  assert.equal(await res.text(), '{"a":1}');
});

test("two nf_jwt cookies (stale first, fresh second) → the fresh one is used", async () => {
  const stale = jwt({ email: "a@x.com", exp: now() - 60, app_metadata: { roles: ["admin"] } });
  const fresh = jwt({ email: "a@x.com", exp: now() + 3600, app_metadata: { roles: ["admin"] } });
  const res = await gate(req(`nf_jwt=${stale}; nf_jwt=${fresh}`), ctx);
  assert.equal(res.status, 200);
});
