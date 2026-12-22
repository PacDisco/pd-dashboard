# Lead Alerts — admissions phone app

`/lead-alerts/` is an installable phone app (PWA) that pushes a notification the
moment a Pacific Discovery lead does something worth a same-hour follow-up, and
shows a red count of what's new since the advisor last opened it.

## What raises an alert

| Alert | Source | Checked |
|---|---|---|
| **Application started** | new row in Neon `applications` (pd-apply step 1) | every 2 min |
| **Application submitted** | `applications.step2_at` set | every 2 min |
| **Quiz completed** | new row in Neon `quiz_responses` | every 2 min |
| **Parent (from quiz)** | a parent email on the quiz's details page (`quiz_responses.answers.parentEmail`) — its own card, separate from the student's | every 2 min |
| **New lead** | a contact with `company_tag = Pacific Discovery` whose `hs_lead_status` is set to NEW (booklet, popup, Zapier, manual…) | every 2 min |

- pd-apply resets lead status to NEW itself, so a **New lead** alert is dropped if
  the same email already has an application/quiz alert within ±3 hours — one
  ping per action, not two.
- Worst case from action to phone: ~2–3 minutes.
- Going live doesn't flood: the first scan records a baseline and only alerts
  what happens after it.

## The follow-up loop

- Each card shows a countdown to the 60-minute mark, then **Overdue** in red.
- Card buttons: **Copy number** · **Open Aircall** · **HubSpot** · **Contacted**.
  Calls and texts go through the Aircall app, which logs them to HubSpot.
  Open Aircall copies the number first, so she just pastes it in Aircall.
  It opens the app on iPhone (`aircall://`) and Android (by package name,
  `com.aircall`); on a computer the button is greyed out. HubSpot opens the
  contact record. No Aircall API key is needed.
- An alert also closes **automatically** when HubSpot shows a logged
  call/email/meeting after it (`notes_last_contacted`, e.g. Aircall) or the lead
  status moves off NEW.
- One **reminder** push goes out if an alert is still open after 45 minutes
  (`LEAD_ALERTS_REMIND_MIN`, `0` turns it off).
- Header stats: open, overdue, median response time and % inside the hour (7 days).

## Every action, not just "New lead"

Alerts don't depend on a workflow setting Lead Status. The scan also reads
straight from HubSpot (Pacific Discovery contacts only):

| Alert | From | Tier |
|---|---|---|
| **Form submitted** | The contact's latest form (`recent_conversion_date`/`_event_name`): Contact Us, booklet, guide, popups, Facebook lead ads, newsletter, meeting links | by form, below |
| **Replied to our email** | `hs_sales_email_last_replied`, `hs_email_last_reply_date` | hot |
| **New message** | HubSpot inbox threads (WhatsApp, Instagram, chat, Messenger, email) whose latest message is from them | hot |
| **Missed call** | Inbound calls Aircall logged as no answer, busy or voicemail, on our lines | hot |

**Tiers.** *Hot* and *warm* push straight away. *Low* is listed in the app
(labelled "Low priority", never overdue) but not pushed, reminded or put in
the digest. Contact Us is hot. Newsletter sign-ups and meeting links are low
by default (`LEAD_ALERTS_QUIET_FORMS`, comma-separated, default
`newsletter,meetings link`; a contact form is never quiet). Quiz and
application forms are skipped here because they already alert from our own
tables.

**No double alerts.** A workflow's "New lead" ping within 3 hours of any of
these for the same email isn't stored. Several alerts for one person show
as one card, and a scan's summary push counts people, not alerts.

**Closing.**
- Replies, calls and forms close when HubSpot shows a contact logged more
  than a minute after the alert. The minute stops the missed call or reply
  itself from closing it.
- Messages close only when the inbox thread has a reply from us after
  theirs, because their own message also moves "last contacted".

**Go-live.** These sources start from the moment the new code first runs
(`actions_since` in `lead_alert_state`), so deploying doesn't fire a
day's worth of old forms and messages.

**Settings and scopes.**
- `LEAD_ALERTS_INBOX_IDS`: inbox ids whose every thread counts, even from
  contacts without the Company Tag (e.g. the WhatsApp inbox).
