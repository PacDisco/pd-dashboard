// npm run test:session-tabs
// Browser check that several dashboard tabs can stay signed in for hours.
//
// The Identity widget is replaced by a stub that behaves like gotrue-js where
// it matters: each tab keeps its own copy of the login, a renewal swaps the
// refresh token for a new one (the old one is then refused), and a refused
// renewal deletes the saved login from localStorage — signing out every tab.
// The fake Identity server below enforces the same one-use refresh tokens.
//
// As on the live site, the nf_jwt cookie is HttpOnly: page JavaScript can't
// change it, only /api/session-cookie (faked below) and sign-in can. The fake
// token endpoint deliberately does NOT refresh the cookie.
//
// Pass KEEPALIVE=path/to/old.js to run the same checks against another version.
import { chromium } from "playwright";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import gate from "../netlify/edge-functions/auth-gate.js";

const KEEPALIVE_PATH = process.env.KEEPALIVE || new URL("../assets/session-keepalive.js", import.meta.url);
const keepalive = readFileSync(KEEPALIVE_PATH, "utf8");

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");

const widgetStub = `
(function () {
  var KEY = "gotrue.user", refreshPromises = {}, current = null, inited = false, h = {};
  function exp(t) { return JSON.parse(atob(t.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).exp * 1000; }
  function User(d) { this.token = d.token; this.email = d.email; this.app_metadata = d.app_metadata || {}; }
  User.prototype.jwt = function (force) {
    var t = this.token;
    if (!t) return Promise.reject(new Error("no token"));
    if (force || t.expires_at - 60000 < Date.now()) return this._refresh(t.refresh_token);
    return Promise.resolve(t.access_token);
  };
  User.prototype._refresh = function (rt) {
    var self = this;
    if (refreshPromises[rt]) return refreshPromises[rt];
    return (refreshPromises[rt] = fetch("/.netlify/identity/token", { method: "POST", body: "grant_type=refresh_token&refresh_token=" + rt })
      .then(function (r) { if (!r.ok) { var e = new Error("refused"); e.status = r.status; throw e; } return r.json(); })
      .then(function (resp) {
        delete refreshPromises[rt];
        resp.expires_at = exp(resp.access_token);
        self.token = resp;
        if (localStorage.getItem(KEY)) localStorage.setItem(KEY, JSON.stringify({ url: "x", token: resp, email: self.email, app_metadata: self.app_metadata }));
        return resp.access_token;
      }, function (e) {
        delete refreshPromises[rt];
        localStorage.removeItem(KEY); self.token = null; current = null;   // gotrue-js clearSession()
        throw e;
      }));
  };
  function recover() {
    if (current) return current;
    var j = localStorage.getItem(KEY);
    return j ? (current = new User(JSON.parse(j))) : null;
  }
  window.netlifyIdentity = {
    on: function (e, f) { (h[e] = h[e] || []).push(f); },
    init: function () { inited = true; setTimeout(function () { var u = recover(); (h.init || []).forEach(function (f) { f(u); }); }, 10); },
    currentUser: function () { return inited ? recover() : null; },
    logout: function () {
      window.__logouts = (window.__logouts || 0) + 1;
      localStorage.removeItem(KEY); current = null;
      (h.logout || []).forEach(function (f) { f(); });
      return Promise.resolve();
    }
  };
})();`;

let passed = 0, failed = 0;
const check = (name, fn) => {
  try { fn(); passed++; console.log("ok  ", name); }
  catch (e) { failed++; console.log("FAIL", name, "-", e.message); }
};

const browser = await chromium.launch();

