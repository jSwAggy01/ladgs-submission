// Client-side signed-PDF generation.
//
// Reads the original PDF + every sign_field's saved value and stamps the
// values onto a copy. Used by the "Download Signed PDF" button on
// EnvelopeDetail. We do this on demand rather than persisting a signed copy
// to Storage; persisting can be a follow-up but isn't needed for the user
// to actually get their signed document.

import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { supabase } from '@/lib/supabase';

interface FieldRow {
  id: string;
  field_type: string;
  page: number;        // 1-based
  x: number;           // % of page width (top-left origin)
  y: number;           // % of page height (top-left origin)
  width: number;       // % of page width
  height: number;      // % of page height
  value: string | null;
  recipient_id: string | null;
}

/**
 * Build the signed PDF bytes for an envelope.
 * Throws on any unrecoverable error so the caller can surface a toast.
 */
export async function buildSignedPdfBytes(envelopeId: string): Promise<Uint8Array> {
  // 1. Resolve the document for this envelope.
  const { data: doc, error: docErr } = await supabase
    .from('sign_documents')
    .select('id, storage_path')
    .eq('envelope_id', envelopeId)
    .order('order_index')
    .limit(1)
    .single();
  if (docErr || !doc) throw new Error(docErr?.message ?? 'Envelope has no document');

  // 2. Download original PDF bytes.
  const { data: blob, error: dlErr } = await supabase.storage
    .from('sign-documents')
    .download(doc.storage_path);
  if (dlErr || !blob) throw new Error(dlErr?.message ?? 'Could not download original PDF');
  const originalBytes = new Uint8Array(await blob.arrayBuffer());

  // 3. Pull every saved field value for this document.
  const { data: fields, error: fldErr } = await supabase
    .from('sign_fields')
    .select('id, field_type, page, x, y, width, height, value, recipient_id')
    .eq('document_id', doc.id);
  if (fldErr) throw new Error(fldErr.message);

  // 4. Stamp.
  return stampValuesOntoPdf(originalBytes, (fields ?? []) as FieldRow[]);
}

/**
 * Open the original PDF with pdf-lib, draw the saved value on top of each
 * field's recorded position, return the modified bytes. Best-effort: skips
 * unfilled fields silently and logs (but doesn't throw on) per-field failures.
 */
