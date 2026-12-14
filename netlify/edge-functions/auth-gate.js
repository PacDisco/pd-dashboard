// netlify/edge-functions/auth-gate.js
//
// Runs on every request to a dashboard subpath (configured in netlify.toml).
// Reads the current access rules from Netlify Blobs and allows or blocks
// based on the caller's Identity JWT.
//
// Access is granted PER PERSON (by email), not per role — see
// lib/dashboard-access.js for the rule and the migration fallback.
//
// Because the rules come from the blob (not a static redirect rule), admins
// can update them from the UI and changes take effect instantly on the next
// request — no redeploy.

import { getStore } from "@netlify/blobs";
import { ADMIN_ROLE, canAccess, normalizeGrants } from "./lib/dashboard-access.js";
import { BADGED_SLUGS, isDashboardRoot } from "./lib/tile-badges.js";

const STORE = "dashboards";
const GRANTS_KEY = "grants";
const LEGACY_PERMS_KEY = "permissions";

export default async (request, context) => {
  const url = new URL(request.url);
  // Canonical slug is lowercase (matches build-manifest's output)
  const rawSlug = url.pathname.split("/").filter(Boolean)[0];
  if (!rawSlug) return context.next();
  const slug = rawSlug.toLowerCase();

  // Identify the caller from the Netlify Identity JWT cookie.
  const user = await readUserFromRequest(request);
  if (!user) {
    // The token in nf_jwt only lasts an hour, but the browser still holds the
    // long-lived login. For a page load, renew it and come straight back
    // instead of showing "Access denied". (Only a real sign-in prompt if there
    // is no saved login.) Anything that isn't a page gets the plain 401.
    if (isPageRequest(request)) return refreshSessionPage();
    return unauthorized("Sign in required.");
  }

  const roles = user.app_metadata?.roles || [];

  // Admin always passes.
  if (roles.includes(ADMIN_ROLE)) {
    noteVisit(request, context, slug, url);
    return withKeepalive(await context.next());
  }

  const store = openEdgeStore();

  // The person's explicit dashboard list, if they have one.
  const grants = await loadGrants(store);

  // The manifest entry, needed for (a) telling "unknown slug, not ours" apart
  // from "known slug, denied", and (b) the legacy role fallback for anyone who
  // hasn't been given an explicit list yet.
  const dashboard = await loadDashboardEntry(slug, store, request);
  if (!dashboard) {
    // Slug unknown → not a gated dashboard path; pass through.
    return context.next();
  }

  if (canAccess({ email: user.email, roles, slug, dashboard, grants })) {
    noteVisit(request, context, slug, url);
    return withKeepalive(await context.next());
  }
  return unauthorized("You haven't been given access to this dashboard.");
};

function openEdgeStore() {
  try {
    return getStore({ name: STORE, consistency: "strong" });
  } catch (err) {
    const siteID =
      (typeof Netlify !== "undefined" && Netlify.env?.get?.("NETLIFY_SITE_ID")) ||
      (typeof Netlify !== "undefined" && Netlify.env?.get?.("SITE_ID"));
    const token =
      (typeof Netlify !== "undefined" && Netlify.env?.get?.("NETLIFY_BLOBS_TOKEN")) ||
      (typeof Netlify !== "undefined" && Netlify.env?.get?.("NETLIFY_API_TOKEN"));
    if (siteID && token) {
      return getStore({ name: STORE, consistency: "strong", siteID, token });
    }
    console.warn("auth-gate: blob store unavailable:", err.message);
    return null;
  }
}

async function loadGrants(store) {
  if (!store) return null;
  try {
    const raw = await store.get(GRANTS_KEY, { type: "json" });
    return raw ? normalizeGrants(raw) : null;
  } catch (err) {
    // A blob read failure must NOT silently widen access: returning null drops
    // the caller onto the legacy role rule, which is at least as strict.
    console.warn("auth-gate grants read failed, falling back to roles:", err.message);
    return null;
  }
}

async function loadDashboardEntry(slug, store, request) {
  // Legacy per-dashboard role overrides still live in the blob; they carry the
  // allowedRoles used by the fallback, so prefer them over the shipped file.
  if (store) {
    try {
      const overrides = await store.get(LEGACY_PERMS_KEY, { type: "json" });
      const entry = (overrides?.dashboards || []).find((d) => d.slug === slug);
      if (entry) return entry;
    } catch (err) {
      console.warn("auth-gate blob read failed, falling back to discovery:", err.message);
    }
  }
  // Fallback to the static discovery manifest that ships with the deploy.
  try {
    const res = await fetch(new URL("/dashboards.discovery.json", request.url));
    if (res.ok) {
      const discovery = await res.json();
      return (discovery.dashboards || []).find((d) => d.slug === slug) || null;
    }
  } catch (err) {
    console.error("auth-gate discovery fetch error", err);
  }
  return null;
}

// Opening a badged dashboard clears its "new submissions" bubble on the
// landing page (see TILE-BADGES.md). Done here rather than in each dashboard
// so bookmarks and direct links count too. Fire-and-forget: it must never
// slow down or break the page itself.
function noteVisit(request, context, slug, url) {
  try {
    if (request.method !== "GET") return;
    if (!BADGED_SLUGS.has(slug) || !isDashboardRoot(url.pathname, slug)) return;
    const dest = request.headers.get("sec-fetch-dest");
    if (dest && dest !== "document") return;
    const p = fetch(new URL("/api/tile-badges", url), {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie: request.headers.get("cookie") || "" },
      body: JSON.stringify({ slug }),
    }).catch(() => {});
    if (typeof context.waitUntil === "function") context.waitUntil(p);
  } catch {}
}

