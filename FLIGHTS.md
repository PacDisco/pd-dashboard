# Flights dashboard: flight form details and tickets

The PD **Flights** dashboard (`/flights/`) shows each student's flight details from the student portal form, and lets the travel agent (or PD) upload tickets and itineraries. Uploaded tickets appear in the student's portal straight away.

## What's on the page

The table has Student Name, PD Program, Pipeline, Travel Year and Stage, then:
- **Arrival Window**: a date, plus from and to times
- **Arrival Airport**
- **Departure Date**
- **Departure Airport**
- **Flight Form** and **Tickets**

The team sets the four arrival columns. Each is editable per student and saves when you leave the cell. The window only saves once it has a date and both times, and the end has to be after the start.

Each program's tab has a **Program arrival details** bar with the same fields. Press **Apply to all N** to set them for every student in that program.
- A field where students currently differ is marked "varies by student". Leave it blank to keep their individual values.
- If applying would replace a value set for an individual student, it asks first.

**Times are local time at the airport.** "8:00" means 8am in Nadi, whoever types it and wherever they are. They're stored as that wall-clock time with a Z and always read back in UTC, so no timezone shifts them, on the dashboard or in the portal.

HubSpot deal properties:
- `program_arrival_window_start` and `program_arrival_window_end` (date and time)
- `program_arrival_airport` (text)
- `program_departure_date` (date)
- `program_departure_airport` (text)

`/api/flights-update` takes `{ dealId | dealIds, properties: {...} }`, or the older `{ dealId, field, value }`. The student portal shows these values, and Flights-only logins get them too.

The older editable flight-number and flight-time columns, Contact Emails and the summary cards have been removed. Their HubSpot properties are untouched.

- **Flight Form** column, one of:
  - **Complete**: form submitted and the passport photo accepted
  - **Photo checking**: the automated check hasn't finished yet
  - **Photo not accepted**: the student has been asked for a new photo
  - **Not submitted**
  - **No student contact**: no contact on the deal could be identified as the student
- **Tickets** column: how many files are uploaded, with **Upload** or **Manage**.
- **View details** opens a panel showing:
  - title, passport name, date of birth, sex, passport number (in full), country and expiry
  - the passport photo (opens a short-lived private link)
  - airports, frequent flyer numbers, meals and seating
  - **Copy for booking**, which copies everything as plain text for a booking or email
- **Tickets & itineraries** in the same panel:
  - drop or choose PDF, JPG or PNG files, up to 4 MB each (several at once is fine)
  - **Open** or **Remove** each file
  - **Remove** takes a file off the student's portal, but the HubSpot note and file stay as a record

## Where things are stored

| What | Where |
|---|---|
| Flight form answers | The **student's contact**, written by the student portal (see `FLIGHT-DETAILS.md` in pd-student-portal) |
| Which contact is the student | The deal's contact labelled **Student**. If none is labelled, the only non-parent contact. If there are several, the one whose name appears in the deal name. |
| Tickets | Private HubSpot Files in `/flights/tickets`. They're listed on the **deal** in `flight_documents` (JSON), and each upload also adds a note with the file attached to the deal. |

The student portal reads `flight_documents` for the student's selected enrolment, so tickets belong to that trip and not to the student generally.

**Required HubSpot deal property:** `flight_documents`, multi-line text. Uploads fail until it exists.

## Access (and the travel agent)

`/api/flight-details`, `/api/flight-documents` and `/api/flights-update` all check the login with Identity (`_shared/flights-access.mjs`). The rule is the same as for opening the page: admin, the person's dashboard grants, or the dashboard's `allowedRoles`.

To give xtravel access: invite their login, then go to **Manage access → Dashboard access** and tick **Flights** only.

`/api/flights-update` used to accept edits from anyone, with no login. It now needs a login with Flights access.

`/api/enrollment`, which this page and the Enrollment dashboard load students from, now also checks the login (see "WHO MAY CALL THIS" in `enrollment.js`):
- **Enrollment dashboard access:** everything, as before.
- **Flights access only** (e.g. the travel agent): the student list without payments, phone numbers, home addresses, T-shirt sizes or drop notes. The Flights page doesn't use any of those.
- **Anyone else:** 401 if not signed in, 403 if signed in without either dashboard.

The response is now `Cache-Control: private, no-store`. It used to be `public, max-age=60`, which let shared caches serve it to anyone.

## Files

- `flights/index.html`: columns, the details panel and uploads
- `netlify/functions/flight-details.mjs`: `/api/flight-details`
- `netlify/functions/flight-documents.mjs`: `/api/flight-documents`
- `netlify/functions/_shared/flight-data.mjs`: mapping and validation, with no network calls
- `netlify/functions/_shared/flights-access.mjs`: the login and access check
- `netlify/functions/flights-update.js`: now login-checked
- `netlify/functions/enrollment.js`: now login-checked, with a reduced response for Flights-only users
- `netlify/functions/_shared/api-access.mjs`: shared "which dashboards may this person use" check for `/api/*`
- `test/flight-data.test.mjs`: run with `npm run test:flights`

The Unearthed ticket tool (`ue-flights/`, `flight-tickets.js`) is unchanged.
