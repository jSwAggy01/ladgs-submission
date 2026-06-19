-- ─── Sign Round-2 polish: trash-restore preservation + custom body text ──────
-- Adds:
--   * sign_envelopes.previous_status — remembers the status a doc held
--     before it was moved to Trash, so restore can put it back where it
--     came from instead of forcing 'voided' / 'Canceled' for every row.
--   * sign_envelopes.body_text       — optional sender-customizable intro
--     paragraph that replaces the canned "X has sent you Y for your
--     signature" line in the invite / reminder email. Headline + badge
--     stay system-controlled; body_text fills the middle.
--
-- All additions are nullable / default-safe so no backfill is required.
-- Idempotent: ADD COLUMN IF NOT EXISTS keeps re-runs safe.

ALTER TABLE sign_envelopes
  ADD COLUMN IF NOT EXISTS previous_status TEXT,
  ADD COLUMN IF NOT EXISTS body_text TEXT;
