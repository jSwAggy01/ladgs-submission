// Canonical name/initials helpers shared across the finance (e-sign) tool.
// Keeps EnvelopeDetail, DocumentsView, EnvelopePrepare, and the recipient
// signing page (sign edge function) in agreement on how a recipient's name
// is rendered. The signing edge function duplicates the deriveInitials logic
// inline because Deno can't import from src/.

export function deriveInitials(name: string | null | undefined): string {
  const cleaned = (name ?? '').trim().replace(/\s+/g, ' ');
  if (!cleaned) return '?';
  const words = cleaned.split(' ');
  if (words.length === 1) {
    // Single word entities ("NASA", "Hollywood", "Bo", "X") → first 2 chars.
    return words[0].slice(0, 2).toUpperCase();
  }
  // Multi-word names → first letter of first + last word ("Mary Anne Robins" → "MR").
  return (words[0][0] + words[words.length - 1][0]).toUpperCase();
}

export function deriveFullName(name: string | null | undefined): string {
  return (name ?? '').trim().replace(/\s+/g, ' ');
}