- `LEAD_ALERTS_CALL_LINES`: words in Aircall call titles that mark our lines,
  default `Pacific Discovery`.
- HubSpot private app needs: `conversations.read` (inbox) and read access to
  calls, on top of contacts.

## Texts (Aircall)

Aircall logs every text it sends or receives on the HubSpot contact, as a "communication":

- An incoming one reads "SMS Received from … on <line>".
- An outgoing one reads "SMS Sent by … on <line> to …".

The scan reads these every 2 minutes. A **received** text raises a **Texted us** alert, with the message itself shown on the card, when either:

- the contact is tagged Pacific Discovery, or
- the line name matches `LEAD_ALERTS_CALL_LINES`. A number with no contact then shows as "Unknown texter".

The alert closes once we text them back (an "SMS Sent" to the same contact after it), or when Megan taps Contacted. Their own texts moving "last contacted" never close it. WhatsApp messages logged by Aircall work the same way.

Coverage has a **Text message** row that lists incoming texts that got no alert. If the private app lacks access to communications, the Texts source and Coverage show a "HubSpot texts" error; add the scope HubSpot asks for.

## Not a lead (instructors, staff…)

Inbox mail to **instructors@** and **operations@** never alerts, even from a contact tagged Pacific Discovery. Those inboxes are listed in `LEAD_ALERTS_SKIP_INBOX_IDS`, which defaults to `599175187,543610648`.

Instructors, staff, suppliers and the like aren't leads, so they shouldn't take up the advisor's time or count in the stats.

- **Automatic:** a HubSpot contact with an **Instructor Type** (Prospect, Returning, Guru, Blacklist) never raises an alert. Neither does one whose Lead Status is in `LEAD_ALERTS_NOT_LEAD_STATUSES`, which defaults to `Potential Employee`. If HubSpot flags someone who already has an open alert, the scan closes it as "Not a lead".
- **By hand:** every card has a **Not a lead?** link. The advisor picks Instructor, Staff, Supplier or agent, Other brand, Spam or test, or Other. This:
  - closes all of the person's alerts (matched by email or HubSpot contact),
  - ends their follow-ups and completes the HubSpot tasks,
  - stops any further alerts for them.
- **Left out of the numbers:** the To do stats, the report and coverage all skip them. The report says how many people were left out.
- **Restore:** use the link from the Done tab. Restoring also overrides HubSpot's Instructor flag for that person, which helps with an instructor who is also a parent.
- Nothing is written to HubSpot. Stored in `lead_alert_not_leads`.

## Paid, and muting for a week

People who've paid the application fee or more still show, with a green **Paid**
chip and a **Mute for 1 week** button on their cards and follow-ups.

**Who counts as paid** (checked every 2 minutes), by either:

- **pd-apply:** `applications.paid_at` is set, or the deposit is paid or
  processing, and the application isn't withdrawn.
- **HubSpot:** they're on a deal in one of the five season pipelines, at any stage
  except Closed Lost or Cancelled (the first stage is "Application Fee
  Received"). This covers wires and anything paid outside pd-apply, and parents
  associated with the deal.

A quiz parent counts as paid when their student has. A payment stops counting
once the trip's season is over (Spring: end of June, Summer: end of September,
Fall: end of December of the travel year; no travel year: 12 months).

**Muting**

- Hides all their cards and follow-ups, for everyone using the app, for 7 days.
  No pushes, reminders or red-bubble counts, **including for new replies, texts
  and missed calls**. A student and their parent are muted separately.
- Muted people are listed at the bottom of To do and Follow-ups, with **Unmute**.
- When it ends, anything still open is back in To do, with new activity from that
  week, and its hour starts again. One "still waiting" reminder goes out 45
  minutes later, and follow-ups that came due during the mute ping then.
- Follow-ups and HubSpot tasks aren't changed.
- If the deal is cancelled or the application withdrawn, the mute ends early.
- `POST /api/lead-alerts/mute { id, undo }`. Stored in `lead_alert_mutes`, copied
  to `muted_until` on their `lead_alert_events`.

## Coverage check

