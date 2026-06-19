// ─── Anchor Text Detector (Stage 1) ────────────────────────────────────────────
//
// Scans the PDF text layer for keywords that indicate fillable field locations.
// Uses pdfjs-dist's getTextContent() to extract text items with bounding boxes,
// then matches against the FIELD_KEYWORD_MAP to detect field types and placement.

import type { TextItem } from 'pdfjs-dist/types/src/display/api';
import type {
  FieldType,
  DetectedField,
  DetectionStageResult,
  PageDimensions,
} from './types';
import {
  FIELD_KEYWORD_MAP,
  DEFAULT_FIELD_SIZES,
  EXACT_MATCH_CONFIDENCE,
  PARTIAL_MATCH_CONFIDENCE,
  STAGE1_THRESHOLD_RATIO,
  STAGE_FIELD_CONFIDENCE_MIN,
  WEAK_KEYWORDS,
} from './constants';

// ── Keyword matching ────────────────────────────────────────────────────────

interface KeywordMatch {
  fieldType: FieldType;
  isExact: boolean;
}

/**
 * Check if the given text matches any keyword in the dictionary.
 * Returns the best (longest) match to avoid false positives
 * (e.g., "date signed" should match before "date").
 */
function matchKeyword(text: string): KeywordMatch | null {
  const normalized = text.toLowerCase().trim();
  if (!normalized) return null;

  let bestMatch: KeywordMatch | null = null;
  let bestLength = 0;

  for (const [fieldType, keywords] of Object.entries(FIELD_KEYWORD_MAP)) {
    for (const keyword of keywords) {
      // Exact match (full text is the keyword)
      if (normalized === keyword && keyword.length > bestLength) {
        bestMatch = { fieldType: fieldType as FieldType, isExact: true };
        bestLength = keyword.length;
      }
      // Partial match (keyword appears within the text)
      else if (normalized.includes(keyword) && keyword.length > bestLength) {
        bestMatch = { fieldType: fieldType as FieldType, isExact: false };
        bestLength = keyword.length;
      }
    }
  }

  return bestMatch;
}

// ── Context analysis ────────────────────────────────────────────────────────

/**
 * Determine if a text item appears to be a standalone label on its own line
 * (vs. inline with other content). Standalone labels get fields placed BELOW;
 * inline labels get fields placed to the RIGHT.
 *
 * Heuristics:
 * - If the text item is short (< 30 chars) it's likely a label
 * - If there are no other text items on the same vertical line, it's standalone
 */
function isStandaloneLabel(
  item: TextItem,
  allItems: TextItem[],
  tolerance: number = 5
): boolean {
  // Short text is more likely a label
  if (item.str.trim().length > 30) return false;

  // Check how many other items share the same Y position (same line)
  const itemY = item.transform[5]; // translateY in PDF space
  const sameLineItems = allItems.filter((other) => {
    if (other === item) return false;
    const otherY = other.transform[5];
    return Math.abs(otherY - itemY) < tolerance;
  });

  // If there's nothing else on this line (or only whitespace), it's standalone
  const hasSubstantialNeighbor = sameLineItems.some(
    (other) => other.str.trim().length > 2
  );

  return !hasSubstantialNeighbor;
}

/**
 * Check if a weak keyword has contextual reinforcement that makes it
 * a valid detection target. Look for nearby colons, underscores, or
 * blank lines that suggest a form field.
 */
function hasContextualReinforcement(item: TextItem, allItems: TextItem[]): boolean {
  const text = item.str.trim();

  // Colon after the word (e.g., "Name:", "Date:")
  if (text.endsWith(':')) return true;

  // Underscores nearby (e.g., "Name __________")
  if (text.includes('_') || text.includes('___')) return true;

  // Check if there are underscores on the same line to the right
  const itemY = item.transform[5];
  const itemX = item.transform[4];
  const hasUnderscoresRight = allItems.some((other) => {
    if (other === item) return false;
    const otherY = other.transform[5];
    const otherX = other.transform[4];
    return (
      Math.abs(otherY - itemY) < 5 &&
      otherX > itemX &&
      other.str.includes('_')
    );
  });

  return hasUnderscoresRight;
}

// ── Main detection function ─────────────────────────────────────────────────

