import { useEffect, useState } from 'react';
import * as mammoth from 'mammoth';
import * as pdfjsLib from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { FileText, CircleNotch } from '@phosphor-icons/react';
import { supabase } from '@/lib/supabase';
import { B } from '@/theme/hybrid';
import type { BuiltInTemplate, CustomTemplate } from '../templates';

// One-shot pdf.js worker init — safe to repeat; subsequent assignments no-op.
pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl;

// In-memory + sessionStorage cache for both DOCX html and PDF data-URL
// thumbs. Keys are stable per template source (filename or storage path)
// so re-mounting cards is free after the first render.
const SESSION_HTML_PREFIX = 'esig:template-thumb-html:';
const SESSION_PDF_PREFIX  = 'esig:template-thumb-pdf:';
const htmlCache = new Map<string, string>();
const pdfCache  = new Map<string, string>();

function readSession(key: string, prefix: string, mem: Map<string, string>): string | null {
  if (mem.has(key)) return mem.get(key)!;
  try {
    const v = sessionStorage.getItem(prefix + key);
    if (v) mem.set(key, v);
    return v;
  } catch { return null; }
}
function writeSession(key: string, prefix: string, mem: Map<string, string>, value: string) {
  mem.set(key, value);
  try { sessionStorage.setItem(prefix + key, value); } catch { /* quota — drop the disk copy */ }
}

interface TemplateThumbnailProps {
  template: { builtIn: BuiltInTemplate } | { custom: CustomTemplate };
}

// Renders a tiny first-page preview. DOCX → mammoth html scaled with CSS
// transform. PDF → pdf.js renders page 1 to an offscreen canvas which is
// then exported to a data URL and dropped into an <img>.
export function TemplateThumbnail({ template }: TemplateThumbnailProps) {
  const [html, setHtml] = useState<string | null>(null);
  const [pdfDataUrl, setPdfDataUrl] = useState<string | null>(null);
  const [error, setError] = useState(false);

  const cacheKey =
    'builtIn' in template
      ? `builtin:${template.builtIn.docxFile}`
      : `custom:${template.custom.storagePath}`;
  const isPdf = 'custom' in template && template.custom.kind !== 'docx';

  useEffect(() => {
    let cancelled = false;

    // PDF path — render page 1 with pdf.js and cache the data URL.
    if (isPdf) {
      const cached = readSession(cacheKey, SESSION_PDF_PREFIX, pdfCache);
      if (cached) { setPdfDataUrl(cached); return; }
      (async () => {
        try {
          if (!('custom' in template) || !template.custom.storagePath) return;
          const { data: blob, error: dlErr } = await supabase.storage
            .from('sign-documents')
            .download(template.custom.storagePath);
          if (dlErr || !blob) throw dlErr ?? new Error('download failed');
          const ab = await blob.arrayBuffer();
          if (cancelled) return;
          const pdf = await pdfjsLib.getDocument({ data: new Uint8Array(ab) }).promise;
          const page = await pdf.getPage(1);
          // Render at fixed CSS-pixel width so the thumbnail is sharp on
          // hi-DPI displays without burning memory on huge PDFs.
          const baseViewport = page.getViewport({ scale: 1 });
          const targetWidth = 540;
          const scale = targetWidth / baseViewport.width;
          const viewport = page.getViewport({ scale });
          const canvas = document.createElement('canvas');
          canvas.width = Math.ceil(viewport.width);
          canvas.height = Math.ceil(viewport.height);
          const ctx = canvas.getContext('2d');
          if (!ctx) throw new Error('no 2d context');
          await page.render({ canvasContext: ctx, viewport }).promise;
          if (cancelled) return;
          const dataUrl = canvas.toDataURL('image/jpeg', 0.78);
          writeSession(cacheKey, SESSION_PDF_PREFIX, pdfCache, dataUrl);
          setPdfDataUrl(dataUrl);
        } catch (err) {
          if (!cancelled) {
            console.warn('PDF thumbnail render failed:', err);
            setError(true);
          }
        }
      })();
      return () => { cancelled = true; };
    }

    // DOCX path — mammoth to scaled html.
    const cached = readSession(cacheKey, SESSION_HTML_PREFIX, htmlCache);
    if (cached) { setHtml(cached); return; }
    (async () => {
      try {
        let ab: ArrayBuffer | null = null;
        if ('builtIn' in template) {
          // [STANDALONE-WEB ADAPTATION] Built-in DOCX templates are read via the
          // Electron-only window.signTemplates bridge, absent in the web build.
          // Fall back to the document-icon placeholder instead of throwing.
          if (!window.signTemplates?.readBuiltin) {
            if (!cancelled) setError(true);
            return;
          }
          ab = await window.signTemplates.readBuiltin(template.builtIn.docxFile);
        } else if (template.custom.storagePath) {
          const { data: blob, error: dlErr } = await supabase.storage
            .from('sign-documents')
            .download(template.custom.storagePath);
          if (dlErr || !blob) throw dlErr ?? new Error('download failed');
          ab = await blob.arrayBuffer();
        }
        if (!ab || cancelled) return;
        const result = await mammoth.convertToHtml({ arrayBuffer: ab });
        if (cancelled) return;
        const value = result.value || '<p><em>Empty document.</em></p>';
        writeSession(cacheKey, SESSION_HTML_PREFIX, htmlCache, value);
        setHtml(value);
      } catch (err) {
        if (!cancelled) {
          console.warn('DOCX thumbnail render failed:', err);
          setError(true);
        }
      }
    })();
    return () => { cancelled = true; };
  }, [cacheKey, isPdf, template]);

  return (
    <div
      className="relative w-full overflow-hidden rounded-xl shrink-0"
      style={{
        aspectRatio: '4 / 3',
        background: '#fff',
        border: `1px solid ${B.border}`,
      }}
    >
      <div
        aria-hidden
        className="absolute inset-0"
        style={{ background: 'linear-gradient(180deg, #fcfaf6 0%, #f3efe9 100%)' }}
      />

      {/* PDF first-page raster — fills the frame from the top so the
          header of the document is visible (where most action sits). */}
      {pdfDataUrl ? (
        <img
          src={pdfDataUrl}
          alt=""
          aria-hidden
          className="absolute top-0 left-0 w-full"
          style={{ pointerEvents: 'none', userSelect: 'none' }}
          draggable={false}
        />
      ) : html ? (
        <div
          aria-hidden
          className="absolute top-0 left-0"
          style={{
            width: 816,
            transform: 'scale(0.28)',
            transformOrigin: 'top left',
            color: '#1a1816',
            fontFamily: 'Georgia, "Times New Roman", serif',
            fontSize: 13,
            lineHeight: 1.5,
            padding: 36,
            pointerEvents: 'none',
            userSelect: 'none',
          }}
          dangerouslySetInnerHTML={{ __html: html }}
        />
      ) : error ? (
        <div className="absolute inset-0 flex items-center justify-center" style={{ color: B.textFaint }}>
          <FileText size={28} weight="duotone" />
        </div>
      ) : (
        <div className="absolute inset-0 flex items-center justify-center" style={{ color: B.textFaint }}>
          <CircleNotch size={20} weight="bold" className="animate-spin" />
        </div>
      )}
      <div
        aria-hidden
        className="absolute bottom-0 left-0 right-0 h-10 pointer-events-none"
        style={{ background: 'linear-gradient(180deg, rgba(255,255,255,0) 0%, #fff 100%)' }}
      />
    </div>
  );
}
