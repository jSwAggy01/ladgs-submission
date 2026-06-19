-- ─── Signing Page Support ─────────────────────────────────────────────────────
-- Adds columns needed for the hosted signing page to store field values
-- and track when recipients view/sign documents.

-- Store submitted field values (text, signature data URIs, etc.)
ALTER TABLE sign_fields ADD COLUMN IF NOT EXISTS value TEXT;

-- Track recipient signing metadata
ALTER TABLE sign_recipients ADD COLUMN IF NOT EXISTS signed_at TIMESTAMPTZ;
ALTER TABLE sign_recipients ADD COLUMN IF NOT EXISTS ip_address TEXT;
ALTER TABLE sign_recipients ADD COLUMN IF NOT EXISTS viewed_at TIMESTAMPTZ;