In the report, **Coverage · last 7 days** lists every action a lead took and
whether it got an alert. It looks wider than the scan on purpose:
- Pacific Discovery forms on contacts **missing the Company Tag**.
- Inbox messages from senders with **no Company Tag**.
- Quiz and application rows straight from our tables.

Each miss shows who, what, when and **why** (e.g. "Contact isn't tagged
Pacific Discovery"). Actions from the last 10 minutes show as "just now",
since the scan hasn't run yet. Nothing from before a source went live
counts. API: `POST /api/lead-alerts/coverage { days }`.

## Notes

Notes belong to the **person**, not one alert, and are kept for good:
- Every card for that person shows the newest note, with **All n notes**.
  Follow-up cards and the Contacted form show the history too.
- **＋ Add note** on any card. The Contacted / Done / Set follow-up form has
  a note field. When a follow-up is set, its note also goes into the HubSpot
  task.
- Each note is also saved to the HubSpot contact as a note ("— Megan via Lead
  Alerts"), so it lives in the CRM.
- Notes written on follow-ups before this existed are included.
- The **AI overview** gets every note (ours, plus HubSpot notes from anyone).
  It's told notes matter most, and a new note means the overview is
  rewritten. Our own notes copied to HubSpot aren't sent twice.

## Report (all time)

The chart button in the header opens the report. It counts **people**, not
alerts, over **All time** (since Lead Alerts started), the last 30 or 90
days, or this year. A person belongs to the period of their **first** alert.

- **Headline**: people, % contacted, median time to first contact, % within 1
  hour (timed from the start of the viewer's hours), % reached (spoke to them
  or they replied), % who applied, % who paid.
- **Does speed matter?**: the same outcomes split by how fast the first
  contact came (within 1 hour, 1–4 hours, 4–24 hours, over 24 hours, never).
- **By source**: where people came in (quiz, application, or HubSpot new lead
  plus its source, e.g. Paid social).
- **What the first contact was**: texted, called with no answer, logged in
  HubSpot, and so on.
- **How leads were closed** and **Follow-up discipline**: follow-ups set, done,
  done on time (within a day of due), overdue now, ticked off in HubSpot.
- **By week** (or by month for ranges over 6 months).
- **Download CSV**: one row per person with every field above, for Sheets.
  Cells starting with `=`, `+`, `-` or `@` get a leading `'` so a spreadsheet
  can't run them as formulas.

Applied, interviewed and paid come from `applications` (step2_at,
interview_at, paid_at), matched by email, counting applications started from
2 hours before the person's first alert. They're followed to today, so recent
weeks look lower until people have had time to decide. Outcomes and close
reasons only exist from when follow-ups went live. Earlier alerts have
response times only.

## AI overview

Every new lead's card shows a short **AI overview**: a headline, what they've
done and when, what they're interested in, past contact with us, things to
watch (already applied, no reply after several tries, out of market, no
phone), and a suggested first text with a **Copy** button. Other cards have an
**AI overview** button.

- **Built from**: their alerts, what admissions logged (outcomes, follow-ups,
  notes, close reasons), quiz answers, applications (program, term and
  progress only; **never the application answers**, which can hold medical
  details), and HubSpot: the contact record (source, visits, conversions,
  last contacted, sequences, country), deals with stage names, and the 15
  most recent notes, calls, emails (subject only) and meetings.
- **Cached per person** in `lead_alert_overviews`, and rewritten the next time
  it's looked at after something new happens (a new alert, a contact or
  follow-up logged). **Refresh** forces it. The scan writes overviews for new
  leads straight away, so they're ready when the advisor opens the app.
- If Claude fails, the last overview stays. A HubSpot part that's refused
  (e.g. a missing scope) is skipped and the rest still works.
- **Setup**: `ANTHROPIC_API_KEY` (already used by invoices). Model:
  `LEAD_ALERTS_AI_MODEL`, default `claude-haiku-5-5`. HubSpot scopes for the
  activity part: `crm.objects.contacts.read`, `crm.objects.deals.read`, plus
  read access to notes, calls, emails and meetings.
- The prompt tells Claude to use only the data, never guess, and treat
  everything people typed as information, not instructions.

## Duplicates: one person, one card

The same person often triggers several alerts close together (a Facebook lead
ad, then the quiz 4 minutes later). They're treated as one person when they
share an **email** (any case). Phone numbers aren't used to match people,
because leads type them differently on different forms.

- **One card**: a person's open alerts fold into the most important one
  (application submitted > started > quiz > new lead; newest on a tie), which
  lists the others under **Also: …**. Its hour runs from the **earliest** alert.
  The folded alerts only show under **All**.
- **One notification slot**: each alert still notifies, but they share a
  per-person tag, so the second replaces the first on the lock screen.
  Reminders and the "while you were off" digest list each person once.
- **One contact covers them all**: Contacted on the card closes every open
  alert for that person, completes any follow-up already running for them, and
  starts one follow-up chain. Closing a lead closes it for the person. Undo
  reopens all of them.
- **One "Set follow-up"**: if HubSpot closes several of a person's alerts from
  one logged call, only their most important alert asks for the next follow-up.
- Stats count people, not alerts.
- The existing rule still applies: a HubSpot "New lead" ping within 3 hours of
  an application or quiz alert for the same email isn't stored at all.

## Follow-ups (the admissions playbook)

Every contact ends by setting the next follow-up, or by saying why there isn't
one (the "Lead follow-up playbook" doc).

- **Contacted** opens a sheet: *what happened* (Texted · Called, no answer ·
  Left voicemail · Spoke to them · They replied · Emailed) and the **next
  follow-up**: what (Call · Text · Call + text · Call parent · Text parent ·
  Email), when, and an optional note. It can't be saved without one or the
  other.
- The next step is **pre-filled from the playbook track** for that alert type:
  new lead and quiz → track A, application started → B, application submitted
  (fee unpaid) → C. A parent named on the quiz → track P (Parent): call first on
  day 0, then text (day 1), call (3), email (7), call (10), decide (14). The
  parent's follow-ups are HubSpot tasks on the parent's own contact, which
  pd-apply creates and links to the student with the "Parent" label. A day-based follow-up lands at 10am that day. Quick picks:
  Playbook · Tomorrow · In 3 days · Next week, or any date and time.
- **No next follow-up** needs a reason: Interview booked · Applied · Paid · Not
  interested · Unresponsive (day 14) · Out of market · Wrong number. That
  closes the lead's chain.
- Each follow-up becomes a **HubSpot task** on the contact (due date, CALL /
  EMAIL / TODO type, high priority, owned by the advisor's HubSpot user, with
  the note, the last outcome and the playbook step in the body).
- **Follow-ups tab**: Due now · Later today · Coming up. **Done** on one asks
  the same two questions, completes its HubSpot task and sets the next.
- When a follow-up comes due, the person who set it gets **one push** ("Follow-up
  due: Jane Doe — Call"), only inside their hours. One that came due overnight
  pings when their hours start.
- **Contact logged by HubSpot** (an Aircall call closes the alert by itself), or
  a follow-up's task **ticked off in HubSpot**: the lead stays in **To do** as
  "No next follow-up set" with a **Set follow-up** button until one is set or
  it's closed. Alerts handled before this feature went live are left alone.
- **Undo** on a contacted alert drops the follow-up it set and deletes its
  HubSpot task.
- If HubSpot refuses the task (no contact yet, missing scope) the follow-up is
  still saved and still pings. The card says "Not in HubSpot tasks: …".

**HubSpot private app scopes** needed for tasks: `crm.objects.contacts.write`
(tasks are written against contacts) and `crm.objects.owners.read` (to assign
the advisor). The advisor's dashboard email must match her HubSpot user email
for the task to be assigned to her. Otherwise it's created unassigned.

## Available hours (default 24/7)

Tap the **On / Off** bar under the header to set your hours: Always on, or a
start–end time per day (presets: weekdays 9–5, every day 8am–8pm, copy Monday
to all), in your phone's time zone. Each person on the app has their own hours.

- **Outside your hours** nothing is pushed to your phones. Alerts still land in
  the app, and you can open it any time.
- **When your hours start**, within ~2 minutes you get **one** "While you were
  off" notification listing every alert that came in while you were off and is
  still open (e.g. "While you were off: 4 leads waiting — 1 application,
  2 quizzes, 1 new lead"). Anything already marked contacted, or closed by
  HubSpot activity overnight, is left out.
- **The 60 minutes for those start when your hours do**, not at 2am: the card
  says "Came in off-hours · due 10:00 AM", overdue and the response stats use
  that time, and the 45-minute reminder comes 45 minutes into your day.
- Saving hours that switch you on right now sends the digest straight away.
- Blocks can cross midnight (e.g. 20:00 → 02:00). Use 11:59 PM for "until midnight".
- Reminders are per person, so two advisors with different hours each get their own.

## The red bubble

- **In the app**: alerts that arrived since the app was last opened (or brought
  back to the foreground).
- **On the app icon**: the same count, set by each push via the Badging API.
  iPhone (installed to Home Screen) shows the number; Android Chrome shows a dot
  or the notification count depending on the launcher.
- **On the dashboards landing page**: the Lead Alerts tile has the usual
  coral bubble (TILE-BADGES.md).

## Setup (once)

1. **VAPID keys** — run `npx web-push generate-vapid-keys` and add to Netlify
   env vars (Functions scope):
   - `VAPID_PUBLIC_KEY`
   - `VAPID_PRIVATE_KEY`
   - `VAPID_SUBJECT` = `mailto:admissions@pacificdiscovery.org`
   Never change the keys afterwards — every phone would have to re-enable.
2. Optional: `LEAD_ALERTS_TZ` (default `America/Los_Angeles`) — the zone used for
   "follow up by 3:45 PM" in notification text. `LEAD_ALERTS_REMIND_MIN` (default 45).
3. Deploy. Tables create themselves (schema in `MIGRATION-lead-alerts.sql`).
   Uses existing `NETLIFY_DATABASE_URL` and `HUBSPOT_TOKEN`.
4. Give the advisor access to **Lead Alerts** in the admin access screen
   (default roles: admin, admissions).

## Installing on a phone

**iPhone (iOS 16.4+)** — open `dashboard.pacificdiscovery.org/lead-alerts/` in
**Safari** → Share → **Add to Home Screen** → open it from the Home Screen →
sign in → **Turn on notifications** → Allow. Push does not work in a Safari tab,
only from the Home Screen app. Check Settings → Notifications → Lead Alerts has
Badges on.

**Android** — open the same URL in **Chrome** → sign in → **Turn on
notifications** → Allow → menu → **Install app / Add to Home screen**.

Use **Send a test notification** at the bottom of the app to confirm.

## How it's built

- `lead-alerts/` — the app shell (`index.html`), `sw.js` (push, badge,
  offline shell), `manifest.webmanifest`, icons. Excluded from the edge auth gate
  (netlify.toml) and from `_redirects` Role= rules (build-manifest
  `PUBLIC_SHELL_SLUGS`) so the installed app always loads; it signs in with
  Netlify Identity and sends a Bearer token.
- `netlify/functions/lead-alerts.mjs` — `/api/lead-alerts[/seen|handled|followup|followup-done|mute|note|report|coverage|overview|subscribe|unsubscribe|prefs|test|scan]`;
  every call verifies the Identity token and Lead Alerts access.
- `netlify/functions/lead-alerts-scan.mjs` — scheduled `*/2 * * * *`.
- `netlify/functions/_shared/lead-alerts.mjs` — sources, de-dupe, push, hours/digest, follow-ups (playbook
  tracks, HubSpot tasks, due pushes, task sync), storage.
- `netlify/functions/_shared/lead-alerts-insights.mjs` — the all-time report + CSV, the coverage check, and the AI overview.
- `netlify/functions/_shared/lead-alerts-hours.mjs` — the available-hours rules (pure).
- Pushes are re-checked against dashboard access at send time; a person who
  loses access has their phones removed. Dead subscriptions (404/410) are removed.

## Tests

- `npm run test:lead-alerts` — pure logic, including the hours rules (DST, overnight blocks)
- `npm run test:lead-alerts-ui` — the app at phone size in headless Chromium
- `npm run test:lead-alerts-db` — the full scan against a scratch PostgreSQL
  (needs `DATABASE_URL` and `npm i pg`; instructions in the file)
