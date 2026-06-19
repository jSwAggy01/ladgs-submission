-- ─── PDF Field Auto-Detection Schema Extension ────────────────────────────────
-- Phase 1: Extend existing sign_fields table with detection metadata.
-- This migration is additive-only — no existing columns are modified.

-- Add detection metadata columns to sign_fields
ALTER TABLE sign_fields ADD COLUMN IF NOT EXISTS confidence FLOAT;
ALTER TABLE sign_fields ADD COLUMN IF NOT EXISTS detection_source TEXT DEFAULT 'manual';
ALTER TABLE sign_fields ADD COLUMN IF NOT EXISTS near_text TEXT;

-- Add document hash to sign_documents for caching
ALTER TABLE sign_documents ADD COLUMN IF NOT EXISTS document_hash TEXT;

-- Index for looking up fields by detection source
CREATE INDEX IF NOT EXISTS idx_sign_fields_detection_source ON sign_fields(detection_source);

-- AI analysis cache: stores Claude Vision results per document page
-- Prevents duplicate API calls when the user re-opens the same envelope
CREATE TABLE IF NOT EXISTS ai_field_analysis_cache (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  document_hash TEXT NOT NULL,
  page_number INT NOT NULL,
  raw_response JSONB NOT NULL,
  model_used TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(document_hash, page_number)
);

CREATE INDEX IF NOT EXISTS idx_ai_cache_hash_page ON ai_field_analysis_cache(document_hash, page_number);
