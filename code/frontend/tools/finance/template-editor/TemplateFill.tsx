import { useEffect, useMemo, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, ArrowRight, CircleNotch } from '@phosphor-icons/react';
import { toast } from 'sonner';
import { B, A, CARD_SHADOW } from '@/theme/hybrid';
import { Button } from '../components/ui';
import { applyFieldValues, serializeFinalHtml } from './fieldDetection';
import type { DetectedField } from './types';

// Inserted between TemplateEditor → EnvelopeNew. Collects values for every
// sender-fill data field, substitutes them into the working HTML, then runs
// the existing renderToPdf + envelope-create flow.
//
// All sender-fill fields are required (per the locked-in answer to the
// "unfilled data" clarifying question). Continue is disabled until every
// input has a non-empty value.
export default function TemplateFill() {
  const navigate = useNavigate();
  const location = useLocation();
  const { templateId } = useParams<{ templateId: string }>();

  const state = location.state as {
    docTitle?: string;
    editorHtml?: string;
    fields?: DetectedField[];
  } | null;

  // Guard: if the user navigated here directly (no state), bounce back.
  useEffect(() => {
    if (!state?.editorHtml || !state.fields) {
      navigate(`/finance/templates/${templateId}/edit`, { replace: true });
    }
  }, [state, navigate, templateId]);

  // Every detected field in the editor is data the sender enters here.
  // Recipient action fields (signature, date_signed, etc.) are placed later
  // on EnvelopePrepare and never originate from the editor.
  const fields = useMemo<DetectedField[]>(() => state?.fields ?? [], [state?.fields]);

  // Render duplicates with a (n) suffix in the form labels so the user can tell
  // them apart. The DOM substitution still uses field IDs, not names.
  const labeledFields = useMemo(() => {
    const counts: Record<string, number> = {};
    return fields.map(f => {
      const n = (counts[f.name] = (counts[f.name] || 0) + 1);
      return { ...f, displayLabel: n > 1 ? `${f.name} (${n})` : f.name };
    });
  }, [fields]);

  const [values, setValues] = useState<Record<string, string>>({});
  const [touched, setTouched] = useState<Record<string, boolean>>({});
  const [submitting, setSubmitting] = useState(false);

  function setValue(id: string, v: string) {
    setValues(curr => ({ ...curr, [id]: v }));
  }

  function markTouched(id: string) {
    setTouched(curr => ({ ...curr, [id]: true }));
  }

  // Every detected field is required.
  const allFilled = fields.every(f => (values[f.id] ?? '').trim().length > 0);

  async function handleContinue() {
    if (!state?.editorHtml || !state.docTitle) return;
    if (!allFilled) {
      // Mark every empty field as touched so the inline "Required" copy renders.
      const next: Record<string, boolean> = { ...touched };
      for (const f of fields) {
        if (!(values[f.id] ?? '').trim()) next[f.id] = true;
      }
      setTouched(next);
      toast.warning('Fill every required field before continuing.');
      return;
    }
    setSubmitting(true);
    try {
      // 1) Substitute every detected field with the sender's value.
      const filled = applyFieldValues(state.editorHtml, values);
      // 2) Wrap in a temp DOM so serializeFinalHtml can clone-and-clean.
      const tmp = document.createElement('div');
      tmp.innerHTML = filled;
      const printHtml = serializeFinalHtml(tmp);
      // 3) Render to PDF via main-process IPC.
      const result = await window.signTemplates.renderToPdf(printHtml, state.docTitle);
      // 4) Hand off to EnvelopeNew. The PDF has every sender value baked in
      //    as plain text; no sign_fields rows are pre-inserted. Recipient
      //    action fields (signature, date_signed, etc.) are placed by the
      //    sender in EnvelopePrepare.
      navigate('/finance/envelopes/new', {
        state: {
          templateId,
          templateTitle: state.docTitle,
          templateMessage: '',
          templatePdfBytes: result.pdfBytes,
          templateFileName: state.docTitle.replace(/[^a-z0-9]+/gi, '-').toLowerCase() + '.pdf',
        },
      });
    } catch (err) {
      console.error('TemplateFill submit failed:', err);
      toast.error(err instanceof Error ? err.message : 'Failed to generate PDF');
      setSubmitting(false);
    }
  }

  // ─── Render ─────────────────────────────────────────────────────────────
  if (!state?.editorHtml || !state.fields) {
    return null; // useEffect above will redirect
  }

  return (
    <div
      className="absolute inset-0 overflow-y-auto px-9 py-8 scrollbar-none"
      style={{ animation: 'fadeUp 0.5s ease-out' }}
    >
      <div className="max-w-[640px] mx-auto flex flex-col gap-5">
        <button
          onClick={() => navigate(-1)}
          className="flex items-center gap-2 text-[13px] font-semibold cursor-pointer transition-colors w-fit"
          style={{ color: B.textFade, background: 'transparent', border: 'none' }}
          onMouseEnter={e => (e.currentTarget.style.color = B.text)}
          onMouseLeave={e => (e.currentTarget.style.color = B.textFade)}
        >
          <ArrowLeft size={14} weight="bold" /> Back to Editor
        </button>

        <div className="flex items-center justify-between">
          <h1 className="text-[24px] font-extrabold" style={{ color: B.text, letterSpacing: '-0.02em' }}>
            Fill in Document Details
          </h1>
        </div>
        <p className="text-[13px] -mt-2" style={{ color: B.textSoft }}>
          Enter the data for <strong>{state.docTitle}</strong>. These values are baked into the PDF — recipients won't be asked to fill them.
        </p>

        {fields.length === 0 ? (
          <div
            className="rounded-[18px] p-6 text-center"
            style={{ background: '#fff', border: `1px solid ${B.borderCard}`, boxShadow: CARD_SHADOW }}
          >
            <p className="text-[14px]" style={{ color: B.textSoft }}>
              No data fields to fill. Continuing to recipients…
            </p>
          </div>
        ) : (
          <div
            className="rounded-[18px] p-6 flex flex-col gap-4"
            style={{ background: '#fff', border: `1px solid ${B.borderCard}`, boxShadow: CARD_SHADOW }}
          >
            {labeledFields.map(f => {
              const value = values[f.id] ?? '';
              const empty = value.trim().length === 0;
              const showRequired = touched[f.id] && empty;
              const isTextarea = f.fieldType === 'textbox' && f.name.length > 24;
              return (
                <div key={f.id}>
                  <label
                    className="text-[12px] font-bold uppercase tracking-wide flex items-center gap-1"
                    style={{ color: showRequired ? '#a05050' : B.textFade }}
                  >
                    {f.displayLabel}
                    <span style={{ color: '#a05050' }}>*</span>
                  </label>
                  {isTextarea ? (
                    <textarea
                      value={value}
                      onChange={e => setValue(f.id, e.target.value)}
                      onBlur={() => markTouched(f.id)}
                      placeholder={f.name}
                      rows={2}
                      className="w-full mt-1.5 px-3.5 py-2.5 rounded-xl text-[13px] outline-none transition-all resize-none"
                      style={{
                        background: B.warm,
                        border: `1px solid ${showRequired ? 'rgba(160,80,80,0.32)' : B.border}`,
                        color: B.text,
                      }}
                      onFocus={e => (e.currentTarget.style.borderColor = A.main)}
                    />
                  ) : (
                    <input
                      type="text"
                      value={value}
                      onChange={e => setValue(f.id, e.target.value)}
                      onBlur={() => markTouched(f.id)}
                      placeholder={f.name}
                      className="w-full mt-1.5 px-3.5 py-2.5 rounded-xl text-[13px] outline-none transition-all"
                      style={{
                        background: B.warm,
                        border: `1px solid ${showRequired ? 'rgba(160,80,80,0.32)' : B.border}`,
                        color: B.text,
                      }}
                      onFocus={e => (e.currentTarget.style.borderColor = A.main)}
                    />
                  )}
                  {showRequired && (
                    <p className="text-[11px] mt-1" style={{ color: '#a05050' }}>Required</p>
                  )}
                </div>
              );
            })}
          </div>
        )}

        <Button
          onClick={handleContinue}
          variant="primary"
          fullWidth
          disabled={submitting || !allFilled}
          leadingIcon={submitting ? <CircleNotch size={14} weight="bold" className="animate-spin" /> : undefined}
          trailingIcon={!submitting ? <ArrowRight size={14} weight="bold" /> : undefined}
        >
          {submitting ? 'Generating PDF…' : 'Continue to Recipients'}
        </Button>
      </div>
    </div>
  );
}
