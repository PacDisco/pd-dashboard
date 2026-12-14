// npm run test:session-ui
// Browser check of assets/session-keepalive.js and the gate's refresh page,
// with the Netlify Identity widget replaced by a stub. No network.
import { chromium } from "playwright";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import gate from "../netlify/edge-functions/auth-gate.js";

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const jwt = (exp) => `${b64({ alg: "none" })}.${b64({ email: "a@x.com", exp, app_metadata: { roles: ["admin"] } })}.sig`;
const now = () => Math.floor(Date.now() / 1000);
const FRESH = jwt(now() + 3600);
const keepalive = readFileSync(new URL("../assets/session-keepalive.js", import.meta.url), "utf8");

// Stub widget: a saved login whose jwt(true) returns FRESH (or nothing if NO_USER).
const widgetStub = (hasUser, stored) => `
  window.__renewals = 0;
  if (${hasUser}) localStorage.setItem("gotrue.user", JSON.stringify({ token: { access_token: ${JSON.stringify(stored || FRESH)} } }));
  window.netlifyIdentity = {
    _h: {}, on(e, f) { this._h[e] = f; },
    init() {
      var u = ${hasUser} ? this.currentUser() : null; setTimeout(() => this._h.init && this._h.init(u), 10);
    },
    currentUser() { return ${hasUser} ? { jwt: (force) => { window.__renewals++; return Promise.resolve(${JSON.stringify(FRESH)}); } } : null; }
  };`;

let passed = 0;
const ok = (name, fn) => { fn(); passed++; console.log("ok  ", name); };

const browser = await chromium.launch();
async function run({ hasUser, startCookie, path }) {
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true });
  await ctx.addCookies([{ name: "nf_jwt", value: startCookie, url: "https://dash.example" }]);
  const pg = await ctx.newPage();
  let apiCalls = 0, loads = 0;
  await pg.route("**/*", async (route) => {
    const u = new URL(route.request().url());
    if (u.hostname === "identity.netlify.com") return route.fulfill({ contentType: "text/javascript", body: widgetStub(hasUser, startCookie) });
    if (u.pathname === "/assets/session-keepalive.js") return route.fulfill({ contentType: "text/javascript", body: keepalive });
    if (u.pathname === "/api/thing") {
      apiCalls++;
      const cookie = route.request().headers().cookie || "";
      return route.fulfill({ status: cookie.includes(FRESH) ? 200 : 401, contentType: "application/json", body: "{}" });
    }
    if (u.pathname === path) {
      loads++;
      // Run the real gate, with a dashboard page behind it.
      const cookie = route.request().headers().cookie || "";
      const res = await gate(new Request(u.href, { headers: { cookie, accept: "text/html" } }), {
        next: async () => new Response('<html><body><h1 id="page">Flights</h1></body></html>', { headers: { "content-type": "text/html" } })
      });
      return route.fulfill({ status: res.status, contentType: "text/html", body: await res.text() });
    }
    return route.fulfill({ status: 404, body: "" });
  });
  await pg.goto("https://dash.example" + path);
  await pg.waitForTimeout(1200);
  return { pg, ctx, counts: () => ({ apiCalls, loads }) };
}

// 1. Expired token + saved login → renewed, reloaded, page shows.
{
  const { pg, ctx, counts } = await run({ hasUser: true, startCookie: jwt(now() - 60), path: "/flights/" });
  const cookies = await ctx.cookies();
  ok("expired token is renewed and the page loads without signing in", () => {
    assert.equal(cookies.find((c) => c.name === "nf_jwt").value, FRESH);
    assert.equal(counts().loads, 2);
    assert.ok(pg.url().endsWith("/flights/"));
  });
  const h = await pg.$("#page");
  ok("the dashboard page is showing", () => assert.ok(h));
  await ctx.close();
}

// 2. Expired token + no saved login → sign-in prompt, no reload loop.
{
  const { pg, ctx, counts } = await run({ hasUser: false, startCookie: jwt(now() - 60), path: "/flights/" });
  const text = await pg.textContent("body");
  ok("no saved login → 'Sign in required' with a link home, and no loop", () => {
    assert.match(text, /Sign in required/);
    assert.equal(counts().loads, 1);
  });
  await ctx.close();
}

// 3. Valid page + token about to expire → keep-alive renews; a 401 API call is retried.
{
  const nearly = jwt(now() + 120);   // expires in 2 minutes (< 15 min threshold)
  const { pg, ctx, counts } = await run({ hasUser: true, startCookie: nearly, path: "/flights/" });
  const renewals = await pg.evaluate(() => window.__renewals);
  ok("keep-alive renews a token that's close to expiring", () => assert.ok(renewals >= 1));
  // Put an expired token back and call an API: it should renew and retry once.
  await ctx.addCookies([{ name: "nf_jwt", value: jwt(now() - 5), url: "https://dash.example" }]);
  const status = await pg.evaluate(() => fetch("/api/thing").then((r) => r.status));
  ok("an /api/ call that gets 401 is renewed and retried once", () => {
    assert.equal(status, 200);
    assert.equal(counts().apiCalls, 2);
  });
  await ctx.close();
}

await browser.close();
console.log(`session-keepalive (browser): ${passed} passed`);
