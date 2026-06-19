// ─── Field Deduplication — IoU-Based Merge ──────────────────────────────────────
//
// After all detection stages run, overlapping fields need to be merged.
// We use Intersection over Union (IoU) to identify overlapping detections
// and keep only the highest-confidence version.

import type { DetectedField } from './types';

/**
 * Calculate the Intersection over Union (IoU) of two rectangles.
 * Both rectangles use percentage-based coordinates (0–100).
 *
 * IoU = Area of Intersection / Area of Union
 * Returns 0.0 if no overlap, 1.0 if identical.
 */
export function calculateIoU(a: DetectedField, b: DetectedField): number {
  // Fields on different pages never overlap
  if (a.pageNumber !== b.pageNumber) return 0;

  const aLeft = a.x;
  const aRight = a.x + a.width;
  const aTop = a.y;
  const aBottom = a.y + a.height;

  const bLeft = b.x;
  const bRight = b.x + b.width;
  const bTop = b.y;
  const bBottom = b.y + b.height;

  // Calculate intersection rectangle
  const interLeft = Math.max(aLeft, bLeft);
  const interRight = Math.min(aRight, bRight);
  const interTop = Math.max(aTop, bTop);
  const interBottom = Math.min(aBottom, bBottom);

  // No overlap
  if (interRight <= interLeft || interBottom <= interTop) return 0;

  const interArea = (interRight - interLeft) * (interBottom - interTop);
  const aArea = a.width * a.height;
  const bArea = b.width * b.height;
  const unionArea = aArea + bArea - interArea;

  if (unionArea <= 0) return 0;

  return interArea / unionArea;
}

/**
 * Remove overlapping fields by keeping the one with the highest confidence.
 *
 * Algorithm:
 * 1. Sort all fields by confidence (descending)
 * 2. For each field, check if it overlaps (IoU > threshold) with any already-accepted field
 * 3. If overlap found, skip it (keep the higher-confidence one already accepted)
 * 4. If no overlap, accept it
 *
 * @param fields - All detected fields from all stages
 * @param iouThreshold - Minimum IoU to consider two fields as overlapping (default 0.3)
 * @returns Deduplicated field list
 */
export function deduplicateFields(
  fields: DetectedField[],
  iouThreshold: number = 0.3
): DetectedField[] {
  // Sort by confidence descending — higher-confidence fields are accepted first
  const sorted = [...fields].sort((a, b) => b.confidence - a.confidence);

  const accepted: DetectedField[] = [];

  for (const field of sorted) {
    const hasOverlap = accepted.some(
      (existing) => calculateIoU(field, existing) > iouThreshold
    );

    if (!hasOverlap) {
      accepted.push(field);
    }
  }

  return accepted;
}
