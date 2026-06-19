import { useState, useEffect, useMemo } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import {
  ArrowLeft, PencilLine, Plus, ArrowRight, FileText, FilePdf, Sparkle, CheckCircle,
} from '@phosphor-icons/react';
import * as mammoth from 'mammoth';
import { supabase } from '@/lib/supabase';
import { B, A, CARD_SHADOW } from '@/theme/hybrid';
import { Badge, Button, EmptyState } from './components/ui';
import {
  BUILT_IN_TEMPLATES, CATEGORY_LABELS,
  getCustomTemplates,
  type BuiltInTemplate,
} from './templates';

/**
 * Template detail / preview page.
 *
 * Two-column layout: preview on the left (most of the width) and a sticky
 * action panel on the right with metadata + CTAs. Built-in DOCX templates
 * open in the editor; legacy PDF custom templates flow into direct field
 * placement on EnvelopePrepare.
 */
export default function TemplateDetail() {
  const { templateId } = useParams<{ templateId: string }>();
  const navigate = useNavigate();

  const { builtIn, custom } = useMemo(() => {
    const b = BUILT_IN_TEMPLATES.find(t => t.id === templateId) ?? null;
    const c = b ? null : (getCustomTemplates().find(t => t.id === templateId) ?? null);
    return { builtIn: b, custom: c };
  }, [templateId]);

  const isDocx = !!builtIn || custom?.kind === 'docx';

  const template: { title: string; description: string; category?: BuiltInTemplate['category']; fields?: string[] } | null =
    builtIn ?? (custom ? { title: custom.title, description: custom.description } : null);

  const [docxPreviewHtml, setDocxPreviewHtml] = useState<string | null>(null);
  const [pdfPreviewUrl, setPdfPreviewUrl] = useState<string | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let blobUrl = '';

    (async () => {
      if (!template) return;
      setLoadingPreview(true);
      try {
        if (builtIn) {
          // [STANDALONE-WEB ADAPTATION] Built-in DOCX preview relies on the
          // Electron-only window.signTemplates bridge (absent in the web build).
          // Skip quietly; DOCX templates are a desktop/appendix feature.
          if (!window.signTemplates?.readBuiltin) {
            if (!cancelled) setLoadingPreview(false);
            return;
          }
          const ab = await window.signTemplates.readBuiltin(builtIn.docxFile);
          if (cancelled) return;
          const result = await mammoth.convertToHtml({ arrayBuffer: ab });
          if (!cancelled) setDocxPreviewHtml(result.value || '<p><em>Empty document.</em></p>');
        } else if (custom?.kind === 'docx' && custom.storagePath) {
          const { data: blob, error } = await supabase.storage
            .from('sign-documents')
            .download(custom.storagePath);
          if (error || !blob) throw new Error(error?.message || 'Could not load template');
          const ab = await blob.arrayBuffer();
          if (cancelled) return;
          const result = await mammoth.convertToHtml({ arrayBuffer: ab });
          if (!cancelled) setDocxPreviewHtml(result.value || '<p><em>Empty document.</em></p>');
        } else if (custom?.storagePath) {
          const { data, error } = await supabase.storage
            .from('sign-documents')
            .download(custom.storagePath);
          if (error || !data) throw new Error(error?.message || 'Could not load preview');
          blobUrl = URL.createObjectURL(data);
          if (!cancelled) setPdfPreviewUrl(blobUrl);
        }
      } catch (err) {
        console.error('Failed to load template preview:', err);
      } finally {
        if (!cancelled) setLoadingPreview(false);
      }
    })();

    return () => {
      cancelled = true;
      if (blobUrl) URL.revokeObjectURL(blobUrl);
    };
    // Deps are stable primitives only. `template` is recomputed inline every
    // render (new object identity for the custom branch), so including it
    // here re-runs the effect on every render — the cleanup cancels the
    // in-flight download before it can land, leaving the preview stuck on
    // "Loading…". Stick to the source of truth: the file/path/kind keys.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [builtIn?.docxFile, custom?.storagePath, custom?.kind]);

  if (!template) {
    return (
      <div className="absolute inset-0 overflow-y-auto px-9 py-8 scrollbar-none">
        <div className="max-w-2xl mx-auto pt-8">
          <EmptyState
            icon={<FileText size={28} weight="duotone" />}
            title="Template not found"
            body="This template may have been deleted or the link is incorrect."
            primary={
              <Button onClick={() => navigate('/finance/templates')} variant="primary" size="sm">
                Back to Templates
              </Button>
            }
          />
        </div>
      </div>
    );
  }

  function openInEditor() {
    navigate(`/finance/templates/${templateId}/edit`);
  }

  async function handleLegacyPdfCreate() {
    if (!custom?.storagePath) return;
    const { data: blob, error } = await supabase.storage
      .from('sign-documents')
      .download(custom.storagePath);
    if (error || !blob) return;
    const file = new File([blob], custom.pdfName || 'template.pdf', { type: 'application/pdf' });
    navigate('/finance/envelopes/new', {
      state: {
        templateTitle: template?.title,
        templateMessage: template?.description,
        templateFile: file,
        templateFileName: custom.pdfName,
      },
    });
  }

  return (
    <div
      className="absolute inset-0 overflow-y-auto px-9 py-8 scrollbar-none"
      style={{ animation: 'fadeUp 0.5s ease-out' }}
    >
      <div className="max-w-[1180px] mx-auto flex flex-col gap-4">
        {/* Back */}
        <button
          onClick={() => navigate(-1)}
          className="flex items-center gap-2 text-[13px] font-semibold cursor-pointer transition-colors w-fit"
          style={{ color: B.textFade, background: 'transparent', border: 'none' }}
          onMouseEnter={(e) => (e.currentTarget.style.color = B.text)}
          onMouseLeave={(e) => (e.currentTarget.style.color = B.textFade)}
        >
          <ArrowLeft size={14} weight="bold" />
          Back to Templates
        </button>

        <div className="grid grid-cols-1 lg:grid-cols-[1fr_320px] gap-5 items-start">
          {/* ── Preview pane (left) ───────────────────────────────── */}
          <div
            className="rounded-[18px] overflow-hidden"
            style={{ background: '#fff', border: `1px solid ${B.borderCard}`, boxShadow: CARD_SHADOW }}
          >
            <div className="flex items-center justify-between px-5 py-3"
              style={{ borderBottom: `1px solid ${B.border}` }}>
              <div className="flex items-center gap-2 text-[12px] font-bold" style={{ color: B.textMid }}>
                {isDocx ? <FileText size={14} weight="bold" /> : <FilePdf size={14} weight="bold" />}
                {isDocx ? 'Document preview' : 'PDF preview'}
              </div>
              {custom && (
                <span className="text-[11.5px]" style={{ color: B.textFaint }}>{custom.pdfName}</span>
              )}
            </div>
            <div style={{ height: 640, overflowY: 'auto', background: B.warm }}>
              {loadingPreview ? (
                <div className="flex items-center justify-center h-full">
                  <span className="text-[13px]" style={{ color: B.textFade }}>Loading preview…</span>
                </div>
              ) : docxPreviewHtml ? (
                <div className="p-8 max-w-[816px] mx-auto">
                  <div
                    className="rounded-md p-10"
                    style={{
                      background: '#fff',
                      boxShadow: '0 1px 2px rgba(0,0,0,0.04), 0 8px 24px rgba(0,0,0,0.05)',
                      fontFamily: 'Georgia, "Times New Roman", serif',
                      fontSize: 14,
                      lineHeight: 1.6,
                      color: B.text,
                    }}
                    dangerouslySetInnerHTML={{ __html: docxPreviewHtml }}
                  />
                </div>
              ) : pdfPreviewUrl ? (
                <iframe
                  src={pdfPreviewUrl}
                  className="w-full border-0"
                  style={{ height: '100%', background: '#fff' }}
                  title="PDF Preview"
                />
              ) : (
                <div className="flex items-center justify-center h-full">
                  <span className="text-[13px]" style={{ color: B.textFade }}>Preview unavailable</span>
                </div>
              )}
            </div>
          </div>

          {/* ── Sticky action panel (right) ───────────────────────── */}
          <div className="lg:sticky lg:top-4 flex flex-col gap-3">
            <div
              className="rounded-[18px] p-5 flex flex-col gap-4"
              style={{ background: '#fff', border: `1px solid ${B.borderCard}`, boxShadow: CARD_SHADOW }}
            >
              <div className="flex items-start gap-3">
                <div
                  className="w-11 h-11 rounded-xl flex items-center justify-center shrink-0"
                  style={{ background: A.soft, border: `1px solid ${A.med}` }}
                >
                  <PencilLine size={20} weight="duotone" style={{ color: A.main }} />
                </div>
                <div className="min-w-0">
                  <h1 className="text-[17px] font-extrabold leading-tight" style={{ color: B.text, letterSpacing: '-0.01em' }}>
                    {template.title}
                  </h1>
                  <div className="flex flex-wrap items-center gap-1.5 mt-1.5">
                    {builtIn?.category && (
                      <Badge variant="neutral" uppercase className="text-[10px]">
                        {CATEGORY_LABELS[builtIn.category]}
                      </Badge>
                    )}
                    {custom && (
                      <Badge variant="accent" uppercase className="text-[10px]">Custom</Badge>
                    )}
                    <Badge variant="neutral" uppercase className="text-[10px]">
                      {isDocx ? 'DOCX' : 'PDF'}
                    </Badge>
                  </div>
                </div>
              </div>

              {template.description && (
                <p className="text-[12.5px] leading-relaxed" style={{ color: B.textSoft }}>
                  {template.description}
                </p>
              )}

              {/* Primary action */}
              {isDocx ? (
                <Button
                  onClick={openInEditor}
                  variant="primary"
                  size="md"
                  fullWidth
                  leadingIcon={<Sparkle size={14} weight="bold" />}
                  trailingIcon={<ArrowRight size={14} weight="bold" />}
                >
                  Use this template
                </Button>
              ) : (
                <Button
                  onClick={handleLegacyPdfCreate}
                  variant="primary"
                  size="md"
                  fullWidth
                  leadingIcon={<Plus size={14} weight="bold" />}
                >
                  Send for signature
                </Button>
              )}

              {isDocx && (
                <p className="text-[11.5px] -mt-1.5" style={{ color: B.textFade, lineHeight: 1.45 }}>
                  Opens the editor so you can fill in any sender fields, then continues to recipient setup.
                </p>
              )}
            </div>

            {/* Fields contained — built-in templates only */}
            {builtIn?.fields && builtIn.fields.length > 0 && (
              <div
                className="rounded-[18px] p-5"
                style={{ background: '#fff', border: `1px solid ${B.borderCard}`, boxShadow: CARD_SHADOW }}
              >
                <h3 className="text-[11.5px] font-bold uppercase tracking-wider mb-3" style={{ color: B.textFaint }}>
                  Includes
                </h3>
                <ul className="flex flex-col gap-1.5">
                  {builtIn.fields.map(field => (
                    <li key={field} className="flex items-center gap-2 text-[12.5px]" style={{ color: B.textMid }}>
                      <CheckCircle size={13} weight="fill" style={{ color: A.main }} />
                      {field}
                    </li>
                  ))}
                </ul>
                <p className="text-[11px] mt-3 leading-relaxed" style={{ color: B.textFade }}>
                  You'll fill these in on the next step. Recipients add their signatures, dates, and initials after.
                </p>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
