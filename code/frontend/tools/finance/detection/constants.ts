// ─── PDF Field Auto-Detection — Constants ──────────────────────────────────────

import type { FieldType } from './types';

// ── Keyword Dictionary ──────────────────────────────────────────────────────
// Maps each field type to an array of trigger phrases.
// Text extracted from the PDF is lowercased and trimmed before matching.

export const FIELD_KEYWORD_MAP: Record<FieldType, string[]> = {
  signature: [
    'signature',
    'sign here',
    'signed by',
    'authorized signature',
    'authorized by',
    'signatory',
    'sign below',
    'client signature',
    'employee signature',
    'witness signature',
  ],
  initials: [
    'initials',
    'initial here',
    'initial',
    'init',
  ],
  full_name: [
    'name',
    'full name',
    'print name',
    'printed name',
    'your name',
    'client name',
    'employee name',
    'first name',
    'last name',
  ],
  date_signed: [
    'date',
    'dated',
    'date signed',
    'effective date',
    'date of signing',
    "today's date",
    'sign date',
  ],
  textbox: [
    'address',
    'comments',
    'notes',
    'description',
    'details',
    'reason',
    'explain',
    'other',
  ],
  checkmark: [
    'agree',
    'i agree',
    'check here',
    '☐',
    '[ ]',
    'yes',
    'no',
    'accept',
    'decline',
    'acknowledge',
  ],
};

// ── Default Field Sizes (percentages of page) ───────────────────────────────
// These match the existing FIELD_TYPES array in EnvelopePrepare.tsx.

export const DEFAULT_FIELD_SIZES: Record<FieldType, { width: number; height: number }> = {
  signature:   { width: 18,  height: 6 },
  initials:    { width: 8,   height: 5 },
  full_name:   { width: 16,  height: 5 },
  date_signed: { width: 12,  height: 5 },
  textbox:     { width: 20,  height: 5 },
  checkmark:   { width: 4,   height: 2.5 },
};

// ── Cost guard ──────────────────────────────────────────────────────────────
// AI Vision bills one Claude call per page. A multi-hundred-page PDF would fan
// out into hundreds of calls on the first detect, so cap how many pages get the
// (paid) AI pass. Pages beyond the cap still run the free anchor-text pass and
// can be completed manually. Signing documents almost always carry their fields
// in the first handful of pages plus the signature page, so 10 is generous.
// NOTE: this is a client-side budget guard for the demo; the production answer
// is a per-user monthly quota enforced server-side in the ai-detect-fields
// edge function (mirrors the OneKit chat-proxy usage-limit pattern).
export const AI_DETECT_PAGE_CAP = 10;

// ── Confidence Thresholds ───────────────────────────────────────────────────

/** Confidence assigned to an exact keyword match */
export const EXACT_MATCH_CONFIDENCE = 0.85;

/** Confidence assigned to a partial (substring) keyword match */
export const PARTIAL_MATCH_CONFIDENCE = 0.65;

/**
 * If ≥ this fraction of Stage 1 fields have confidence > STAGE_FIELD_CONFIDENCE_MIN,
 * skip subsequent stages for that page.
 */
export const STAGE1_THRESHOLD_RATIO = 0.80;

/** Minimum per-field confidence for a field to count toward the stage threshold */
export const STAGE_FIELD_CONFIDENCE_MIN = 0.75;

/** Fields with confidence below this are flagged as "low confidence / needs review" */
export const LOW_CONFIDENCE_THRESHOLD = 0.70;

// ── Field Type Color Map ────────────────────────────────────────────────────
// Detection source badges. DocuSign-strict: all neutral chips — the label text
// (Text / Form / Visual / AI / Manual) carries the meaning, no rainbow.

export const DETECTION_SOURCE_COLORS: Record<string, { label: string; bg: string; text: string }> = {
  anchor_text: { label: 'Text',   bg: 'bg-black/[0.04]', text: 'text-gray-600' },
  acroform:    { label: 'Form',   bg: 'bg-black/[0.04]', text: 'text-gray-600' },
  visual:      { label: 'Visual', bg: 'bg-black/[0.04]', text: 'text-gray-600' },
  ai:          { label: 'AI',     bg: 'bg-black/[0.04]', text: 'text-gray-600' },
  manual:      { label: 'Manual', bg: 'bg-black/[0.04]', text: 'text-gray-600' },
};

// ── Keywords that are too generic to match alone ────────────────────────────
// These only trigger if preceded/followed by underscores, colons, or blank lines.
export const WEAK_KEYWORDS = new Set([
  'name',
  'date',
  'dated',
  'yes',
  'no',
  'other',
]);