async function setup() {
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true });
  // Fake clock shared by the browser and the fake Identity server.
  const t0 = Date.now();
  await ctx.clock.install({ time: t0 });
  let offset = 0;
  const now = () => t0 + offset;
  const access = (expMs) => `${b64({ alg: "none" })}.${b64({ email: "a@x.com", exp: Math.floor(expMs / 1000), iat: Math.floor(now() / 1000), app_metadata: { roles: ["admin"] } })}.sig`;

  const server = { valid: new Set(), refreshes: 0, refused: 0, n: 0, failNext: 0, cookieSets: 0, cookieClears: 0 };
  const issue = () => {
    const rt = "rt" + server.n++;
    server.valid.add(rt);
    return { access_token: access(now() + 3600_000), token_type: "bearer", expires_in: 3600, refresh_token: rt };
  };

  await ctx.route("**/*", async (route) => {
    const req = route.request();
    const u = new URL(req.url());
    if (u.hostname === "identity.netlify.com") return route.fulfill({ contentType: "text/javascript", body: widgetStub });
    if (u.pathname === "/assets/session-keepalive.js") return route.fulfill({ contentType: "text/javascript", body: keepalive });
    if (u.pathname === "/.netlify/identity/token") {
      if (server.failNext > 0) { server.failNext--; return route.abort("internetdisconnected"); }
      const rt = new URLSearchParams(req.postData() || "").get("refresh_token");
      if (!server.valid.has(rt)) { server.refused++; return route.fulfill({ status: 400, contentType: "application/json", body: '{"error":"invalid_grant"}' }); }
      server.valid.delete(rt);
      server.refreshes++;
      return route.fulfill({ contentType: "application/json", body: JSON.stringify(issue()) });
    }
    if (u.pathname === "/api/session-cookie") {
      if (req.method() === "DELETE") {
        server.cookieClears++;
        return route.fulfill({ status: 200, contentType: "application/json", body: "{}",
          headers: { "set-cookie": "nf_jwt=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax" } });
      }
      server.cookieSets++;
      const m = /^Bearer (.+)$/.exec(req.headers().authorization || "");
      if (!m) return route.fulfill({ status: 400, body: "{}" });
      return route.fulfill({
        status: 200, contentType: "application/json", body: "{}",
        headers: { "set-cookie": `nf_jwt=${m[1]}; Path=/; Max-Age=3600; Secure; HttpOnly; SameSite=Lax` },
      });
    }
    if (u.pathname === "/blank") return route.fulfill({ contentType: "text/html", body: "<html><body></body></html>" });
    if (u.pathname.startsWith("/flights/")) {
      const cookie = req.headers().cookie || "";
      const res = await gate(new Request(u.href, { headers: { cookie, accept: "text/html" } }), {
        next: async () => new Response('<html><body><h1 id="page">Flights</h1></body></html>', { headers: { "content-type": "text/html" } }),
      });
      return route.fulfill({ status: res.status, contentType: "text/html", body: await res.text() });
    }
    return route.fulfill({ status: 404, body: "" });
  });

  // Signed in, token with `left` ms to go.
  async function signIn(left, cookieLeft = left) {
    const tok = issue();
    tok.access_token = access(now() + left);
    tok.expires_at = now() + left;
    const pg = await ctx.newPage();
    await pg.goto("https://dash.example/blank");
    await pg.evaluate((tok) => localStorage.setItem("gotrue.user", JSON.stringify({ url: "x", token: tok, email: "a@x.com" })), tok);
    const cookieTok = cookieLeft === left ? tok.access_token : access(now() + cookieLeft);
    await ctx.addCookies([{ name: "nf_jwt", value: cookieTok, url: "https://dash.example", httpOnly: true, secure: true }]);
    await pg.close();
  }
  async function advance(ms, pages, step = 60_000) {
    // Step a minute at a time so timers and network replies interleave like real life.
    for (let done = 0; done < ms; done += step) {
      offset += step;
      await pages[0].clock.runFor(step);
      for (const p of pages) await p.evaluate(() => new Promise((r) => setTimeout(r, 0))).catch(() => {});
      await new Promise((r) => setTimeout(r, 20));
    }
  }
  const signedIn = (pg) => pg.evaluate(() => !!localStorage.getItem("gotrue.user"));
  return { ctx, server, signIn, advance, signedIn, now };
}

// 1. Three tabs, token about to expire, then three hours of use.
{
  const { ctx, server, signIn, advance, signedIn } = await setup();
  await signIn(3 * 60_000);
  const tabs = [];
  for (let i = 0; i < 3; i++) {
    const p = await ctx.newPage();
    await p.goto("https://dash.example/flights/");
    tabs.push(p);
  }
  await advance(3 * 60_000, tabs, 1_000);
  check("three tabs renewing at once: only one renewal, nobody refused", () => {
    assert.equal(server.refused, 0, `refused renewals: ${server.refused}`);
    assert.equal(server.refreshes, 1, `renewals: ${server.refreshes}`);
  });
  await advance(3 * 3600_000, tabs);
  const stillIn = await signedIn(tabs[0]);
  check("saved login survives 3 hours with three tabs open", () => {
    assert.equal(server.refused, 0, `refused renewals: ${server.refused}`);
    assert.ok(stillIn, "saved login was deleted");
    assert.ok(server.refreshes >= 3 && server.refreshes <= 5, `renewals: ${server.refreshes} (expect ~1 an hour)`);
  });
  // A page load now goes straight through the gate.
  await tabs[1].reload();
  const h = await tabs[1].$("#page");
  check("reloading a tab after 3 hours shows the dashboard", () => assert.ok(h));
  await ctx.close();
}

