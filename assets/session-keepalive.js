/* /assets/session-keepalive.js
 *
 * Keeps the dashboard login alive, in any number of tabs at once.
 *
 * Background: Netlify Identity gives two things at sign-in —
 *   - an access token (the `nf_jwt` cookie the edge gate and /api functions
 *     check), valid for one hour; and
 *   - a refresh token, used to get the next access token. Every renewal hands
 *     out a NEW refresh token and kills the old one.
 * The widget keeps both in localStorage ("gotrue.user"), shared by every tab,
 * but each tab also holds its own in-memory copy.
 *
 * The bug this replaces: every tab renewed on its own (and the first version
 * of this script forced a renewal every 5 minutes whenever it couldn't read
 * the cookie). Tab A renews → tab B's copy of the refresh token is now dead →
 * tab B's next renewal is refused → the widget reacts by deleting the saved
 * login from localStorage → every tab is signed out. Roughly every 15 minutes
 * with a few tabs open.
 *
 * What this does now:
 *   1. Every renewal, from any code on the page (this script, the home page,
 *      Time Tracker, Lead Alerts — they all call user.jwt()), goes through one
 *      browser-wide lock, so only one tab renews at a time.
 *   2. Before renewing, a tab first picks up whatever newer token another tab
 *      already saved, and skips the renewal if that one is still good. Tabs
 *      also pick up each other's renewals as they happen (storage event).
 *   3. Renews ~10 minutes before the hour is up (checked every minute and when
 *      a tab comes back into view), and keeps the `nf_jwt` cookie in step.
 *   4. If a renewal fails because the network is down (laptop just woke up),
 *      the saved login is put back instead of being thrown away.
 *   5. An /api/ call that still gets 401 is renewed and retried once.
 *   6. Failsafe: 8 hours after signing in, every tab is signed out and the
 *      login is not renewed again. The clock starts at sign-in (for logins
 *      that existed before this was added, when this script first sees them)
 *      and is shared by all tabs. Change MAX_SESSION_MS to adjust.
 *
 * Result: no surprise sign-outs during the working day, and a forced fresh
 * sign-in every 8 hours.
 */
