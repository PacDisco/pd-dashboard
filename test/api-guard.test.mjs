// npm run test:api-guard
// Login + access check on the endpoints that used to be open (Jotform, Stripe,
// HubSpot contacts). GoTrue and the upstream APIs are stubbed; no network.
import test from "node:test";
import assert from "node:assert/strict";
import { guardRequest, guardEvent, ENDPOINT_DASHBOARDS } from "../netlify/functions/_shared/api-guard.mjs";

const as = (user) => ({ verifiedUser: async () => user });
const grants = (users) => ({ accessInputs: async (dashboards) => ({
  grants: users ? { users } : null,
  dashboards: Object.fromEntries(Object.entries(dashboards).map(([slug, allowedRoles]) => [slug, { slug, allowedRoles }]))
}) });
const req = () => new Request("https://x/");

test("no session → 401", async () => {
  const r = await guardRequest(req(), "jotform", as(null));
  assert.equal(r.status, 401);
});

test("admin → allowed everywhere, including admin-only endpoints", async () => {
  for (const ep of Object.keys(ENDPOINT_DASHBOARDS)) {
    const r = await guardRequest(req(), ep, as({ email: "a@x", roles: ["admin"] }));
    assert.ok(!(r instanceof Response), ep);
  }
});

test("role fallback: operations can use Stripe, outreach can't", async () => {
  assert.ok(!((await guardRequest(req(), "stripe", { ...as({ email: "o@x", roles: ["operations"] }), ...grants(null) })) instanceof Response));
  assert.equal((await guardRequest(req(), "stripe", { ...as({ email: "u@x", roles: ["outreach"] }), ...grants(null) })).status, 403);
});

test("per-person grants win: Flights-only travel agent gets no Jotform, Stripe or contacts", async () => {
  const agent = { ...as({ email: "agent@xtravel.co.nz", roles: [] }), ...grants({ "agent@xtravel.co.nz": ["flights"] }) };
  for (const ep of ["jotform", "stripe", "stripe-unearthed", "contacts", "search-contacts", "contact-lookup"]) {
    assert.equal((await guardRequest(req(), ep, agent)).status, 403, ep);
  }
  const uploads = { ...as({ email: "m@x", roles: [] }), ...grants({ "m@x": ["student-uploads"] }) };
  assert.ok(!((await guardRequest(req(), "jotform", uploads)) instanceof Response));
  assert.ok(!((await guardRequest(req(), "contact-lookup", uploads)) instanceof Response));
});

test("admin-only and unknown endpoints refuse everyone else", async () => {
  const ops = { ...as({ email: "o@x", roles: ["operations"] }), ...grants(null) };
  assert.equal((await guardRequest(req(), "hubspot", ops)).status, 403);
  assert.equal((await guardRequest(req(), "hot-leads", ops)).status, 403);
  assert.equal((await guardRequest(req(), "not-listed", ops)).status, 403);
});

test("v1 adapter returns a v1 response", async () => {
  const r = await guardEvent({ headers: {} }, "stripe", as(null));
  assert.equal(r.statusCode, 401);
  assert.match(r.body, /Sign in required/);
});

