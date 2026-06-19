// ─── PDF Field Detection Service — Orchestrator ────────────────────────────────
//
// Pipeline order (revised for Phase 2):
//
//   1. AI Vision (PRIMARY) — if an Anthropic API key is available.
//      Claude sees the full document layout and correctly identifies blank areas,
//      table cells, signature lines, etc.
//
//   2. Anchor Text (FALLBACK) — runs only when:
//      a) No API key is available, OR
//      b) AI detection fails or returns 0 fields
//
// This ordering fixes the core problem with Stage 1 alone: keyword matching
// on table column headers ("Last Name, First Name", "Effective Date") placed
// fields ON the labels rather than in the blank cells below them.

import type {
  DetectedField,
  DetectionResult,
  DetectionSource,
  PageDimensions,
} from './types';
import { detectAnchorText } from './anchorTextDetector';
import { detectFieldsWithAi, clearAiCache } from './aiVisionDetector';
import { snapToGeometry } from './geometricSnapper';
import { deduplicateFields } from './deduplication';
import { LOW_CONFIDENCE_THRESHOLD, AI_DETECT_PAGE_CAP } from './constants';

export interface DetectionOptions {
  /** Anthropic API key — if provided, AI Vision runs as primary */
  anthropicApiKey?: string;
  /** SHA-256 hash of the document bytes — used for caching AI results */
  documentHash?: string;
  /** Force re-run even if cached results exist */
  forceRedetect?: boolean;
}

/**
 * Run the full field detection pipeline on a PDF document.
 *
 * @param pdfDoc  - Loaded pdfjs-dist PDFDocumentProxy
 * @param options - Detection configuration (API key, hash, force flag)
 */
export async function runFieldDetection(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  pdfDoc: any,
  options: DetectionOptions = {}
): Promise<DetectionResult> {
  const startTime = Date.now();
  const stagesUsed = new Set<DetectionSource>();
  let allFields: DetectedField[] = [];

  const { anthropicApiKey, documentHash, forceRedetect } = options;

  if (forceRedetect) {
    clearAiCache();
  }

  const pageCount = pdfDoc.numPages;
  const hasApiKey = !!anthropicApiKey?.trim();

  // Cost guard: only the first AI_DETECT_PAGE_CAP pages get the paid AI pass.
  // Beyond that we still run the free anchor-text pass so later pages aren't
  // ignored entirely — they just won't consume Claude credits.
  const aiPageLimit = Math.min(pageCount, AI_DETECT_PAGE_CAP);
  let aiPagesScanned = 0;

  for (let pageNum = 1; pageNum <= pageCount; pageNum++) {
    const page = await pdfDoc.getPage(pageNum);

    const dimensions: PageDimensions = {
      widthPts: page.view[2] - page.view[0],
      heightPts: page.view[3] - page.view[1],
    };

    let pageFieldsFound = false;

    // ── PRIMARY: AI Vision (first AI_DETECT_PAGE_CAP pages only) ────────────
    if (hasApiKey && pageNum <= aiPageLimit) {
      aiPagesScanned++;
      try {
        const aiResult = await detectFieldsWithAi(
          page,
          pageNum,
          dimensions,
          anthropicApiKey!,
          documentHash
        );
        stagesUsed.add('ai');

        if (aiResult.fields.length > 0) {
          const snappedFields = await snapToGeometry(aiResult.fields, page, dimensions);
          allFields.push(...snappedFields);
          pageFieldsFound = true;
          console.log(
            `[Detection] Page ${pageNum}: AI found ${aiResult.fields.length} fields ` +
              `(avg confidence: ${aiResult.averageConfidence.toFixed(2)})`
          );
        }
      } catch (aiErr) {
        console.warn(`[Detection] AI Vision failed on page ${pageNum}:`, aiErr);
        // Fall through to anchor text
      }
    }

    // ── FALLBACK: Anchor Text ──────────────────────────────────────────────
    // Runs when: no API key, or AI returned 0 fields for this page
    if (!pageFieldsFound) {
      try {
        const textResult = await detectAnchorText(page, pageNum, dimensions);
        stagesUsed.add('anchor_text');

        if (textResult.fields.length > 0) {
          allFields.push(...textResult.fields);
          console.log(
            `[Detection] Page ${pageNum}: Anchor text found ${textResult.fields.length} fields`
          );
        }
      } catch (textErr) {
        console.warn(`[Detection] Anchor text failed on page ${pageNum}:`, textErr);
      }
    }
  }

  // Deduplicate across all pages and stages
  const deduplicated = deduplicateFields(allFields);

  const lowConfidenceCount = deduplicated.filter(
    (f) => f.confidence < LOW_CONFIDENCE_THRESHOLD
  ).length;

  return {
    fields: deduplicated,
    pagesProcessed: pageCount,
    aiPagesScanned,
    stagesUsed: [...stagesUsed],
    processingTimeMs: Date.now() - startTime,
    lowConfidenceCount,
  };
}
