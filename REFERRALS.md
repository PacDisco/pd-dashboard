# Referral form

A separate form at **apply.pacificdiscovery.org/refer** for anyone to refer a
future student: past or current students, parents, counselors and partners,
and staff or instructors. It's edited, and its referrals are tracked, in the
dashboard at **Apply Form → Referral form** (`/apply-form/referral.html`). It
uses the same draft → publish → versions model as the application and the quiz.

## Set-up (dashboard)

1. Run `MIGRATION-referral.sql` in Neon. It's idempotent and creates the `referrals` table.
2. Open **Apply Form → Referral form → Set up the referral form**.
3. Go to **HubSpot → Set up HubSpot properties & association label**. This creates
   the `pd_referral*` contact properties and the contact↔contact label
   “Referred by” / “Referred”.
4. Go to **HubSpot → Create in HubSpot** to create the HubSpot form the referrer is submitted to.
5. Publish. Nothing shows on `/refer` until the pd-apply side (below) ships.

## What one referral does

| | Referrer | Referred person |
|---|---|---|
| HubSpot contact | created or updated | created or updated |
| How | **HubSpot form submission with the visitor cookie** (`hutk`), so Original Source is their real channel | **CRM API, no cookie**, so the referrer's browsing isn't credited to their friend |
| Properties | name, email, phone, `company_tag`, `pd_referrer_type`, `pd_referrals_made` (one line appended per referral), plus any field mapped on page 1 | name, email, phone, `company_tag`, `hs_lead_status` (setting), `pd_referred_by`, `pd_referred_by_email`, `pd_referrer_type`, `pd_referral_date`, `pd_referral_details` (every answer), the optional “how did you find us” property, plus any field mapped on page 2 |
| Never | overwrites lifecycle stage backwards, lead status, or owner | the same |

Then **referred → referrer** are associated with `settings.associationLabel`
(default “Referred by”). Each referral is one row in `referrals`.
`referralContacts(schema, values)` in `apply-form/referral-kit.mjs` builds
both property sets, so the dashboard and pd-apply can't drift.

## pd-apply side (still to build)

What pd-apply needs, and what the dashboard already expects:

- **Copy** `apply-form/referral-kit.mjs` to `pd-apply/public/referral-kit.mjs`.
  From then on, `npm run sync:form-kit` keeps the two copies in step.
- **`GET /refer`**: render the PUBLISHED `apply_forms` row `pd-referral` through
  `publicReferral()` and form-kit's `renderStep`, as two pages (`referrer`, then `friend`).
  - Prefill from the query string: `?type=` (a `referrerType` option), `?email=`, `?first=`, `?last=`.
  - `?preview=1` saves nothing and sends nothing.
  - Thank-you screen: `thanksTitle` and `thanksBody`. The `anotherLabel` button
    clears page 2 and keeps page 1.
- **`POST /api/referral`**:
  - Validate with `validateStep` (both steps) plus `referralErrors()`.
  - Add a honeypot and a rate limit per IP, as on the quiz.
  - Insert into `referrals`, then sync HubSpot as in the table above, recording
    `sync.{referrer, referred, association, form, email}` as `{ ok, error?, at }`.
  - Set `referred_existed` when the referred email was already in HubSpot.
  - Email `settings.notifyEmails` if it's set.
- **`POST /api/referral/resync`** `{ id, force }` with the `x-apply-key` header:
  re-run the HubSpot sync. The dashboard's **Resend** button calls this.
- Use the attribution kit on `/refer` exactly as on the quiz. It's stored on
  the row and describes the **referrer's** visit.

# Referral links (students and alumni)

Each student or alum gets a personal link like `apply.pacificdiscovery.org/r/sam-k7q2`.
Managed at **Apply Form → Referral form → Referral links** (`/apply-form/referral.html#links`).
The pages and logic live in pd-apply (`_lib/referral-links.mjs`); this dashboard
edits the rewards and wording, lists everyone, and records payouts.

## Set-up

1. Run `MIGRATION-referral-links.sql` in Neon, after `MIGRATION-referral.sql`. It's idempotent.
2. Open **Referral form → HubSpot → Set up HubSpot properties & association label**.
   This adds `pd_referral_code` and `pd_referred_by_code` alongside the existing
   `pd_referred_by*` properties and the "Referred by" contact↔contact label.
3. Open **Referral links → Rewards & wording**. Set the referrer reward, the friend
   discount and the wording, then save. Changes go live straight away; there is no publish step.
4. Deploy pd-apply. Then send students to `https://apply.pacificdiscovery.org/referrals`.

## How it works

