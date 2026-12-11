# API security: who can call what

`/api/*` and `/.netlify/functions/*` **don't go through `auth-gate.js`**. A dashboard page being gated doesn't protect the functions it calls. Each function has to check the caller itself.

## The check

`netlify/functions/_shared/api-guard.mjs`:
- `guardRequest(req, endpoint)` for v2 functions, and `guardEvent(event, endpoint)` for v1 ones.
- It verifies the Identity token with GoTrue (`_shared/identity.mjs`), so a forged cookie doesn't work.
- The caller must be allowed to open **at least one dashboard that uses that endpoint**. That's the same rule as opening the page: admin, the person's own grants, or else the dashboard's `allowedRoles`.
- `ENDPOINT_DASHBOARDS` in that file is the list of which endpoint serves which dashboards.
- An endpoint with no dashboards listed is admin-only. An endpoint that isn't on the list is refused.

Responses with personal data are `private`, never `public` or `s-maxage`. A shared cache must never hand one person's response to someone else.

## Locked down

| Endpoint | Who can call it |
|---|---|
| `jotform` (form submissions) | Weekly Check-ins, Instructor Field Reports, Student Uploads, Sign Inbox |
| `stripe` | Stripe dashboard |
| `stripe-unearthed` | Unearthed Stripe dashboard |
| `contacts`, `search-contacts` | Contacts dashboard |
| `contact-lookup` | Student Uploads |
| `hubspot`, `hot-leads` | Admins only (no page in this repo calls them) |
| `enrollment` | Enrollment (full data) or Flights (no payments, phones or addresses). See `enrollment.js` |
| `flight-details`, `flight-documents`, `flights-update` | Flights. See `_shared/flights-access.mjs` |

Tests: `npm run test:api-guard`

## Still open (next batch)

`flight-tickets` (Unearthed), `sheets-update`, `pipeline-sheet`, `add-contact`, `send-sign-request`, `flag-lead`, `instructors`, `program-schedule`, `flight-programs`, `ue-applications`, `sales-funnel-data`, `conversion-metrics`, `cash-xero-refresh-background`.

Public by design, and unchanged: `popup-embed`, `popup-submit` and `booklet-request` (the website), the Xero OAuth callback, and scheduled jobs.
