-- MIGRATION-lead-alerts.sql
--
-- Lead Alerts phone app (/lead-alerts/). Idempotent — safe to re-run in the
-- Neon SQL editor. OPTIONAL: the functions create these tables themselves on
-- first use; this file is here so the schema is written down. See LEAD-ALERTS.md.

CREATE TABLE IF NOT EXISTS lead_alert_events (
  id            TEXT PRIMARY KEY,
  type          TEXT NOT NULL,
  occurred_at   TIMESTAMPTZ NOT NULL,
  detected_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  email         TEXT,
  name          TEXT,
  phone         TEXT,
  contact_id    TEXT,
  detail        TEXT,
  source        TEXT,
  ref_id        TEXT,
  pushed_at     TIMESTAMPTZ,
  reminded_at   TIMESTAMPTZ,
  handled_at    TIMESTAMPTZ,
  handled_by    TEXT,
  handled_how   TEXT
);

CREATE INDEX IF NOT EXISTS lead_alert_events_detected_idx ON lead_alert_events (detected_at DESC);

CREATE INDEX IF NOT EXISTS lead_alert_events_email_idx ON lead_alert_events (lower(email), occurred_at);

CREATE TABLE IF NOT EXISTS lead_alert_subs (
  endpoint      TEXT PRIMARY KEY,
  email         TEXT NOT NULL,
  roles         JSONB NOT NULL DEFAULT '[]'::jsonb,
  subscription  JSONB NOT NULL,
  user_agent    TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_ok_at    TIMESTAMPTZ,
  fail_count    INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS lead_alert_seen (
  email    TEXT PRIMARY KEY,
  seen_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS lead_alert_prefs (
  email          TEXT PRIMARY KEY,
  tz             TEXT,
  schedule       JSONB,
  online         BOOLEAN NOT NULL DEFAULT true,
  online_since   TIMESTAMPTZ,
  offline_since  TIMESTAMPTZ,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS lead_alert_reminders (
  event_id  TEXT NOT NULL,
  email     TEXT NOT NULL,
  sent_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (event_id, email)
);

CREATE TABLE IF NOT EXISTS lead_alert_state (
  key         TEXT PRIMARY KEY,
  value       JSONB,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Follow-ups (see LEAD-ALERTS.md → Follow-ups)

ALTER TABLE lead_alert_events ADD COLUMN IF NOT EXISTS closed_reason TEXT;

ALTER TABLE lead_alert_events ADD COLUMN IF NOT EXISTS closed_at TIMESTAMPTZ;

-- Alerts closed together with another alert for the same person (see Duplicates).
ALTER TABLE lead_alert_events ADD COLUMN IF NOT EXISTS merged_into TEXT;

CREATE TABLE IF NOT EXISTS lead_alert_followups (
  id               BIGSERIAL PRIMARY KEY,
  event_id         TEXT NOT NULL,
  parent_id        BIGINT,
  due_at           TIMESTAMPTZ NOT NULL,
  action           TEXT NOT NULL,
  note             TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by       TEXT,
  created_email    TEXT,
  notified_at      TIMESTAMPTZ,
  done_at          TIMESTAMPTZ,
  done_by          TEXT,
  done_how         TEXT,
  hubspot_task_id  TEXT,
  hubspot_error    TEXT
);

CREATE INDEX IF NOT EXISTS lead_alert_followups_open_idx ON lead_alert_followups (due_at) WHERE done_at IS NULL;

CREATE INDEX IF NOT EXISTS lead_alert_followups_event_idx ON lead_alert_followups (event_id);

-- AI overview cache, one per person (see LEAD-ALERTS.md → AI overview)

CREATE TABLE IF NOT EXISTS lead_alert_overviews (
  person_key  TEXT PRIMARY KEY,
  overview    JSONB,
  model       TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  error       TEXT
);

-- Every action (see LEAD-ALERTS.md → Every action): hot / warm / low

ALTER TABLE lead_alert_events ADD COLUMN IF NOT EXISTS tier TEXT;

-- Notes on a person, kept for good (see LEAD-ALERTS.md → Notes)

CREATE TABLE IF NOT EXISTS lead_alert_notes (
  id               BIGSERIAL PRIMARY KEY,
  person_key       TEXT NOT NULL,
  event_id         TEXT,
  followup_id      BIGINT,
  body             TEXT NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by       TEXT,
  created_email    TEXT,
  hubspot_note_id  TEXT,
  hubspot_error    TEXT
);

CREATE INDEX IF NOT EXISTS lead_alert_notes_person_idx ON lead_alert_notes (person_key, created_at DESC);

-- "Not a lead" (instructors, staff, suppliers…). allowed = restored as a lead,
-- which beats HubSpot's Instructor Type flag. The app creates this itself too.
CREATE TABLE IF NOT EXISTS lead_alert_not_leads (
  person_key     TEXT PRIMARY KEY,
  email          TEXT,
  contact_id     TEXT,
  reason         TEXT,
  allowed        BOOLEAN NOT NULL DEFAULT false,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by     TEXT,
  created_email  TEXT
);

-- Paid (app fee or more) and muting. The app adds these itself too.
ALTER TABLE lead_alert_events ADD COLUMN IF NOT EXISTS paid_at TIMESTAMPTZ;
ALTER TABLE lead_alert_events ADD COLUMN IF NOT EXISTS muted_until TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS lead_alert_mutes (
  person_key   TEXT PRIMARY KEY,
  event_id     TEXT NOT NULL,
  email        TEXT,
  contact_id   TEXT,
  name         TEXT,
  muted_until  TIMESTAMPTZ NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by   TEXT
);
