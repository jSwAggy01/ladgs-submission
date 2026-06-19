// ─── AI Vision Detector (Stage 3) ───────────────────────────────────────────────
//
// Uses Claude's vision capability to analyze a rendered PDF page image and
// identify locations where a person would need to fill in information.
// Returns normalized (0.0–1.0) coordinates that are then converted to percentages.
//
// API calls are proxied through the `ai-detect-fields` Supabase Edge Function.
// No API key is exposed to the browser — the function holds ANTHROPIC_API_KEY
// server-side, authorizes the caller via their Supabase JWT, and caches results
// per (document_hash, page) in ai_field_analysis_cache.
//
// [STANDALONE-WEB ADAPTATION] The desktop build called this through an Electron
// IPC bridge (`window.chat.visionDetect`). The web build calls the edge function
// directly with supabase.functions.invoke — see callVisionDetect() below.

import type {
  DetectedField,
  DetectionStageResult,
  PageDimensions,
  FieldType,
} from './types';
import { DEFAULT_FIELD_SIZES } from './constants';
import { supabase } from '@/lib/supabase';

// Browser → edge function. Returns the model's raw JSON text (the same string
// the desktop IPC bridge used to return), so the parsing code below is unchanged.
async function callVisionDetect(
  base64Image: string,
  documentHash?: string,
  pageNumber?: number,
): Promise<string> {
  const { data, error } = await supabase.functions.invoke('ai-detect-fields', {
    body: { base64Image, documentHash, pageNumber },
  });
  if (error) throw error;
  return (data as { raw: string }).raw;
}

// ── In-memory result cache ───────────────────────────────────────────────────
const resultCache = new Map<string, DetectedField[]>();

// ── Raw field from Claude response ───────────────────────────────────────────

interface RawAiField {
  type: string;
  x: number;
  y: number;
  width: number;
  height: number;
  confidence: number;
  near_text?: string;
}

// ── Coordinate conversion ────────────────────────────────────────────────────

function normalizedToPercent(
  field: RawAiField,
  _dimensions: PageDimensions
): { x: number; y: number; width: number; height: number } {
  return {
    x: Math.max(0, Math.min(field.x * 100, 100)),
    y: Math.max(0, Math.min(field.y * 100, 100)),
    width: Math.max(1, field.width * 100),
    height: Math.max(0.5, field.height * 100),
  };
}

// ── Field type validation ────────────────────────────────────────────────────

const VALID_TYPES = new Set<FieldType>([
  'signature', 'initials', 'full_name', 'date_signed', 'textbox', 'checkmark',
]);

function isValidFieldType(t: string): t is FieldType {
  return VALID_TYPES.has(t as FieldType);
}

// ── Page rendering ───────────────────────────────────────────────────────────

async function renderPageToBase64(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  page: any,
  scale = 2.0
): Promise<string> {
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = viewport.width;
  canvas.height = viewport.height;

  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  await page.render({ canvasContext: ctx as never, viewport }).promise;

  const dataUrl = canvas.toDataURL('image/png');
  return dataUrl.split(',')[1];
}

// ── Main detector function ───────────────────────────────────────────────────

export async function detectFieldsWithAi(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  page: any,
  pageNum: number,
  dimensions: PageDimensions,
  _apiKey: string,
  documentHash?: string
): Promise<DetectionStageResult> {
  const cacheKey = `${documentHash ?? 'nohash'}:${pageNum}`;
  if (documentHash && resultCache.has(cacheKey)) {
    const cached = resultCache.get(cacheKey)!;
    return {
      fields: cached,
      meetsThreshold: cached.length > 0,
      averageConfidence: cached.length
        ? cached.reduce((s, f) => s + f.confidence, 0) / cached.length
        : 0,
    };
  }

  const base64Image = await renderPageToBase64(page, 2.0);

  // Route through the ai-detect-fields edge function (no API key in the browser)
  const rawText: string = await callVisionDetect(base64Image, documentHash, pageNum);

  const cleaned = rawText
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/, '')
    .trim();

  let parsedFields: RawAiField[] = [];
  try {
    const parsed = JSON.parse(cleaned);
    if (Array.isArray(parsed.fields)) {
      parsedFields = parsed.fields;
    }
  } catch {
    // The response was likely truncated mid-array (hit max_tokens). Rather
    // than discard everything and fall back to anchor-text, salvage every
    // COMPLETE field object. Field objects are flat (no nested braces), so a
    // {…} match with no inner braces captures each whole one; the incomplete
    // trailing object simply doesn't match.
    for (const m of cleaned.match(/\{[^{}]*\}/g) ?? []) {
      try {
        parsedFields.push(JSON.parse(m));
      } catch {
        // skip a single malformed object
      }
    }
    if (parsedFields.length > 0) {
      console.warn(`[AI Vision] Response was truncated — salvaged ${parsedFields.length} complete fields`);
    } else {
      console.warn('[AI Vision] Failed to parse response JSON:', rawText);
      return { fields: [], meetsThreshold: false, averageConfidence: 0 };
    }
  }

  const fields: DetectedField[] = [];
  for (const raw of parsedFields) {
    if (!isValidFieldType(raw.type)) continue;
    if (typeof raw.confidence !== 'number' || raw.confidence < 0.4) continue;

    const pct = normalizedToPercent(raw, dimensions);

    const defaults = DEFAULT_FIELD_SIZES[raw.type];
    const width = pct.width < 1 ? defaults.width : pct.width;
    const height = pct.height < 0.5 ? defaults.height : pct.height;

    fields.push({
      id: crypto.randomUUID(),
      fieldType: raw.type,
      pageNumber: pageNum,
      x: Math.min(pct.x, 100 - width),
      y: Math.min(pct.y, 100 - height),
      width,
      height,
      confidence: raw.confidence,
      detectionSource: 'ai',
      nearText: raw.near_text?.substring(0, 30),
    });
  }

  if (documentHash) {
    resultCache.set(cacheKey, fields);
  }

  const avgConfidence = fields.length
    ? fields.reduce((s, f) => s + f.confidence, 0) / fields.length
    : 0;

  return {
    fields,
    meetsThreshold: fields.length > 0 && avgConfidence >= 0.6,
    averageConfidence: avgConfidence,
  };
}

export function clearAiCache(): void {
  resultCache.clear();
}
