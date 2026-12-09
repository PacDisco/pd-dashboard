# Unearthed Application Form dashboard

`/ue-apply-form/` edits the Unearthed online application served by the **ue-apply** site (`apply.unearthededucation.org`) and lists everyone who applies. Separate from Pacific Discovery's Apply Form: its own tables, its own access (roles admin · operations · unearthed).

## Tabs

- **Questions** — live preview of *About you* and *Your application*. Click a question to reword it, change help text, type, options, required / half width / sensitive / hidden, its "only show when…" rules, and an extra HubSpot contact property to save the answer to. Questions imported from Jotform keep their Jotform field ID (so the portals keep reading them) — hide those rather than delete them. Name, email, date of birth and the primary contact's name and email can't be removed. **Import from Jotform** rebuilds the questions from the live form (the permissions packet, wording and emails are kept; the old questions stay under Versions).
- **Permissions packet** — the waiver a parent signs in step 3 (required before the deposit): intro, parts (each initialled; every part is signed by every family by default) and the declaration. Starts with the wording from the Jotform waiver. The exact wording signed is stored with each signature, so editing never changes past ones.
- **Trips & links** — one link per school trip: pick the Unearthed Program record in HubSpot, name the link (`apply.unearthededucation.org/<name>`), optionally override the currency (otherwise `program_currency` from HubSpot), set a closing date or a number of places, or close it. A link's name is locked once someone has applied.
  - **Payment schedule** (in the trip's Edit dialog) — the deposit (payment 1, due on application, so no date) and up to 9 instalments, each with a due date. *Fill in equal instalments…* splits a trip price into deposit + N equal payments a set number of months apart (the last one takes the rounding). One schedule per Unearthed Program, shared by every link to it.
  - Saving copies it to the program record in HubSpot (`payment_date_1–10` / `payment_amount_1–10`, unused slots blanked) — that's what the student and leader portals show and charge from. If the copy fails (e.g. the private app lacks custom-object write access) the trip shows *not copied to HubSpot* with **Copy to HubSpot again**.
  - **HubSpot is the fallback:** a trip with no schedule here uses whatever HubSpot has (shown as *From HubSpot*; edit and save to take it over). *Use HubSpot's schedule instead* stops managing it here without changing HubSpot. If someone edits the schedule straight in HubSpot afterwards, the dialog says so and offers to use HubSpot's.
  - The deposit is always payment 1 of the schedule; the old per-link *Deposit override* field is gone. A link that still has one from before keeps using it (the dialog warns when it differs from the schedule's deposit) until a schedule is saved here, which clears it.
- **Wording & emails** — card fee %, the Jotform form the portals read, the intro on each step, and the four emails (continue link, parent signing request, signed copy, deposit received).
- **Applications** — everyone by trip and progress. *Needs attention* = a HubSpot/Jotform step failed, or applied but the permissions packet isn't signed. Open one to see answers (sensitive answers blurred until clicked), uploads, the signed PDF, deposit, and what reached HubSpot / Jotform with **Retry**. *Email the signing link* (re)sends the waiver to a parent. **Add from HubSpot** brings in a student who applied on the old Jotform form — it links their contact, deal, program and Jotform answers; nothing is changed in HubSpot or Jotform.

Changes autosave as a draft; applicants see them after **Publish** (live within ~30 seconds). Every publish is kept under **Versions**.

## Teachers & trip leaders

The header switch (**Students** / **Teachers & leaders**) picks which form the Questions, Waiver, Wording & emails tabs, Versions and Publish work on. The teacher form is created once with **Create from the student form** (student questions minus parents/guardians, plus one emergency contact), then edited and published on its own.

- Links: `apply.unearthededucation.org/<trip>/teacher` and `…/<trip>/leader` (Trips & links shows both, with Preview / Test run for the teacher form).
- They sign their own waiver; no deposit, no deal, no Jotform.
- **Approve** (Applications → open them) adds them to the trip in HubSpot with the Teacher or Trip Leader label — that's what gives leader-portal access. Unapproved ones show under *Needs attention*.
- Needs `MIGRATION-ue-apply-teachers.sql` in Neon.

## Setup

1. Run `MIGRATION-ue-apply.sql` in Neon, then `MIGRATION-ue-trip-schedules.sql` (payment schedules; until it's run every trip uses HubSpot's schedule). The dashboard's `HUBSPOT_TOKEN` private app needs **write** access to custom objects to copy schedules to HubSpot.
2. Env vars on this site: `UE_APPLY_SITE_URL=https://apply.unearthededucation.org`, `UE_APPLY_SERVICE_KEY` (same secret as `APPLY_SERVICE_KEY` on ue-apply). `HUBSPOT_TOKEN` and `JOTFORM_API_KEY` are already set.
3. Open the dashboard → **Import from Jotform** → review → **Publish**.

## Files

| File | |
|---|---|
| `ue-apply-form/index.html`, `editor.js` | the editor |
| `ue-apply-form/jotform-import.mjs` | live Jotform form → form schema |
| `ue-apply-form/form-kit.mjs`, `waiver-kit.mjs`, `waiver-ui.mjs`, `emails.mjs` | pinned copies from ue-apply/public |
| `ue-apply-form/schedule-kit.mjs` | payment schedule: validation, HubSpot fields, equal-instalment generator |
| `netlify/functions/ue-apply-forms.mjs` | API |
| `MIGRATION-ue-trip-schedules.sql` | dashboard payment schedules |
| `MIGRATION-ue-apply.sql` | tables shared with ue-apply |
| `test/ue-apply-forms.test.mjs` | `npm run test:ue-apply-form` |