(function () {
  if (window.__pdSessionKeepalive) return;
  window.__pdSessionKeepalive = true;

  var WIDGET = "https://identity.netlify.com/v1/netlify-identity-widget.js";
  var STORAGE_KEY = "gotrue.user";
  var LOCK_NAME = "pd-identity-refresh";
  var RENEW_WHEN_LEFT_MS = 10 * 60 * 1000;   // renew when < 10 min left
  var MIN_USABLE_MS = 60 * 1000;             // a token with < 1 min left counts as expired
  var JUST_RENEWED_MS = 2 * 60 * 1000;       // a forced renewal reuses a token issued < 2 min ago
  var CHECK_EVERY_MS = 60 * 1000;
  var MAX_SESSION_MS = 8 * 60 * 60 * 1000;   // failsafe: sign out 8 hours after sign-in
  var START_KEY = "pd.sessionStartedAt";

  // ── token helpers ─────────────────────────────────────────────
  function claims(jwt) {
    try {
      return JSON.parse(atob(String(jwt).split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
    } catch (e) { return {}; }
  }
  function expiryOf(tok) {
    if (!tok) return 0;
    if (tok.expires_at) return Number(tok.expires_at);
    var c = claims(tok.access_token);
    return c.exp ? c.exp * 1000 : 0;
  }
  function issuedAt(tok) {
    var c = claims(tok && tok.access_token);
    if (c.iat) return c.iat * 1000;
    var exp = expiryOf(tok);
    return exp ? exp - 3600 * 1000 : 0;
  }
  function msLeft(tok) { return expiryOf(tok) - Date.now(); }

  function readStored() {
    try {
      var d = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
      return d && d.token && d.token.access_token ? d : null;
    } catch (e) { return null; }
  }

  // Copy a newer token that another tab saved into this tab's copy of the login.
  function adopt(user) {
    if (!user) return;
    var stored = readStored();
    if (!stored) return;
    if (!user.token || expiryOf(stored.token) > expiryOf(user.token)) {
      user.token = Object.assign({}, stored.token);
    }
  }

  // ── cookie ────────────────────────────────────────────────────
  function cookieTokens() {
    var out = [], re = /(?:^|;\s*)nf_jwt=([^;]+)/g, m;
    while ((m = re.exec(document.cookie))) out.push(m[1]);
    return out;
  }
  function writeCookie(access) {
    if (!access) return;
    var exp = (claims(access).exp || 0) * 1000;
    var newest = 0;
    cookieTokens().forEach(function (t) { newest = Math.max(newest, (claims(t).exp || 0) * 1000); });
    if (newest >= exp && newest) return;   // cookie is already this token (or newer)
    var maxAge = exp ? Math.max(60, Math.floor((exp - Date.now()) / 1000)) : 3600;
    document.cookie = "nf_jwt=" + access + "; path=/; max-age=" + maxAge + "; secure; samesite=lax";
  }

  // Netlify sets nf_jwt as an HttpOnly cookie, so the writeCookie() above is
  // silently ignored by the browser on the live site — the page cannot update
  // it. When this tab renews (or the gate's refresh page needs the cookie
  // now), hand the token to /api/session-cookie, which checks it with
  // Identity and sets the cookie from the server.
  var rawFetch = window.fetch.bind(window);
  var syncedToken = "", syncing = null, syncingToken = "";
  // `again`: push it even if this tab already did (a 401 or the gate says the cookie is stale).
  function syncCookie(access, again) {
    if (!access || (access === syncedToken && !again)) return Promise.resolve(true);
    if (syncing && syncingToken === access) return syncing;
    writeCookie(access);                                   // enough where the cookie isn't HttpOnly
    if (cookieTokens().indexOf(access) !== -1) { syncedToken = access; return Promise.resolve(true); }
    syncingToken = access;
    var timeout = new Promise(function (r) { setTimeout(function () { r(false); }, 8000); });
    var call = rawFetch("/api/session-cookie", {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      headers: { Authorization: "Bearer " + access }
    }).then(function (r) { if (r.ok) syncedToken = access; return r.ok; }, function () { return false; });
    syncing = Promise.race([call, timeout]).then(function (ok) {
      syncing = null; syncingToken = "";
      if (!ok) console.warn("[session] couldn't update the login cookie");
      return ok;
    });
    return syncing;
  }
  // Sign-out: clear the HttpOnly cookie from the server too, or the gate would
  // keep letting pages load until the old token runs out.
  function clearCookie() {
    document.cookie = "nf_jwt=; path=/; max-age=0; secure; samesite=lax";
    syncedToken = "";
    var timeout = new Promise(function (r) { setTimeout(r, 4000); });
    var call = rawFetch("/api/session-cookie", { method: "DELETE", credentials: "include", cache: "no-store" })
      .catch(function () {});
    return Promise.race([call, timeout]);
  }

  // ── one-tab-at-a-time lock ────────────────────────────────────
  function withLock(fn) {
    if (navigator.locks && typeof navigator.locks.request === "function") {
      return navigator.locks.request(LOCK_NAME, function () { return fn(); });
    }
    return leaseLock(fn);
  }
  // Fallback for browsers without the Web Locks API: a short lease in localStorage.
  function leaseLock(fn) {
    var KEY = LOCK_NAME + "-lease", me = Math.random().toString(36).slice(2), started = Date.now();
    function held() {
      try { var l = JSON.parse(localStorage.getItem(KEY) || "null"); return l && l.until > Date.now() && l.id !== me; }
      catch (e) { return false; }
    }
    return new Promise(function (resolve, reject) {
      (function attempt() {
        if (held() && Date.now() - started < 15000) return setTimeout(attempt, 100 + Math.random() * 100);
        try { localStorage.setItem(KEY, JSON.stringify({ id: me, until: Date.now() + 15000 })); } catch (e) {}
        setTimeout(function () {
          if (held() && Date.now() - started < 15000) return attempt();   // someone else won the race
          Promise.resolve().then(fn).then(release(resolve), function (e) { release(reject)(e); });
        }, 30);
      })();
      function release(done) {
        return function (v) {
          try { var l = JSON.parse(localStorage.getItem(KEY) || "null"); if (l && l.id === me) localStorage.removeItem(KEY); } catch (e) {}
          done(v);
        };
      }
    });
  }

  // ── 8-hour failsafe ───────────────────────────────────────────
  function sessionStart() {
    try { return Number(localStorage.getItem(START_KEY)) || 0; } catch (e) { return 0; }
  }
  function markStart(fresh) {
    if (!readStored()) return;   // not signed in (or just signed out elsewhere)
    try {
      if (fresh || !sessionStart()) localStorage.setItem(START_KEY, String(Date.now()));
    } catch (e) {}
  }
  function sessionOver() {
    var start = sessionStart();
    return !!start && Date.now() - start >= MAX_SESSION_MS;
  }
  var ending = false;
  // Sign out this browser (all tabs share the saved login) and reload, so the
  // page shows its own sign-in screen.
  function endSession() {
    if (ending) return Promise.resolve();
    ending = true;
    try { localStorage.removeItem(START_KEY); } catch (e) {}
    var ni = window.netlifyIdentity, p;
    try { p = Promise.resolve(ni && ni.logout && ni.logout()); } catch (e) { p = Promise.resolve(); }
    return p.catch(function () {}).then(function () {
      try { localStorage.removeItem(STORAGE_KEY); } catch (e) {}
      return clearCookie();
    }).then(function () { location.reload(); });
  }
  function sessionEndedError() {
    var e = new Error("Session ended (8-hour limit). Sign in again.");
    e.status = 401;
    return e;
  }

  // ── safe renewal ──────────────────────────────────────────────
  // `force`: renew even if the token is still good — unless another tab
  // renewed in the last couple of minutes, in which case that token is used.
  function safeJwt(user, origJwt, force) {
    if (sessionOver()) { endSession(); return Promise.reject(sessionEndedError()); }
    // Signed out in another tab: don't revive the login from this tab's copy.
    if (!readStored()) return Promise.reject(sessionEndedError());
    adopt(user);
    var t = user.token;
    if (!force && t && msLeft(t) > MIN_USABLE_MS) {
      writeCookie(t.access_token);
      return Promise.resolve(t.access_token);
    }
    return withLock(function () {
      if (sessionOver()) { endSession(); throw sessionEndedError(); }
      adopt(user);   // another tab may have renewed while we waited
      var t = user.token;
      var fresh = t && msLeft(t) > MIN_USABLE_MS;
      if (fresh && (!force || Date.now() - issuedAt(t) < JUST_RENEWED_MS)) {
        writeCookie(t.access_token);
        return t.access_token;
      }
      var backupJson = null, backupTok = t ? Object.assign({}, t) : null;
      try { backupJson = localStorage.getItem(STORAGE_KEY); } catch (e) {}
      return Promise.resolve(origJwt.call(user, true)).then(function (access) {
        return syncCookie(access).then(function () { return access; });
      }, function (err) {
        // The widget deletes the saved login on ANY failure. Only a real
        // refusal (400/401: login revoked or expired) should sign you out —
        // a network hiccup should not.
        var refused = err && (err.status === 400 || err.status === 401);
        if (!refused && backupJson) {
          try { localStorage.setItem(STORAGE_KEY, backupJson); } catch (e) {}
          if (backupTok) user.token = backupTok;
        }
        throw err;
      });
    });
  }

  // Route every user.jwt() on the page through safeJwt. Patching the
  // prototype covers user objects the widget creates later, too.
  function patch(user) {
    if (!user || typeof user.jwt !== "function") return;
    var proto = Object.getPrototypeOf(user);
    var target = proto && proto !== Object.prototype && typeof proto.jwt === "function" ? proto : user;
    if (target.__pdSafeJwt) return;
    var orig = target.jwt;
    target.jwt = function (force) { return safeJwt(this, orig, !!force); };
    target.__pdSafeJwt = true;
  }

  // ── widget ────────────────────────────────────────────────────
  function loadWidget() {
    return new Promise(function (resolve) {
      if (window.netlifyIdentity) return resolve(window.netlifyIdentity);
      var s = document.createElement("script");
      s.src = WIDGET;
      s.onload = function () { resolve(window.netlifyIdentity || null); };
      s.onerror = function () { resolve(null); };
      document.head.appendChild(s);
    });
  }
  function currentUser(ni) {
    try { var u = ni && ni.currentUser && ni.currentUser(); if (u) patch(u); return u || null; }
    catch (e) { return null; }
  }

  // Resolves with the widget once it has a user (or once it's clear there isn't one).
  // Doesn't call init() itself if the page does it — a second init would make
  // the page run its own sign-in handler twice.
  var ready = loadWidget().then(function (ni) {
    if (!ni) return null;
    return new Promise(function (resolve) {
      var done = false;
      function finish() { if (!done) { done = true; currentUser(ni); resolve(ni); } }
      try {
        ni.on("init", function (u) { patch(u); if (u) markStart(false); finish(); });
        ni.on("login", function (u) { patch(u); markStart(true); finish(); });
        ni.on("logout", function () { try { localStorage.removeItem(START_KEY); } catch (e) {} });
      } catch (e) {}
      if (currentUser(ni)) { markStart(false); return finish(); }   // page already initialised it
      function initIfNobodyDid() {
        setTimeout(function () {
          if (done) return;
          if (currentUser(ni)) return finish();
          try { ni.init(); } catch (e) { finish(); }
          setTimeout(finish, 5000);
        }, 1500);
      }
      if (document.readyState === "complete") initIfNobodyDid();
      else window.addEventListener("load", initIfNobodyDid);
    });
  });

  function renewIfDue() {
    return ready.then(function (ni) {
      var user = currentUser(ni);
      if (!readStored()) {
        // Not signed in: drop any old 8-hour clock, so the next sign-in starts a fresh one.
        try { localStorage.removeItem(START_KEY); } catch (e) {}
        return "";
      }
      if (!user) return "";
      markStart(false);
      if (sessionOver()) { endSession(); return ""; }
      adopt(user);
      if (user.token && msLeft(user.token) > RENEW_WHEN_LEFT_MS) {
        writeCookie(user.token.access_token);
        return user.token.access_token;
      }
      return user.jwt(true);
    }).catch(function (e) { console.warn("[session] renew failed", e); return ""; });
  }

  function forceRenew() {
    return ready.then(function (ni) {
      var user = currentUser(ni);
      return user ? user.jwt(true) : "";
    }).then(function (tok) {
      // The token may have come from another tab's renewal: make sure the cookie has it.
      return tok ? syncCookie(tok, true).then(function () { return tok; }) : "";
    }).catch(function (e) { console.warn("[session] renew failed", e); return ""; });
  }

  // For the gate's "Signing you back in…" page and anything else that needs a good token now.
  window.pdSession = {
    ready: ready,
    ensureFresh: function () {
      return ready.then(function (ni) {
        var user = currentUser(ni);
        if (!user || !readStored()) return "";
        if (sessionOver()) { endSession(); return ""; }
        adopt(user);
        var t = user.token;
        // The gate turned this page away, so the cookie is stale even if the
        // saved token is fine: always push it to the server before reloading.
        if (t && msLeft(t) > MIN_USABLE_MS) {
          return syncCookie(t.access_token, true).then(function (ok) { return ok ? t.access_token : ""; });
        }
        return user.jwt(true);
      }).catch(function () { return ""; });
    },
    renew: forceRenew
  };

  ready.then(renewIfDue);
  setInterval(renewIfDue, CHECK_EVERY_MS);
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "visible") renewIfDue();
  });
  window.addEventListener("online", renewIfDue);

  // Another tab renewed: use its token here too, so this tab never renews with a dead one.
  window.addEventListener("storage", function (e) {
    // Signed out in another tab (including the 8-hour failsafe): follow it here.
    // (Wait a moment first: a renewal that failed on a network error removes
    // the login and this script puts it straight back — that's not a sign-out.)
    if (e.key === STORAGE_KEY && !e.newValue && e.oldValue && !ending) {
      setTimeout(function () {
        if (ending || readStored()) return;
        ending = true;
        clearCookie().then(function () { location.reload(); });
      }, 2000);
      return;
    }
    if (e.key !== STORAGE_KEY || !e.newValue) return;
    ready.then(function (ni) {
      var user = currentUser(ni);
      if (user) adopt(user);
      var s = readStored();
      if (s) writeCookie(s.token.access_token);
    });
  });

  // One retry for /api/ calls that hit an expired token.
  var origFetch = window.fetch;
  window.fetch = function (input, init) {
    var url = typeof input === "string" ? input : (input && input.url) || "";
    var path = url.indexOf(location.origin) === 0 ? url.slice(location.origin.length) : url;
    var isApi = path.indexOf("/api/") === 0 || path.indexOf("/.netlify/functions/") === 0;
    return origFetch.apply(this, arguments).then(function (res) {
      if (!isApi || res.status !== 401 || (init && init.__pdRetried)) return res;
      return forceRenew().then(function (token) {
        if (!token) return res;
        var retryInit = Object.assign({}, init || {}, { __pdRetried: true });
        var h = new Headers((init && init.headers) || (typeof input !== "string" && input.headers) || {});
        if (h.has("Authorization")) { h.set("Authorization", "Bearer " + token); retryInit.headers = h; }
        return origFetch(input, retryInit);
      });
    });
  };
})();