// 2. The page's own code forcing renewals (home page / Time Tracker do this on load) in several tabs.
{
  const { ctx, server, signIn, advance, signedIn } = await setup();
  await signIn(50 * 60_000);
  const tabs = [];
  for (let i = 0; i < 3; i++) {
    const p = await ctx.newPage();
    await p.goto("https://dash.example/flights/");
    tabs.push(p);
  }
  await advance(2 * 60_000, tabs);
  await Promise.all(tabs.map((p) => p.evaluate(() => netlifyIdentity.currentUser().jwt(true)).catch(() => {})));
  await advance(90 * 60_000, tabs);
  const stillIn = await signedIn(tabs[2]);
  check("page code calling jwt(true) in every tab doesn't sign anyone out", () => {
    assert.equal(server.refused, 0, `refused renewals: ${server.refused}`);
    assert.ok(stillIn);
  });
  await ctx.close();
}

// 3. Renewal hits a network error (laptop just woke up) → login kept, renewed when back.
{
  const { ctx, server, signIn, advance, signedIn } = await setup();
  await signIn(3 * 60_000);
  server.failNext = 1;
  const p = await ctx.newPage();
  await p.goto("https://dash.example/flights/");
  await advance(60_000, [p]);
  const kept = await signedIn(p);
  await advance(5 * 60_000, [p]);
  check("a network error during renewal keeps the login, and it renews next try", () => {
    assert.ok(kept, "saved login was deleted after a network error");
    assert.equal(server.refreshes, 1);
  });
  await ctx.close();
}

// 4. Token already expired on page load → "signing you back in" → dashboard.
{
  const { ctx, server, signIn, advance } = await setup();
  await signIn(-60_000);
  const p = await ctx.newPage();
  await p.goto("https://dash.example/flights/");
  for (let i = 0; i < 30 && !(await p.$("#page").catch(() => null)); i++) await advance(1_000, [p], 500).catch(() => {});
  const h = await p.$("#page").catch(() => null);
  check("expired token on page load: renewed and the dashboard shows", () => {
    assert.ok(h, "dashboard didn't show");
    assert.equal(server.refreshes, 1);
  });
  await ctx.close();
}

// 4b. The loop that happened live: saved token still good, but the HttpOnly
//     cookie has expired. The page must get the server to set the cookie.
{
  const { ctx, server, signIn, advance } = await setup();
  await signIn(40 * 60_000, -60_000);
  const p = await ctx.newPage();
  await p.goto("https://dash.example/flights/");
  for (let i = 0; i < 30 && !(await p.$("#page").catch(() => null)); i++) await advance(1_000, [p], 500).catch(() => {});
  const h = await p.$("#page").catch(() => null);
  const text = await p.textContent("body").catch(() => "");
  check("good saved token + expired HttpOnly cookie: no loop, the dashboard shows", () => {
    assert.ok(h, "stuck on: " + text.slice(0, 60));
    assert.ok(server.cookieSets >= 1, "cookie was never set by the server");
  });
  await ctx.close();
}

// 5. Failsafe: signed out of every tab 8 hours after sign-in, and no renewals after that.
{
  const { ctx, server, signIn, advance, signedIn } = await setup();
  await signIn(50 * 60_000);
  const tabs = [];
  for (let i = 0; i < 2; i++) {
    const p = await ctx.newPage();
    await p.goto("https://dash.example/flights/");
    tabs.push(p);
  }
  await advance(7 * 3600_000 + 50 * 60_000, tabs);
  const at750 = await signedIn(tabs[0]);
  check("still signed in at 7h50m", () => { assert.ok(at750); assert.equal(server.refused, 0); });
  const renewalsBefore = server.refreshes;
  await advance(15 * 60_000, tabs);
  await new Promise((r) => setTimeout(r, 2500));          // other tab follows the sign-out after ~2s
  await advance(2 * 60_000, tabs, 1_000).catch(() => {});
  const out = !(await signedIn(tabs[0]));
  const texts = await Promise.all(tabs.map((p) => p.textContent("body").catch(() => "")));
  check("8 hours after sign-in: saved login gone and both tabs show 'Sign in required'", () => {
    assert.ok(out, "saved login still there");
    texts.forEach((t, i) => assert.match(t, /Sign in required/, `tab ${i + 1}: ${t.slice(0, 60)}`));
  });
  check("no renewal after the 8-hour mark", () => assert.ok(server.refreshes - renewalsBefore <= 0, `renewals after 8h: ${server.refreshes - renewalsBefore}`));
  await ctx.close();
}

await browser.close();
console.log(`session multi-tab (browser): ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
