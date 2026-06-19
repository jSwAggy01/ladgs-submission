// ============================================================================
// ai-detect-fields — Claude Vision proxy for PDF form-field detection
// ============================================================================
// Standalone-web replacement for the desktop build's main-process
// `vision-detect` IPC handler. The browser renders a PDF page to a base64 PNG
// and POSTs it here; this function calls the Anthropic Messages API with
// Claude's vision capability and returns the model's raw JSON text. The
// ANTHROPIC_API_KEY never leaves the server.
//
// Request  (POST, Authorization: Bearer <supabase user JWT>):
//   { "base64Image": "<base64 PNG, no data: prefix>", "documentHash"?: "...", "pageNumber"?: 1 }
// Response (200):
//   { "raw": "<model JSON text: { \"fields\": [ ... ] }>" }
//
// Deploy:  supabase functions deploy ai-detect-fields
// Secrets: ANTHROPIC_API_KEY   (Project Settings → Edge Functions → Secrets)
// ============================================================================

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const ANTHROPIC_API_KEY = Deno.env.get('ANTHROPIC_API_KEY')!;
const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

// Must match the renderer's allow-list expectation. The desktop build used
// claude-opus-4-7 for dense-form accuracy.
const VISION_MODEL = 'claude-opus-4-7';
const MAX_TOKENS = 4096; // dense forms emit 20+ decimal-heavy fields; 1024 truncated the JSON.

const SYSTEM_PROMPT = `You are a document field detector. Analyze this document page image and identify locations where a person would need to fill in information to sign or complete the document.

Return ONLY valid JSON. No preamble. No explanation. No markdown fences.

{
  "fields": [
    {
      "type": "signature | initials | full_name | date_signed | textbox | checkmark",
      "x": <float 0.0-1.0, left edge normalized>,
      "y": <float 0.0-1.0, top edge normalized>,
      "width": <float 0.0-1.0, normalized>,
      "height": <float 0.0-1.0, normalized>,
      "confidence": <float 0.0-1.0>,
      "near_text": "<up to 30 chars of nearest label text, or empty string>"
    }
  ]
}

Rules:
- x=0 is left edge, x=1 is right edge
- y=0 is top edge, y=1 is bottom edge
- Place fields in BLANK AREAS where a person would write — NOT on top of existing text or labels
- For table-based forms: place fields in the empty cells/rows, not on column headers
- Do not include fields that already have content filled in
- Only include fields you are confident about (confidence >= 0.6)
- signature fields are typically 2–3x wider than they are tall
- date_signed fields are typically short and narrow
- checkmark fields are approximately square and small (< 3% of page width)
- full_name and textbox fields are wide rectangles
- initials fields are smaller than signature fields
- If a blank line (underscores) appears after a label, the field goes on/over that blank line
- If a table row is empty below column headers like "Name", "Date", "Signature", place fields in those empty cells`;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

// Bound the Anthropic call so a network stall can't hang the request forever.
const ANTHROPIC_TIMEOUT_MS = 90_000;

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') {
    return json({ error: 'method_not_allowed' }, 405);
  }

  // Top-level guard: any unhandled throw below becomes a readable JSON error
  // instead of an opaque 503 from the edge runtime (which tells the client
  // nothing and silently triggers the anchor-text fallback).
  try {
    // ── Fail fast if a required secret is missing ──────────────────────────
    if (!ANTHROPIC_API_KEY) {
      return json({ error: 'missing_anthropic_key', detail: 'ANTHROPIC_API_KEY is not set in the edge function env.' }, 500);
    }

    // ── Authenticate the caller (Supabase user JWT) ────────────────────────
    const authHeader = req.headers.get('Authorization') ?? '';
    const token = authHeader.replace(/^Bearer\s+/i, '');
    if (!token) return json({ error: 'unauthenticated' }, 401);

    const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);
    const { data: userData, error: userErr } = await admin.auth.getUser(token);
    if (userErr || !userData?.user) return json({ error: 'invalid_token' }, 401);

    const body = await req.json().catch(() => ({}));
    const base64Image: string | undefined = body.base64Image;
    const documentHash: string | undefined = body.documentHash;
    const pageNumber: number | undefined = body.pageNumber;
    if (!base64Image) return json({ error: 'missing base64Image' }, 400);

    // ── Cache hit? Return the stored model JSON without re-billing. ─────────
    if (documentHash && typeof pageNumber === 'number') {
      const { data: cached } = await admin
        .from('ai_field_analysis_cache')
        .select('raw_response')
        .eq('document_hash', documentHash)
        .eq('page_number', pageNumber)
        .maybeSingle();
      if (cached?.raw_response) {
        return json({ raw: JSON.stringify(cached.raw_response) });
      }
    }

    // ── Call Claude Vision (with a hard timeout) ───────────────────────────
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ANTHROPIC_TIMEOUT_MS);
    let aiResp: Response;
    try {
      aiResp = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'content-type': 'application/json',
          'x-api-key': ANTHROPIC_API_KEY,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: VISION_MODEL,
          max_tokens: MAX_TOKENS,
          system: SYSTEM_PROMPT,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'image', source: { type: 'base64', media_type: 'image/png', data: base64Image } },
                { type: 'text', text: 'Identify all fillable fields in this document page.' },
              ],
            },
          ],
        }),
      });
    } catch (e) {
      // fetch threw (network/DNS/abort) — the edge runtime couldn't reach the
      // Anthropic API. Surface it clearly instead of crashing to a 503.
      const aborted = (e as Error)?.name === 'AbortError';
      return json({
        error: aborted ? 'anthropic_timeout' : 'anthropic_unreachable',
        detail: aborted
          ? `No response from Anthropic within ${ANTHROPIC_TIMEOUT_MS / 1000}s.`
          : `Could not reach api.anthropic.com from the edge runtime: ${String((e as Error)?.message ?? e)}`,
      }, 502);
    } finally {
      clearTimeout(timer);
    }

    if (!aiResp.ok) {
      const detail = await aiResp.text();
      return json({ error: 'anthropic_error', status: aiResp.status, detail }, 502);
    }

    const aiJson = await aiResp.json();
    const raw: string = (aiJson.content ?? [])
      .filter((b: { type: string }) => b.type === 'text')
      .map((b: { text: string }) => b.text)
      .join('');

    // ── Persist to cache (best-effort; parsed for storage, raw passed back). ──
    if (documentHash && typeof pageNumber === 'number') {
      let parsed: unknown = { fields: [] };
      try {
        parsed = JSON.parse(raw.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim());
      } catch { /* store nothing structured if it didn't parse */ }
      await admin.from('ai_field_analysis_cache').upsert(
        { document_hash: documentHash, page_number: pageNumber, raw_response: parsed, model_used: VISION_MODEL },
        { onConflict: 'document_hash,page_number' },
      );
    }

    return json({ raw });
  } catch (err) {
    console.error('[ai-detect-fields] unhandled error:', err);
    return json({ error: 'detection_failed', detail: String((err as Error)?.message ?? err) }, 500);
  }
});

function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...CORS, 'content-type': 'application/json' },
  });
}