async function readUserFromRequest(request) {
  // Netlify Identity sets an `nf_jwt` cookie on login. Edge runtime doesn't
  // auto-parse it; we decode the JWT payload (no signature verification at the
  // edge — Netlify's own request pipeline already validates the cookie for
  // context.clientContext elsewhere, but we only need the claims here).
  //
  // A browser can end up holding more than one nf_jwt (one set by Netlify's
  // server, one written by the keep-alive script). Use the newest valid one —
  // taking just the first could pick a stale token and bounce a signed-in user.
  const cookie = request.headers.get("cookie") || "";
  const re = /(?:^|;\s*)nf_jwt=([^;]+)/g;
  let best = null;
  let m;
  while ((m = re.exec(cookie))) {
    try {
      const [, payload] = m[1].split(".");
      const json = atob(payload.replace(/-/g, "+").replace(/_/g, "/"));
      const claims = JSON.parse(json);
      if (claims.exp && claims.exp * 1000 < Date.now()) continue;
      if (!best || (claims.exp || 0) > (best.exp || 0)) best = claims;
    } catch {
      // unreadable cookie value: ignore it
    }
  }
  if (!best) return null;
  return {
    sub: best.sub,
    email: best.email,
    app_metadata: best.app_metadata || {},
    user_metadata: best.user_metadata || {},
  };
}

// ─────────────────────────────────────────────
// Session keep-alive
// ─────────────────────────────────────────────
function isPageRequest(request) {
  if (request.method !== "GET") return false;
  const accept = request.headers.get("accept") || "";
  return accept.includes("text/html");
}

const KEEPALIVE_TAG = '<script src="/assets/session-keepalive.js" defer></script>';

// Add the keep-alive script to dashboard pages so the hourly token is renewed
// while someone works (see assets/session-keepalive.js). Non-HTML responses,
// and pages that already include it, pass through untouched.
async function withKeepalive(res) {
  try {
    const type = res.headers.get("content-type") || "";
    if (!type.includes("text/html") || res.status !== 200) return res;
    const html = await res.text();
    if (html.includes("/assets/session-keepalive.js")) return new Response(html, res);
    const i = html.lastIndexOf("</body>");
    const out = i === -1 ? html + KEEPALIVE_TAG : html.slice(0, i) + KEEPALIVE_TAG + html.slice(i);
    const headers = new Headers(res.headers);
    headers.delete("content-length");
    headers.delete("content-encoding");
    return new Response(out, { status: res.status, statusText: res.statusText, headers });
  } catch {
    return res;
  }
}

// Shown when the hourly token has expired (or is missing) on a page load.
// Renews it with the saved login and reloads; if there's no saved login, or
// renewing didn't take, links to the home page to sign in. A short-lived
// marker stops it reloading in a loop.
function refreshSessionPage() {
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Signing you back in…</title>
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <style>
      body { font-family: -apple-system, "Segoe UI", Roboto, sans-serif;
        background: #0b1020; color: #e8ecf6; min-height: 100vh;
        display: grid; place-items: center; margin: 0; }
      .card { text-align: center; padding: 40px 32px; border: 1px solid #2a335a;
        border-radius: 14px; background: #171f3a; max-width: 420px; }
      h1 { margin: 0 0 12px; font-size: 20px; }
      p { margin: 0 0 20px; color: #9aa3c0; }
      a { color: #7c9bff; text-decoration: none; font-weight: 600; }
    </style>
    <script src="https://identity.netlify.com/v1/netlify-identity-widget.js"></script>
    <script src="/assets/session-keepalive.js"></script>
    </head><body><div class="card">
    <h1 id="h">Signing you back in…</h1>
    <p id="p">One moment.</p>
    <a id="a" href="/" style="display:none">Sign in on the dashboards home page →</a>
    </div>
    <script>
    (function () {
      // Renewal goes through the keep-alive script (pdSession) so it shares
      // the one-tab-at-a-time lock and reuses a token another tab already got.
      var KEY = "pdSessionRefreshAt";
      function giveUp() {
        document.getElementById("h").textContent = "Sign in required";
        document.getElementById("p").textContent = "Your session has ended. Sign in again to continue.";
        document.getElementById("a").style.display = "inline";
      }
      var last = 0;
      try { last = Number(sessionStorage.getItem(KEY)) || 0; } catch (e) {}
      if (Date.now() - last < 15000) return giveUp();       // just tried: don't loop
      if (!window.pdSession) return giveUp();
      var settled = false;
      setTimeout(function () { if (!settled) { settled = true; giveUp(); } }, 12000);
      window.pdSession.ensureFresh().then(function (token) {
        if (settled) return; settled = true;
        if (!token) return giveUp();
        try { sessionStorage.setItem(KEY, String(Date.now())); } catch (e) {}
        location.reload();
      }, function () { if (!settled) { settled = true; giveUp(); } });
    })();
    </script></body></html>`;
  return new Response(html, {
    status: 401,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function unauthorized(message) {
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Access denied</title>
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <style>
      body { font-family: -apple-system, "Segoe UI", Roboto, sans-serif;
        background: #0b1020; color: #e8ecf6; min-height: 100vh;
        display: grid; place-items: center; margin: 0; }
      .card { text-align: center; padding: 40px 32px; border: 1px solid #2a335a;
        border-radius: 14px; background: #171f3a; max-width: 420px; }
      h1 { margin: 0 0 12px; font-size: 20px; }
      p { margin: 0 0 20px; color: #9aa3c0; }
      a { color: #7c9bff; text-decoration: none; font-weight: 600; }
    </style></head><body><div class="card">
    <h1>Access denied</h1>
    <p>${escapeHtml(message)}</p>
    <a href="/">← Back to dashboards</a>
    </div></body></html>`;
  return new Response(html, {
    status: 401,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
  });
}
function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}