// End to end: the real handlers, no cookie → 401 before anything upstream is touched.
test("real handlers refuse a caller with no login", async () => {
  let upstream = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { upstream++; return new Response("{}"); };
  try {
    const jot = (await import("../netlify/functions/jotform.js")).handler;
    const stripe = (await import("../netlify/functions/stripe.js")).handler;
    const stripeUE = (await import("../netlify/functions/stripe-unearthed.js")).handler;
    assert.equal((await jot({ httpMethod: "GET", headers: {}, queryStringParameters: { path: "/form/1/submissions" } })).statusCode, 401);
    assert.equal((await stripe({ httpMethod: "GET", headers: {}, queryStringParameters: { action: "charges" } })).statusCode, 401);
    assert.equal((await stripeUE({ httpMethod: "GET", headers: {}, queryStringParameters: { action: "charges" } })).statusCode, 401);
    for (const f of ["hubspot.js", "contacts.mjs", "search-contacts.mjs", "contact-lookup.mjs", "hot-leads.mjs"]) {
      const h = (await import(`../netlify/functions/${f}`)).default;
      const r = await h(new Request("https://x/api/x?q=a", { method: f === "contact-lookup.mjs" ? "POST" : "GET", body: f === "contact-lookup.mjs" ? '{"emails":["a@b.c"]}' : undefined }));
      assert.equal(r.status, 401, f);
    }
    assert.equal(upstream, 0, "nothing should reach Jotform/Stripe/HubSpot/GoTrue without a cookie");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("real handler with a verified operations login gets past the check", async () => {
  process.env.URL = "https://dash.example";
  process.env.STRIPE_SECRET_KEY = "sk_test_x";
  const realFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url) => {
    url = String(url); seen.push(url);
    if (url.endsWith("/.netlify/identity/user")) return new Response(JSON.stringify({ email: "ops@x", app_metadata: { roles: ["operations"] } }));
    return new Response(JSON.stringify({ data: [], has_more: false }));
  };
  try {
    const stripe = (await import("../netlify/functions/stripe.js?ok=1")).handler;
    const r = await stripe({ httpMethod: "GET", headers: { cookie: "nf_jwt=abc.def.ghi" }, queryStringParameters: { action: "charges" } });
    assert.notEqual(r.statusCode, 401);
    assert.notEqual(r.statusCode, 403);
    assert.ok(seen.some((u) => u.includes("/.netlify/identity/user")), "token verified with GoTrue");
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ── Batch 2 ──────────────────────────────────────────────────────────────
test("batch 2: every endpoint refuses a caller with no login", async () => {
  let upstream = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { upstream++; return new Response("{}"); };
  try {
    for (const f of ["flight-tickets.js", "pipeline-sheet.js", "instructors.js", "program-schedule.js"]) {
      const h = (await import(`../netlify/functions/${f}`)).handler;
      const r = await h({ httpMethod: "GET", headers: {}, queryStringParameters: { action: "list" } });
      assert.equal(r.statusCode, 401, f);
    }
    for (const f of ["sheets-update.js", "add-contact.mjs", "send-sign-request.mjs", "flag-lead.mjs", "ue-applications.mjs", "sales-funnel-data.mjs", "conversion-metrics.mjs"]) {
      const h = (await import(`../netlify/functions/${f}`)).default;
      const r = await h(new Request("https://x/api/x?action=meta", { method: "POST", body: "{}" }));
      assert.equal(r.status, 401, f);
    }
    assert.equal(upstream, 0, "nothing upstream without a login");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("flight-programs: active list stays public; archive and edits need a login", async () => {
  const h = (await import("../netlify/functions/flight-programs.js")).handler;
  const archive = await h({ httpMethod: "GET", headers: {}, queryStringParameters: { action: "list", include_inactive: "1" } });
  assert.equal(archive.statusCode, 401);
  assert.ok(archive.headers["Access-Control-Allow-Origin"] !== undefined || archive.headers["access-control-allow-origin"] !== undefined, "CORS headers kept");
  const create = await h({ httpMethod: "POST", headers: {}, queryStringParameters: {}, body: JSON.stringify({ action: "create", name: "x" }) });
  assert.equal(create.statusCode, 401);
  // The public list isn't stopped by the guard (it then needs the database,
  // which isn't here — so anything but 401/403 is the pass).
  const list = await h({ httpMethod: "GET", headers: {}, queryStringParameters: { action: "list" } });
  assert.ok(![401, 403].includes(list.statusCode), `public list got ${list.statusCode}`);
});

test("Xero background refresh only runs with the one-time token its trigger wrote", async () => {
  const { isAuthorisedRun } = await import("../netlify/functions/cash-xero-refresh-background.mjs");
  const claimed = { running: true, runToken: "t-123", by: "jake@x" };
  assert.equal(isAuthorisedRun(claimed, "t-123"), true);
  assert.equal(isAuthorisedRun(claimed, "guess"), false);
  assert.equal(isAuthorisedRun(claimed, ""), false);
  assert.equal(isAuthorisedRun({ ...claimed, running: false }, "t-123"), false);   // finished run
  assert.equal(isAuthorisedRun({ running: true }, ""), false);                    // no token written
  assert.equal(isAuthorisedRun(null, "t-123"), false);
});