/**
 * Run anchor text detection on a single PDF page.
 *
 * @param page - A pdfjs-dist PDFPageProxy object
 * @param pageNum - 1-indexed page number
 * @param dimensions - Page dimensions in PDF points
 * @returns Detection result with fields and threshold status
 */
export async function detectAnchorText(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  page: any, // PDFPageProxy — using `any` to avoid import issues with pdfjs-dist types
  pageNum: number,
  dimensions: PageDimensions
): Promise<DetectionStageResult> {
  const textContent = await page.getTextContent();
  const textItems = (textContent.items as TextItem[]).filter(
    (item): item is TextItem => 'str' in item && typeof item.str === 'string'
  );

  const fields: DetectedField[] = [];
  const usedPositions = new Set<string>(); // Prevent duplicate fields at same location

  for (const item of textItems) {
    const text = item.str.trim();
    if (!text) continue;

    const match = matchKeyword(text);
    if (!match) continue;

    // For weak keywords, require contextual reinforcement
    const normalizedText = text.toLowerCase().trim();
    if (WEAK_KEYWORDS.has(normalizedText) && !match.isExact) continue;
    if (
      WEAK_KEYWORDS.has(normalizedText) &&
      match.isExact &&
      !hasContextualReinforcement(item, textItems)
    ) {
      continue;
    }

    // Extract position from the text item transform matrix
    // item.transform = [scaleX, skewX, skewY, scaleY, translateX, translateY]
    const pdfX = item.transform[4]; // X in PDF points (from left)
    const pdfY = item.transform[5]; // Y in PDF points (from bottom — PDF origin)
    const itemWidth = item.width || 0;
    const itemHeight = item.height || 12; // fallback ~12pt font

    // Determine placement strategy
    const isStandalone = isStandaloneLabel(item, textItems);

    // Calculate field position in PDF points first
    let fieldPdfX: number;
    let fieldPdfY: number;

    if (isStandalone) {
      // Place BELOW the label
      fieldPdfX = pdfX;
      fieldPdfY = pdfY - itemHeight - 5; // Below in PDF space (Y decreases downward)
    } else {
      // Place to the RIGHT of the label
      fieldPdfX = pdfX + itemWidth + 5;
      fieldPdfY = pdfY;
    }

    // Convert PDF points → percentage coordinates
    // PDF origin is bottom-left; screen origin is top-left
    const fieldSizes = DEFAULT_FIELD_SIZES[match.fieldType];
    const xPct = (fieldPdfX / dimensions.widthPts) * 100;
    // Flip Y axis: PDF Y=0 is bottom, screen Y=0 is top
    const yPct = ((dimensions.heightPts - fieldPdfY - (fieldSizes.height / 100 * dimensions.heightPts)) / dimensions.heightPts) * 100;

    // Clamp to page bounds
    const clampedX = Math.max(0, Math.min(xPct, 100 - fieldSizes.width));
    const clampedY = Math.max(0, Math.min(yPct, 100 - fieldSizes.height));

    // Deduplicate by position (avoid multiple fields in the same spot)
    const posKey = `${pageNum}:${Math.round(clampedX)}:${Math.round(clampedY)}:${match.fieldType}`;
    if (usedPositions.has(posKey)) continue;
    usedPositions.add(posKey);

    fields.push({
      id: crypto.randomUUID(),
      fieldType: match.fieldType,
      pageNumber: pageNum,
      x: clampedX,
      y: clampedY,
      width: fieldSizes.width,
      height: fieldSizes.height,
      confidence: match.isExact ? EXACT_MATCH_CONFIDENCE : PARTIAL_MATCH_CONFIDENCE,
      detectionSource: 'anchor_text',
      nearText: text.substring(0, 30),
    });
  }

  // Calculate threshold metrics
  const avgConfidence = fields.length
    ? fields.reduce((sum, f) => sum + f.confidence, 0) / fields.length
    : 0;

  const highConfidenceCount = fields.filter(
    (f) => f.confidence >= STAGE_FIELD_CONFIDENCE_MIN
  ).length;

  const meetsThreshold =
    fields.length > 0 &&
    highConfidenceCount / fields.length >= STAGE1_THRESHOLD_RATIO;

  return {
    fields,
    meetsThreshold,
    averageConfidence: avgConfidence,
  };
}
