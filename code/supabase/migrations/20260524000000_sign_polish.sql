-- ─── E-Signatures Pre-Launch Polish ────────────────────────────────────────────
-- Adds:
--   * sign_envelopes.invite_subject     — sender-customizable invite email subject
--   * sign_envelopes.completion_subject — sender-customizable completion email subject
--   * sign_recipients.last_reminded_at  — timestamp of most recent reminder
--   * sign_recipients.reminder_count    — cumulative reminder count
--
-- All additions are nullable / default-safe so no backfill is required.
-- Idempotent: ADD COLUMN IF NOT EXISTS keeps re-runs safe.

ALTER TABLE sign_envelopes
  ADD COLUMN IF NOT EXISTS invite_subject TEXT,
  ADD COLUMN IF NOT EXISTS completion_subject TEXT;

ALTER TABLE sign_recipients
  ADD COLUMN IF NOT EXISTS last_reminded_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS reminder_count INTEGER NOT NULL DEFAULT 0;