async function stampValuesOntoPdf(originalBytes: Uint8Array, fields: FieldRow[]): Promise<Uint8Array> {
  const pdf = await PDFDocument.load(originalBytes);
  const helvetica = await pdf.embedFont(StandardFonts.Helvetica);
  const pages = pdf.getPages();

  for (const f of fields) {
    if (!f.value) continue;
    const pageIndex = Math.max(0, Math.min(f.page - 1, pages.length - 1));
    const page = pages[pageIndex];
    if (!page) continue;
    const pw = page.getWidth();
    const ph = page.getHeight();

    // Convert top-left % coords → pdf-lib bottom-left point coords.
    const xPt = (f.x / 100) * pw;
    const widthPt = (f.width / 100) * pw;
    const heightPt = (f.height / 100) * ph;
    const yTopPt = (f.y / 100) * ph;
    const yPt = ph - yTopPt - heightPt;

    try {
      if (f.field_type === 'signature' && f.value.startsWith('data:image')) {
        // Signature is a data URL captured from the sign canvas.
        const [, b64] = f.value.split(',', 2);
        if (!b64) continue;
        const sigBytes = base64ToUint8Array(b64);
        const isJpeg = f.value.includes('image/jpeg');
        const img = isJpeg ? await pdf.embedJpg(sigBytes) : await pdf.embedPng(sigBytes);
        // Fit the signature inside the field bounds while preserving aspect ratio.
        const scaled = img.scaleToFit(widthPt, heightPt);
        const drawX = xPt + (widthPt - scaled.width) / 2;
        const drawY = yPt + (heightPt - scaled.height) / 2;
        page.drawImage(img, { x: drawX, y: drawY, width: scaled.width, height: scaled.height });
      } else if (f.field_type === 'checkmark') {
        // Boolean. Draw a thick check inside the field box if true.
        if (f.value === 'true' || f.value === '1' || f.value === 'on') {
          // Two line segments forming a checkmark.
          const cx = xPt + widthPt * 0.18;
          const cy = yPt + heightPt * 0.45;
          page.drawLine({
            start: { x: cx, y: cy },
            end: { x: xPt + widthPt * 0.42, y: yPt + heightPt * 0.18 },
            thickness: 1.6,
            color: rgb(0.07, 0.05, 0.02),
          });
          page.drawLine({
            start: { x: xPt + widthPt * 0.42, y: yPt + heightPt * 0.18 },
            end: { x: xPt + widthPt * 0.86, y: yPt + heightPt * 0.78 },
            thickness: 1.6,
            color: rgb(0.07, 0.05, 0.02),
          });
        }
      } else {
        // Text-like field (full_name, initials, date_signed, textbox, anything else).
        const text = f.value.trim();
        if (!text) continue;
        // Start with a size that comfortably fits the box height, then shrink
        // until the text width fits the box width too. Common case: a default
        // date_signed field at 12% width + the formatted "May 6, 2026" string
        // — at the original 14pt cap that's wider than the box, which used to
        // produce ugly truncation like "May 6, 2…". Auto-shrink keeps the
        // whole value visible whenever possible (down to a 7pt floor so it
        // stays readable; below that we still truncate).
        const maxWidth = Math.max(0, widthPt - 4);
        let targetSize = Math.min(heightPt * 0.7, 14);
        const minSize = 7;
        while (targetSize > minSize && helvetica.widthOfTextAtSize(text, targetSize) > maxWidth) {
          targetSize -= 0.5;
        }
        const fitText = truncateToFit(text, helvetica, targetSize, maxWidth);
        // Center the stamped text within the field box. The recipient's
        // input was rendered with text-align:center, so the final PDF must
        // match — left-aligned stamps look misaligned next to centered
        // sender-placed labels.
        const textWidth = helvetica.widthOfTextAtSize(fitText, targetSize);
        const drawX = xPt + Math.max(2, (widthPt - textWidth) / 2);
        page.drawText(fitText, {
          x: drawX,
          y: yPt + (heightPt - targetSize) / 2 + targetSize * 0.2,
          size: targetSize,
          font: helvetica,
          color: rgb(0.07, 0.05, 0.02),
        });
      }
    } catch (err) {
      // Per-field stamping errors shouldn't kill the whole download —
      // log and move on so the user still gets a PDF (with whatever
      // could be rendered).
      console.warn('Failed to stamp field', f.id, err);
    }
  }

  return await pdf.save();
}

/**
 * Trigger a browser download of the given PDF bytes with a friendly filename.
 * Handles the URL.createObjectURL / cleanup dance.
 */
export function triggerPdfDownload(bytes: Uint8Array, filename: string): void {
  // Some lib.dom typings narrow BlobPart away from Uint8Array; cast keeps both
  // strict TS configs and the runtime happy.
  const blob = new Blob([bytes as BlobPart], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  // Revoke after a tick so Safari/Firefox can pick up the click.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ── helpers ──

function base64ToUint8Array(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// Trim trailing characters and add an ellipsis if the rendered width exceeds
// `maxWidth`. Keeps the stamp from blowing past the field boundary.
function truncateToFit(text: string, font: import('pdf-lib').PDFFont, size: number, maxWidth: number): string {
  if (font.widthOfTextAtSize(text, size) <= maxWidth) return text;
  const ellipsis = '…';
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    const candidate = text.slice(0, mid) + ellipsis;
    if (font.widthOfTextAtSize(candidate, size) <= maxWidth) lo = mid;
    else hi = mid - 1;
  }
  return text.slice(0, lo) + ellipsis;
}
