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
| `hubspot`, `hot-leads`, `sheets-update`, `flag-lead`, `conversion-metrics` | Admins only (no page in this repo calls them) |
| `flight-tickets` | Unearthed Flight Tickets dashboard |
| `pipeline-sheet` | Pipeline |
| `add-contact` | PD WhatsApp, Unearthed WhatsApp |
| `send-sign-request` | Sign Request |
| `instructors` | Instructors |
| `program-schedule` | Program Schedule |
| `flight-programs` | Flight Programs, for archived programs and create, update and delete. **The active-programs list stays public**, because the student flight portal reads it. |
| `ue-applications` | UE Applications (admin unless granted) |
| `sales-funnel-data` | Sales Funnel, Marketing Performance |
| `marketing-spend` | Reading needs Marketing Performance access, and writing needs admin, outreach or operations. Reading used to be open. |
| `cash-xero-refresh-background` | Only when started by `cash-xero-refresh` (Cash role check), which hands it a one-time run token |
| `enrollment` | Enrollment (full data) or Flights (no payments, phones or addresses). See `enrollment.js` |
| `flight-details`, `flight-documents`, `flights-update` | Flights. See `_shared/flights-access.mjs` |

Tests: `npm run test:api-guard`

## Not covered here

- **Public by design, and unchanged:** `popup-embed`, `popup-submit` and `booklet-request` (the website), the Xero OAuth callback, scheduled jobs, and the Flight Programs active list.
- **Already had their own checks:** everything else uses `verifiedUser` or a role helper (`cash-access`, `checkins-access`, `budget-admin` and so on).
- **Ticket folders:** the Unearthed ticket tool (`flight-tickets`) still shares each student's Drive folder as "anyone with the link". The endpoint now needs a login, but a link that's already been shared works for anyone who has it.
- **The page gate:** `auth-gate.js` reads the login cookie without checking its signature. A forged cookie can open a page's shell, but every data endpoint above verifies the token with GoTrue, so the page loads no data.
