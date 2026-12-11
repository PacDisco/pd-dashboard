# Staying signed in

## The problem this fixes

Netlify Identity's access token (the `nf_jwt` cookie) expires after **one hour**. The edge gate (`auth-gate.js`) and the `/api` functions both check it. Only the dashboards home page loaded the Identity widget, which is what renews the token. So anyone who stayed inside one dashboard for more than an hour got **"Access denied: Sign in required"**, even though their login was still valid.

## How it works now

- **Dashboard pages keep the token fresh.** `auth-gate.js` adds `<script src="/assets/session-keepalive.js">` to every dashboard page it lets through. That script:
  - loads the Identity widget with no UI
  - renews the token about 15 minutes before it expires, and again whenever the tab becomes visible (for example after a laptop wakes from sleep)
  - writes the new token to `nf_jwt`
  - renews the token and retries once when an `/api/` call comes back 401
- **An expired token on a page load renews itself.** The gate no longer shows "Access denied". It serves a short "Signing you back in…" page that renews the token from the saved login and reloads.
  - If there's no saved login (signed out, or a different browser), it shows "Sign in required" with a link to the home page.
  - It won't reload more than once in 15 seconds, so it can't loop.

People stay signed in on a browser until they press **Log out**, which is how the saved login already behaved. Only the hourly token is renewed automatically.

The home page and Lead Alerts handle their own sign-in and are unchanged.

## Tests

- `npm run test:session`: the gate's behaviour
- `npm run test:session-ui`: in a browser, with the Identity widget stubbed. It checks token renewal, reloading, the "no saved login" case, the loop guard and the API retry.
