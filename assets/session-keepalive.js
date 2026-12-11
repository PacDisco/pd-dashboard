/* /assets/session-keepalive.js
 *
 * Keeps the dashboard login alive on every dashboard page.
 *
 * Why: Netlify Identity's access token (the `nf_jwt` cookie the edge gate and
 * the /api functions check) lasts one hour. Only the home page loaded the
 * Identity widget, which is what renews it, so anyone who spent more than an
 * hour inside one dashboard got "Access denied — Sign in required".
 *
 * What this does (injected into dashboard pages by auth-gate.js):
 *   - loads the Identity widget (no UI) and renews the token ~15 minutes before
 *     it expires, and whenever the tab becomes visible again (laptop sleep);
 *   - writes the fresh token to the `nf_jwt` cookie;
 *   - if an /api/ or /.netlify/functions/ call still comes back 401, renews
 *     once and retries it.
 *
 * The long-lived part of the login (the refresh token) is kept by the widget in
 * this browser until the person signs out, as it always was.
 */
(function () {
  if (window.__pdSessionKeepalive) return;
  window.__pdSessionKeepalive = true;

  var WIDGET = "https://identity.netlify.com/v1/netlify-identity-widget.js";
  var RENEW_BEFORE_MS = 15 * 60 * 1000;
  var CHECK_EVERY_MS = 5 * 60 * 1000;
  var renewing = null;

  function tokenExpiry(token) {
    try {
      var p = JSON.parse(atob(String(token).split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
      return p.exp ? p.exp * 1000 : 0;
    } catch (e) { return 0; }
  }
  function cookieToken() {
    var m = document.cookie.match(/(?:^|;\s*)nf_jwt=([^;]+)/);
    return m ? m[1] : "";
  }
  function writeCookie(token) {
    var exp = tokenExpiry(token);
    var maxAge = exp ? Math.max(60, Math.floor((exp - Date.now()) / 1000)) : 3600;
    document.cookie = "nf_jwt=" + token + "; path=/; max-age=" + maxAge + "; secure; samesite=lax";
  }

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

  var ready = loadWidget().then(function (ni) {
    if (!ni) return null;
    return new Promise(function (resolve) {
      var done = false;
      ni.on("init", function (user) { if (!done) { done = true; resolve(ni); } });
      try { ni.init(); } catch (e) { resolve(ni); }
      setTimeout(function () { if (!done) { done = true; resolve(ni); } }, 5000);
    });
  });

  // Renew now (force) and refresh the cookie. Returns the new token or "".
  function renew() {
    if (renewing) return renewing;
    renewing = ready.then(function (ni) {
      var user = ni && ni.currentUser && ni.currentUser();
      if (!user) return "";
      return user.jwt(true).then(function (token) {
        if (token) writeCookie(token);
        return token || "";
      });
    }).catch(function (e) {
      console.warn("[session] renew failed", e);
      return "";
    }).then(function (t) { renewing = null; return t; });
    return renewing;
  }

  function renewIfDue() {
    var exp = tokenExpiry(cookieToken());
    if (!exp || exp - Date.now() < RENEW_BEFORE_MS) return renew();
    return Promise.resolve(cookieToken());
  }

  ready.then(function () { renewIfDue(); });
  setInterval(renewIfDue, CHECK_EVERY_MS);
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "visible") renewIfDue();
  });

  // One retry for /api/ calls that hit an expired token.
  var origFetch = window.fetch;
  window.fetch = function (input, init) {
    var url = typeof input === "string" ? input : (input && input.url) || "";
    var path = url.indexOf(location.origin) === 0 ? url.slice(location.origin.length) : url;
    var isApi = path.indexOf("/api/") === 0 || path.indexOf("/.netlify/functions/") === 0;
    return origFetch.apply(this, arguments).then(function (res) {
      if (!isApi || res.status !== 401 || (init && init.__pdRetried)) return res;
      return renew().then(function (token) {
        if (!token) return res;
        var retryInit = Object.assign({}, init || {}, { __pdRetried: true });
        // A request that carried an Authorization header gets the new token too.
        var h = new Headers((init && init.headers) || (typeof input !== "string" && input.headers) || {});
        if (h.has("Authorization")) { h.set("Authorization", "Bearer " + token); retryInit.headers = h; }
        return origFetch(input, retryInit);
      });
    });
  };
})();