| Step | What happens |
|---|---|
| Student asks for a link at `/referrals` | They qualify if their HubSpot deal is at **Deposit Paid** or later in a PD program pipeline (Summer, Fall/Spring Semester, Fall/Spring Mini Semester). PD Applications, lost and cancelled deals don't count. A parent on the deal (Parent label only) doesn't count. A deposit on their pd-apply application also counts. If they qualify, they get a 30-minute sign-in email. If not, they get an email saying we couldn't find their trip, with reply-to admissions. The page shows the same message either way, so it never reveals who is a student. |
| Their page | Shows their link, an editable share message (WhatsApp, text, email, copy), visits, the friends they've referred (first name + initial) and reward status. The session lasts 30 days. |
| Friend opens `/r/<code>` | The invite page shows the friend discount and stores the code in the `pd_ref` cookie (`.pacificdiscovery.org`, 90 days, most recent link wins). Its buttons carry `utm_medium=referral`, so the HubSpot source is **Referrals**. |
| Friend takes the quiz or starts an application | A row is added to `referrals` (`source = 'link'`). The application is marked `enrolment.referral`, which **turns off the pay-in-full discount** (on the acceptance page, in the emails, and for paying the balance off early). The two-instalment discount still applies. The friend's contact gets `pd_referred_by`, `pd_referred_by_email`, `pd_referred_by_code`, `pd_referral_date` and `pd_referral_details`, and is associated to the referrer ("Referred by"). The referrer gets `pd_referral_code` and a line in `pd_referrals_made`. If an application was started, admissions is emailed to **take the friend discount off the HubSpot deal** before accepting them. Nothing changes the deal amount automatically. |
| Friend pays the deposit | Shown as **Enrolled (deposit paid)**. No reward yet. |
| Friend's tuition is paid in full | The hourly run in pd-apply (or **Check for new payments now**) marks the reward **Due**, emails admissions, and (if switched on) emails the referrer. Paid in full means pd-apply has no payments left open, or the friend's HubSpot deal is at **Closed Won**, or the payments logged on the deal add up to its amount. |
| You pay the reward | Pay it outside the dashboard (Wise, gift card, trip credit). Then use **Mark paid** to record the amount, a note and who paid it. **Won't pay** needs a reason. |

## Rules built in

- No self-referrals.
- One referrer per friend. A second link for the same friend is recorded as "Referred by someone else first" and never rewarded.
- "Already a contact" flags friends who were in HubSpot before they used the link. Check that they're really new before paying.
- An existing `pd_referred_by_email` on a contact is never overwritten.
- **Turn off** stops a link working and signs that person out.
- **Give someone a link** creates a link for anyone, for example an alum using a different email. **Email link** sends them a sign-in that lasts 7 days.

## Parents, agents, advisors and instructors

Each link has a type: **Student / alum**, **Parent**, **Agent**, **Advisor** or **Instructor**.

- **Parents:** a parent on a deal (Parent label) doesn't qualify on their own. Add them with **Give someone a link** (type Parent), or in bulk with a seed like `SEED-referral-codes-outreach-2026-12.sql`. Their reward, friend discount and wording are set under **Rewards & wording → Parent** (defaults: $500 fixed reward, $500 friend discount). Their invite page says "{referrer}'s family traveled with Pacific Discovery".
- **Advisors** (gap-year and college advisors): **no referral fee, and their students get no referral discount**, so they keep the usual discounts, including pay-in-full. This is built in: the dashboard has no amount fields for advisors, and a rate set anywhere is ignored. Their link records that the student came from them, and their referral page shows each student's progress (with no reward column). When a student pays in full, the referral is closed as "No reward": no "due" alert goes out, and the advisor gets a short thank-you saying the student is going, if **Email the referrer…** is on. Add their company like an agency ("Holly B. from Interim Programs recommends…"). By default advisors can edit their own invite page, as agents can.
- **Adding them:** students qualify automatically. Parents, agents, advisors and instructors are added under **Referrers & links → Give someone a link**. Pick the type, add the agency or company for agents and advisors, and they sign in at `/referrals` with that email. **Edit** changes someone's type, agency, name or rate.
- **Rewards by type**, set under **Rewards & wording** with the Student / Agent / Instructor buttons:
  - Students: a fixed reward.
  - Agents: a **% of tuition paid** or a fixed amount. The default is 10%.
  - Instructors: a fixed bonus. The default is $250, or you can choose a %.
- **Per-agent override:** set a rate when you add or edit an agent whose MoU differs, e.g. 12% or $750 fixed. "Commission" on the Referrers list shows *own rate* or *default*.
- **How a % is worked out:** from the tuition the family **actually paid** when it's paid in full. That's the payments logged on their HubSpot deal plus pd-apply's record, with card surcharges excluded. It falls back to the deal amount if nothing is logged. The working is saved with the reward (e.g. "10% of $8,800 paid") and shown in the dashboard and the admissions email.
- **Friend discount by type:** **agents' and advisors' students never get one** (built in; the dashboard has no field for it). Instructors default to $500. With $0 there's no discount and the student **keeps the pay-in-full discount**. Above $0, the discount replaces the pay-in-full discount, as it does for student referrals.
- **Wording by type:** an agent's invite says "Heleen V. from Weg-Wijs recommends Pacific Discovery". An instructor's says they lead Pacific Discovery programs. Invite pages never mention the reward or commission.
- **Emails:** admissions gets "Commission due" or "Referral bonus due". The agent gets "Your $880 commission is on its way; it will be paid under your agreement".

## Materials (files, links and texts for referrers)

