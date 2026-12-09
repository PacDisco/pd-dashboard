-- MIGRATION-ue-trip-schedules.sql
--
-- Payment schedules for Unearthed trips, set on the dashboard
-- (Unearthed Application Form → Trips & links → a trip → Payment schedule).
-- One row per HubSpot Unearthed Program record, so every launch link for the
-- same program shares one schedule. Saving copies it to the program record in
-- HubSpot (payment_date_N / payment_amount_N), which the student and leader
-- portals charge from. A program with no row here keeps using HubSpot's.
--
-- Idempotent — safe to re-run in the Neon SQL editor. Run after
-- MIGRATION-ue-apply.sql.

CREATE TABLE IF NOT EXISTS ue_trip_schedules (
  program_id         TEXT PRIMARY KEY,               -- HubSpot Unearthed Program (2-58156993) record id
  rows               JSONB NOT NULL,                 -- [{ "date": "YYYY-MM-DD", "amount": 1750 }, …]; row 1 = deposit
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by         TEXT,
  hubspot_synced_at  TIMESTAMPTZ,                    -- last successful copy to HubSpot
  hubspot_error      TEXT                            -- last copy failure (null when in step)
);
