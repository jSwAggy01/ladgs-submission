-- ─── Recipient-placed Field Tracking ──────────────────────────────────────────
-- Phase 3 of the E-Signatures redesign: recipients can place their own fields
-- on the signing page (e.g. add a missing date or initials box). This column
-- distinguishes those rows from sender-placed fields so the recipient UI can
-- only allow drag/resize/delete on rows the recipient owns.
--
-- Idempotent: ADD COLUMN IF NOT EXISTS keeps re-runs safe.

ALTER TABLE sign_fields
  ADD COLUMN IF NOT EXISTS placed_by_recipient BOOLEAN DEFAULT false;