Go to **Referral links → Materials** and click **Add material**. Each item is one of:

- **Upload a file** (PDF, image, slides; up to 4 MB). It goes to HubSpot's **File Manager** in the folder `/referral-materials`, set as *public but not indexed*. The HubSpot private app needs the **files** scope.
- **A link**, e.g. Canva templates, a Google Drive folder or Dropbox. Use this for anything over 4 MB, for video, or for things referrers should edit. Make sure anyone with the link can view it.
- **Text to copy**, such as an email or a social caption. `{link}`, `{referrer}`, `{org}` and `{discount}` are filled in for each person.

**Shown to** decides which referrer types see it: Student / alum, Parent, Agent, Instructor. If none are ticked, everyone sees it. Use ↑ ↓ to change the order. **Hide** keeps it on the list without showing it. **Delete** takes it off the list, but the file stays in HubSpot.

Every referrer's page (`/referrals`) shows a **Materials** section: their **QR code** (PNG or SVG of their own link, for flyers and booth signs), then the files, links and texts for their type. Downloads go through `/api/referral-link/material?id=…`, which counts them; the count is the **Downloads** column.

## Emails to referrers

**Referral links → Emails** sends a personal email to each referrer, written in the dashboard and sent by pd-apply from the admissions mailbox. Replies go to admissions@.

1. Tick the referrer types (none = everyone). The number next to each type shows who will get it.
2. Write the subject and the email in plain text. Links become clickable. You can use these placeholders: `{first_name}`, `{link}` (their referral link), `{page}` (a one-click sign-in to their referral page, valid 7 days), `{org}` (" from Agency"), `{reward}` and `{discount}`.
3. Click **Preview** to see how many people it goes to and how it looks for one of them. **Send me a test** sends a `[TEST]` copy to you.
4. Click **Send to N…** and confirm. It sends in the background, one email at a time; **Sent emails** shows progress. **Stop** halts sending part-way, and **Reuse** copies an old email into the editor.

Turned-off links are skipped. Every email has an unsubscribe link and a one-click `List-Unsubscribe` header. Anyone who unsubscribes shows "No emails" under Referrers & links and is left out of future sends; their referral link still works. Each email is capped at 2,000 people, because Google Workspace sends about 2,000 a day. If a send is interrupted, the hourly run in pd-apply finishes it, and no one gets it twice.

## Activity

**Referral links → Activity** shows what referrers have been doing over 7 days, 30 days, 90 days or 12 months. You can filter it by referrer type.

- **Totals:** active referrers (anyone who signed in, shared or downloaded something), link visits, shares, downloads, people referred, enrolled, and how many have **never signed in**.
- **Where visits come from:** the site the link was clicked on, such as WhatsApp, Instagram, Facebook, email or Google. Many messaging apps hide this, so those visits show as direct.
- **How they share:** which buttons they use on their page (copy link, WhatsApp, text, email, the phone's share menu, ready-made texts).
- **Referrers:** each person's last active date and their counts for the period. You can sort by last active, most referrals or most visits, or show **Quiet 60+ days**. Click a row, or **Activity** under Referrers & links, to see that person's full history.
- **Latest activity:** a feed of everything, e.g. "Sam's link was opened from WhatsApp", "Heleen downloaded 'Agent flyer'", "Sam's referral Mia C. paid in full", "Ana was emailed '…'".

pd-apply writes these to `referral_events`: joined, signin, visit (with source), share, download, qr, referred, stage, reward_due, email, unsubscribe and page (invite page changes). The dashboard writes reward_paid when you mark a reward paid. Activity starts from the day this is deployed; there's no history from before.

## Referrers' own invite pages

Referrers can rewrite their own invite page (`/r/<code>`) from their referral page, under **Your invite page**. Agents can do this by default. To change who can, go to **Rewards & wording → Their own invite page** and tick the referrer types.

- **What they can change:** the headline and text, in any language (no links allowed in either). They can also add a logo or photo (PNG, JPG or WebP, up to 800 KB) and an email, WhatsApp number, phone number and website. If they add contact details, friends see a "Questions? Ask Heleen at Weg-Wijs" box. The small print stays yours. Their text can use {referrer}, {org} and {discount}. It can't show the reward, even if they type {reward}.
- **Approval (on by default):** changes go to **Referral links → Page changes**. Their page doesn't change until you approve. Page changes shows each change as Now vs Proposed. **Approve** puts it live. **Send back…** needs a note, and they get it by email. Admissions gets an email for each new submission. If you turn approval off, changes go live straight away and still show in Activity.
- **Personal pages in use** lists everyone who has changed their page. **Reset to standard** removes all their changes, and **Stop editing** locks one person out.

Images are stored in Neon (`referral_profile_images`) and served from `apply.pacificdiscovery.org/api/referral-link/image?id=…`.

## Tests

`node test/referral-links.test.mjs` (API, needs TEST_PG_URL) and
`node test/referral-links.smoke.mjs` (the tab in Chromium). The pinned
`apply-form/referral-links-kit.mjs` comes from pd-apply. Run `npm run sync:form-kit`.
