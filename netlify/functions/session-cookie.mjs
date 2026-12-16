/**
 * POST   /api/session-cookie   (Authorization: Bearer <Identity access token>)
 *        Puts the caller's current Identity access token into the `nf_jwt` cookie.
 * DELETE /api/session-cookie
 *        Clears it (used by the 8-hour sign-out and when another tab signs out).
 *
 * Why this exists: Netlify sets `nf_jwt` as an HttpOnly cookie, so page
 * JavaScript can't update it. When the keep-alive script (assets/
 * session-keepalive.js) renews the token, or the gate's "Signing you back
 * in…" page needs the cookie fixed before reloading, the browser kept the old,
 * expired cookie and the gate turned the page away again — a sign-in loop.
 * This endpoint lets the page hand the fresh token to the server, which sets
 * the cookie.
 *
 * Safety: the token is checked with GoTrue (verifiedUser) before it's set, so
 * this can only ever set a caller's own, genuine, unexpired token — nothing a
 * forged or stolen-and-expired token can use. It's POST-only and the token has
 * to be in the Authorization header, which another site can't make the
 * browser send.
 */
import { verifiedUser } from "./_shared/identity.mjs";

function json(status, body, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...extra },
  });
}

function tokenExp(token) {
  try {
    const p = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    return Number(JSON.parse(Buffer.from(p, "base64").toString("utf8")).exp) || 0;
  } catch {
    return 0;
  }
}

const CLEAR = "nf_jwt=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax";

export default async (req) => {
  // Clearing your own cookie needs no proof. (Another site can't send a
  // DELETE here: it needs a CORS preflight, which this endpoint doesn't allow.)
  if (req.method === "DELETE") return json(200, { ok: true }, { "Set-Cookie": CLEAR });
  if (req.method !== "POST") return json(405, { error: "POST or DELETE only" }, { Allow: "POST, DELETE" });

  const m = /^Bearer\s+([A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]*)$/.exec(
    (req.headers.get("authorization") || "").trim()
  );
  if (!m) return json(400, { error: "Bearer token required" });
  const token = m[1];

  const maxAge = tokenExp(token) - Math.floor(Date.now() / 1000);
  if (maxAge <= 0) return json(401, { error: "Token expired" });

  // verifiedUser checks the Authorization header first, i.e. this token.
  const user = await verifiedUser(req, "session-cookie");
  if (!user) return json(401, { error: "Token not accepted" });

  return json(
    200,
    { ok: true, expiresIn: maxAge },
    { "Set-Cookie": `nf_jwt=${token}; Path=/; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=Lax` }
  );
};

export const config = { path: "/api/session-cookie" };
