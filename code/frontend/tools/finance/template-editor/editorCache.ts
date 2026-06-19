// SessionStorage cache for the template editor's working state. Lets the user
// click "Continue to Recipients" and then "Back to Editor" without losing
// their edits / placed fields. The cache is per-template-id and per-tab; it's
// dropped when the envelope is successfully created (`clearTemplateEditorCache`
// from EnvelopeNew) or when the user clicks "Back to Templates" in the editor.
//
// Note on consume-on-read: an earlier attempt removed the cache entry on read
// to bound the leak window. This breaks under React.StrictMode in dev, which
// double-invokes the loading effect — the first read consumes the entry, the
// second read finds nothing and the editor falls through to the stock DOCX,
// blowing away the user's work. We rely on the TTL plus the explicit clear
// sites (envelope success, Back to Templates, EnvelopeNew on success) instead.

import type { DetectedField } from './types';

const KEY_PREFIX = 'kit-finance-template-editor:';

export interface CachedEditorState {
  html: string;
  docTitle: string;
  fields: DetectedField[];
  savedAt: number; // epoch ms — used to drop very stale entries
}

// Drop cache entries older than this. Long enough to survive a round-trip
// through EnvelopeNew and back, short enough that yesterday's edits don't
// silently override a fresh "Open in Editor".
const MAX_AGE_MS = 1000 * 60 * 60 * 6; // 6 hours

function key(templateId: string): string {
  return KEY_PREFIX + templateId;
}

export function saveTemplateEditorCache(templateId: string, state: Omit<CachedEditorState, 'savedAt'>): void {
  if (!templateId) return;
  try {
    const payload: CachedEditorState = { ...state, savedAt: Date.now() };
    sessionStorage.setItem(key(templateId), JSON.stringify(payload));
  } catch {
    // Quota exceeded or storage disabled — silent best-effort.
  }
}

export function loadTemplateEditorCache(templateId: string): CachedEditorState | null {
  if (!templateId) return null;
  try {
    const raw = sessionStorage.getItem(key(templateId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CachedEditorState;
    if (!parsed || typeof parsed.html !== 'string' || !Array.isArray(parsed.fields)) return null;
    if (Date.now() - (parsed.savedAt ?? 0) > MAX_AGE_MS) {
      sessionStorage.removeItem(key(templateId));
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function clearTemplateEditorCache(templateId: string): void {
  if (!templateId) return;
  try { sessionStorage.removeItem(key(templateId)); } catch { /* ignore */ }
}
