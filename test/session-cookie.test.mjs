// node --test test/session-cookie.test.mjs
// /api/session-cookie: sets nf_jwt (HttpOnly) only for a token Identity accepts; DELETE clears it.
import test from "node:test";
import assert from "node:assert/strict";

process.env.URL = "https://dash.example";
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const now = () => Math.floor(Date.now() / 1000);
const tok = (exp) => `${b64({ alg: "HS256" })}.${b64({ email: "a@x.com", exp })}.sig`;
let identityOk = true;
globalThis.fetch = async (url) => {
  assert.match(String(url), /\/\.netlify\/identity\/user$/);
  return { ok: identityOk, json: async () => ({ email: "a@x.com", app_metadata: { roles: ["admin"] } }) };
};
const { default: handler } = await import("../netlify/functions/session-cookie.mjs");
const post = (auth) => handler(new Request("https://dash.example/api/session-cookie", { method: "POST", headers: auth ? { authorization: auth } : {} }));

test("valid token → 200 and an HttpOnly nf_jwt cookie lasting until the token expires", async () => {
  identityOk = true;
  const t = tok(now() + 1800);
  const res = await post("Bearer " + t);
  assert.equal(res.status, 200);
  const c = res.headers.get("set-cookie");
  assert.ok(c.startsWith(`nf_jwt=${t};`));
  assert.match(c, /HttpOnly/);
  assert.match(c, /Secure/);
  const age = Number(/Max-Age=(\d+)/.exec(c)[1]);
  assert.ok(age > 1790 && age <= 1800);
});

test("token Identity refuses (forged/revoked) → 401, no cookie", async () => {
  identityOk = false;
  const res = await post("Bearer " + tok(now() + 1700));   // a different token: verifiedUser caches by token
  assert.equal(res.status, 401);
  assert.equal(res.headers.get("set-cookie"), null);
  identityOk = true;
});

test("expired token → 401 without asking Identity", async () => {
  const res = await post("Bearer " + tok(now() - 5));
  assert.equal(res.status, 401);
  assert.equal(res.headers.get("set-cookie"), null);
});

test("no token, or junk in the header → 400", async () => {
  assert.equal((await post()).status, 400);
  assert.equal((await post("Bearer a.b.c; Path=/evil")).status, 400);
});

test("DELETE clears the cookie; GET is refused", async () => {
  const del = await handler(new Request("https://dash.example/api/session-cookie", { method: "DELETE" }));
  assert.equal(del.status, 200);
  assert.match(del.headers.get("set-cookie"), /^nf_jwt=; .*Max-Age=0.*HttpOnly/);
  const get = await handler(new Request("https://dash.example/api/session-cookie"));
  assert.equal(get.status, 405);
});
