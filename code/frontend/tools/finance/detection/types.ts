// ─── PDF Field Auto-Detection — Shared Types ──────────────────────────────────

/**
 * Canonical field types used throughout the finance/signature tool.
 * Must stay in sync with the FieldType in EnvelopePrepare.tsx.
 */
export type FieldType =
  | 'signature'
  | 'initials'
  | 'full_name'
  | 'date_signed'
  | 'textbox'
  | 'checkmark';

/**
 * Where a detected field originated from.
 * - anchor_text: matched via keyword search in the PDF text layer
 * - acroform:    found as a native PDF AcroForm widget annotation
 * - visual:      detected via visual/pixel analysis (Phase 2)
 * - ai:          detected via Claude Vision API (Phase 3)
 * - manual:      placed manually by the user
 */
export type DetectionSource =
  | 'anchor_text'
  | 'acroform'
  | 'visual'
  | 'ai'
  | 'manual';

/**
 * A field detected by the auto-detection pipeline.
 * Coordinates are in **percentages** (0–100) of the page dimensions,
 * matching the existing PlacedField format in EnvelopePrepare.tsx.
 */
export interface DetectedField {
  id: string;
  fieldType: FieldType;
  pageNumber: number;
  /** X position as % of page width (0 = left edge, 100 = right edge) */
  x: number;
  /** Y position as % of page height (0 = top edge, 100 = bottom edge) */
  y: number;
  /** Width as % of page width */
  width: number;
  /** Height as % of page height */
  height: number;
  /** Confidence score from 0.0 (no confidence) to 1.0 (certain) */
  confidence: number;
  /** Which detection stage produced this field */
  detectionSource: DetectionSource;
  /** Nearby label text (up to 30 chars) for display purposes */
  nearText?: string;
}

/**
 * Dimensions of a single PDF page in PDF user-space points.
 * Origin is bottom-left, Y axis points upward.
 */
export interface PageDimensions {
  /** Page width in PDF points */
  widthPts: number;
  /** Page height in PDF points */
  heightPts: number;
}

/**
 * Result of a single detection stage.
 */
export interface DetectionStageResult {
  fields: DetectedField[];
  /** True if this stage's results are confident enough to skip subsequent stages */
  meetsThreshold: boolean;
  /** Average confidence across all fields in this stage */
  averageConfidence: number;
}

/**
 * Final output from the full detection pipeline.
 */
export interface DetectionResult {
  fields: DetectedField[];
  pagesProcessed: number;
  /** How many pages actually got the (paid) AI Vision pass — may be < pagesProcessed
   *  when the document exceeds AI_DETECT_PAGE_CAP. Pages beyond the cap only ran
   *  the free anchor-text pass. */
  aiPagesScanned: number;
  stagesUsed: DetectionSource[];
  processingTimeMs: number;
  /** Count of fields with confidence < 0.70 that may need review */
  lowConfidenceCount: number;
}
