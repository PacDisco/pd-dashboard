-- MIGRATION-referral-links.sql
--
-- Personal referral links for Pacific Discovery students and alumni
-- (apply.pacificdiscovery.org/referrals → apply.pacificdiscovery.org/r/<code>).
-- Idempotent — safe to re-run in the Neon SQL editor.
-- Run AFTER MIGRATION-apply.sql, MIGRATION-quiz.sql and MIGRATION-referral.sql.
--
-- Referrals made through a link land in the same `referrals` table as the
-- /refer form (source = 'link'), so the dashboard's Referrals tab shows both.

-- One personal code per verified student / alum.
CREATE TABLE IF NOT EXISTS referral_codes (
  code                TEXT PRIMARY KEY,              -- lowercase, e.g. 'sam-k7q2'
  email               TEXT NOT NULL,
  first_name          TEXT,
  last_name           TEXT,
  hubspot_contact_id  TEXT,
  basis               TEXT,                          -- why they qualified, e.g. 'Fall Semester · Deposit Paid/Customer' or 'Added by Jake'
  created_by          TEXT NOT NULL DEFAULT 'self',  -- 'self' (verified by email) or the dashboard user who added them
  active              BOOLEAN NOT NULL DEFAULT true,
  clicks              INTEGER NOT NULL DEFAULT 0,    -- invite page views
  last_click_at       TIMESTAMPTZ,
  last_login_at       TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS referral_codes_email_idx ON referral_codes (lower(email));

-- Email sign-in for the "get your link" page: a one-time link (kind 'login',
-- 30 minutes), exchanged for a session (kind 'session', 30 days). Only hashes
-- are stored.
CREATE TABLE IF NOT EXISTS referral_logins (
  token_hash  TEXT PRIMARY KEY,
  kind        TEXT NOT NULL,                         -- 'login' | 'session'
  email       TEXT NOT NULL,
  code        TEXT REFERENCES referral_codes(code) ON DELETE CASCADE,
  expires_at  TIMESTAMPTZ NOT NULL,
  used_at     TIMESTAMPTZ,
  ip          TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS referral_logins_email_idx ON referral_logins (lower(email), created_at DESC);
CREATE INDEX IF NOT EXISTS referral_logins_ip_idx    ON referral_logins (ip, created_at DESC);

-- Reward amounts and wording, edited in the dashboard (Referral Form → Referral links).
CREATE TABLE IF NOT EXISTS referral_settings (
  id          TEXT PRIMARY KEY,                      -- 'pd'
  settings    JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by  TEXT
);
INSERT INTO referral_settings (id, settings) VALUES ('pd', '{}'::jsonb) ON CONFLICT (id) DO NOTHING;

-- Link referrals reuse `referrals`. New columns (NULL / defaults for form referrals).
ALTER TABLE referrals ADD COLUMN IF NOT EXISTS source            TEXT NOT NULL DEFAULT 'form';  -- 'form' | 'link'
ALTER TABLE referrals ADD COLUMN IF NOT EXISTS ref_code          TEXT;
ALTER TABLE referrals ADD COLUMN IF NOT EXISTS application_id    UUID;
ALTER TABLE referrals ADD COLUMN IF NOT EXISTS quiz_response_id  UUID;
ALTER TABLE referrals ADD COLUMN IF NOT EXISTS stage             TEXT;     -- 'lead' | 'applied' | 'application complete' | 'enrolled' (deposit) | 'paid in full' | 'withdrawn' | 'duplicate'
ALTER TABLE referrals ADD COLUMN IF NOT EXISTS stage_at          TIMESTAMPTZ;
ALTER TABLE referrals ADD COLUMN IF NOT EXISTS reward_status     TEXT NOT NULL DEFAULT 'none';  -- 'none' | 'due' | 'paid' | 'void'
ALTER TABLE referrals ADD COLUMN IF NOT EXISTS reward_amount     NUMERIC(10,2);  -- snapshot of the referrer reward when it became due
ALTER TABLE referrals ADD COLUMN IF NOT EXISTS friend_discount   NUMERIC(10,2);  -- snapshot of the friend's discount when linked
ALTER TABLE referrals ADD COLUMN IF NOT EXISTS reward_due_at     TIMESTAMPTZ;
ALTER TABLE referrals ADD COLUMN IF NOT EXISTS reward_paid_at    TIMESTAMPTZ;
ALTER TABLE referrals ADD COLUMN IF NOT EXISTS reward_paid_by    TEXT;
ALTER TABLE referrals ADD COLUMN IF NOT EXISTS reward_note       TEXT;
ALTER TABLE referrals ADD COLUMN IF NOT EXISTS checked_at        TIMESTAMPTZ;    -- last time the hourly sweep looked at it

-- One link referral per (code, friend).
CREATE UNIQUE INDEX IF NOT EXISTS referrals_link_unique ON referrals (ref_code, lower(referred_email)) WHERE source = 'link';
CREATE INDEX IF NOT EXISTS referrals_code_idx   ON referrals (ref_code) WHERE ref_code IS NOT NULL;
CREATE INDEX IF NOT EXISTS referrals_reward_idx ON referrals (reward_status) WHERE source = 'link';

-- ── Referrer types (Dec 2026): students/alumni, agents, instructors ───────────
-- Agents and instructors are added by hand in the dashboard. Defaults per type
-- live in referral_settings.settings.kinds; commission_* overrides one referrer.
ALTER TABLE referral_codes ADD COLUMN IF NOT EXISTS referrer_kind    TEXT NOT NULL DEFAULT 'student';  -- 'student' | 'agent' | 'instructor'
ALTER TABLE referral_codes ADD COLUMN IF NOT EXISTS org_name         TEXT;           -- agency name, shown on the invite page
ALTER TABLE referral_codes ADD COLUMN IF NOT EXISTS commission_type  TEXT;           -- 'percent' | 'fixed'; NULL = the type's default
ALTER TABLE referral_codes ADD COLUMN IF NOT EXISTS commission_value NUMERIC(10,2);
ALTER TABLE referral_codes ADD COLUMN IF NOT EXISTS notes            TEXT;           -- e.g. which agreement/MoU the rate comes from
ALTER TABLE referrals      ADD COLUMN IF NOT EXISTS referrer_kind    TEXT;
ALTER TABLE referrals      ADD COLUMN IF NOT EXISTS reward_basis     TEXT;           -- how the reward was worked out, e.g. '10% of $14,500'

-- ── Materials (Dec 2026): files, links and ready-to-send texts for referrers ──
-- Managed in the dashboard (Referral links → Materials); shown on each
-- referrer's /referrals page when tagged for their type. Uploaded files live in
-- HubSpot's File Manager (folder /referral-materials); `url` is their CDN link.
CREATE TABLE IF NOT EXISTS referral_materials (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title        TEXT NOT NULL,
  description  TEXT,
  kinds        TEXT[] NOT NULL DEFAULT '{}',          -- referrer types that see it; empty = everyone
  mode         TEXT NOT NULL DEFAULT 'file',          -- 'file' | 'link' | 'text'
  url          TEXT,                                  -- file or link
  file_name    TEXT,
  file_size    INTEGER,
  mime         TEXT,
  hubspot_file_id TEXT,
  body         TEXT,                                  -- 'text': email/caption with {link} {referrer} {org} {discount}
  sort         INTEGER NOT NULL DEFAULT 100,
  active       BOOLEAN NOT NULL DEFAULT true,
  downloads    INTEGER NOT NULL DEFAULT 0,
  created_by   TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS referral_materials_sort_idx ON referral_materials (sort, created_at);

-- ── Emails to referrers (Dec 2026): written in the dashboard, sent by pd-apply ──
ALTER TABLE referral_codes ADD COLUMN IF NOT EXISTS email_opt_out    BOOLEAN NOT NULL DEFAULT false;  -- unsubscribed from referral emails
ALTER TABLE referral_codes ADD COLUMN IF NOT EXISTS email_opt_out_at TIMESTAMPTZ;
CREATE TABLE IF NOT EXISTS referral_emails (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  subject      TEXT NOT NULL,
  body         TEXT NOT NULL,                       -- plain text with {first_name} {link} {org} {reward} {discount} {page}
  kinds        TEXT[] NOT NULL DEFAULT '{}',        -- referrer types; empty = everyone
  status       TEXT NOT NULL DEFAULT 'sending',     -- 'sending' | 'sent' | 'cancelled'
  total        INTEGER NOT NULL DEFAULT 0,
  sent         INTEGER NOT NULL DEFAULT 0,
  failed       INTEGER NOT NULL DEFAULT 0,
  skipped      INTEGER NOT NULL DEFAULT 0,
  created_by   TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at   TIMESTAMPTZ,
  finished_at  TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS referral_email_recipients (
  email_id     UUID NOT NULL REFERENCES referral_emails(id) ON DELETE CASCADE,
  code         TEXT NOT NULL,
  email        TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'pending',     -- 'pending' | 'sending' | 'sent' | 'failed' | 'skipped'
  error        TEXT,
  attempted_at TIMESTAMPTZ,
  sent_at      TIMESTAMPTZ,
  PRIMARY KEY (email_id, code)
);
CREATE INDEX IF NOT EXISTS referral_email_recipients_status_idx ON referral_email_recipients (email_id, status);
CREATE INDEX IF NOT EXISTS referral_emails_created_idx ON referral_emails (created_at DESC);

-- ── Activity (Dec 2026): what each referrer does, for Referral links → Activity ──
CREATE TABLE IF NOT EXISTS referral_events (
  id          BIGSERIAL PRIMARY KEY,
  code        TEXT NOT NULL,                        -- the referrer's link code
  type        TEXT NOT NULL,                        -- signin | visit | share | download | qr | referred | stage | reward_due | reward_paid | email | unsubscribe | joined
  detail      JSONB NOT NULL DEFAULT '{}'::jsonb,   -- e.g. { "channel": "whatsapp" }, { "title": "2027 brochure" }, { "friend": "Mia C.", "stage": "applied" }
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS referral_events_code_idx ON referral_events (code, created_at DESC);
CREATE INDEX IF NOT EXISTS referral_events_created_idx ON referral_events (created_at DESC);

-- ── Personal invite pages (Dec 2026): referrers edit their own /r/<code> page ──
-- `live` is what friends see; `pending` waits for approval in the dashboard
-- (Referral links → Page changes) when approval is on. Fields: headline, text,
-- email, phone, whatsapp, website, imageId. The small print stays ours.
CREATE TABLE IF NOT EXISTS referral_profiles (
  code          TEXT PRIMARY KEY REFERENCES referral_codes(code) ON DELETE CASCADE,
  live          JSONB NOT NULL DEFAULT '{}'::jsonb,
  pending       JSONB,
  status        TEXT NOT NULL DEFAULT 'none',       -- 'none' | 'pending' | 'rejected'
  submitted_at  TIMESTAMPTZ,
  review_note   TEXT,
  reviewed_by   TEXT,
  reviewed_at   TIMESTAMPTZ,
  locked        BOOLEAN NOT NULL DEFAULT false,     -- true = this person can't edit their page
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS referral_profiles_status_idx ON referral_profiles (status);
-- Logos/photos they upload (small; served by pd-apply at /api/referral-link/image?id=).
CREATE TABLE IF NOT EXISTS referral_profile_images (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code        TEXT NOT NULL,
  mime        TEXT NOT NULL,
  bytes       BYTEA NOT NULL,
  size        INTEGER NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS referral_profile_images_code_idx ON referral_profile_images (code, created_at DESC);
