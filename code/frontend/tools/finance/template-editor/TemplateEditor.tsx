import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, ArrowRight, CircleNotch, TextAlignLeft, X } from '@phosphor-icons/react';
import * as mammoth from 'mammoth';
import { toast } from 'sonner';
import { B, A } from '@/theme/hybrid';
import { Button } from '../components/ui';
import { BUILT_IN_TEMPLATES, getCustomTemplates } from '../templates';
import { supabase } from '@/lib/supabase';
import {
  extractFieldsFromHtml,
  readFieldsFromDom,
  handleBackspaceAtField,
} from './fieldDetection';
import { clearTemplateEditorCache, loadTemplateEditorCache, saveTemplateEditorCache } from './editorCache';
import type { DetectedField } from './types';
import './templateEditor.css';

// In the editor every detected field is a sender-fill data slot — pure text
// the sender enters before sending. Recipient action fields (signature,
// date_signed, initials, checkmark) are placed on EnvelopePrepare instead.
// The palette here therefore exposes only one option: "Add Field" inserts a
// generic placeholder the sender names + fills.

export default function TemplateEditor() {
  const { templateId } = useParams<{ templateId: string }>();
  const navigate = useNavigate();
  const editorRef = useRef<HTMLDivElement>(null);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [docTitle, setDocTitle] = useState<string>('Untitled Document');
  const [fields, setFields] = useState<DetectedField[]>([]);
  const [selectedFieldId, setSelectedFieldId] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  // Holds the HTML produced by the DOCX → HTML pipeline. Stored in state
  // (rather than written directly to editorRef during the load effect)
  // because the contenteditable div is mounted conditionally on `loading`,
  // so the ref is null at the moment the load effect resolves. A second
  // effect picks this up and injects after the editor mounts.
  const [pendingHtml, setPendingHtml] = useState<string | null>(null);

  // ─── Hover-X overlay state ────────────────────────────────────────────────
  // A single shared "delete" button positioned over whichever field the
  // cursor is currently on. We keep the button OUTSIDE the contenteditable
  // tree so it can't fight the atomic-span model (Backspace deletion).
  //
  // Positioning is `position: fixed` + a requestAnimationFrame loop that
  // imperatively writes `top` / `left` directly to the DOM. This is
  // deliberately NOT React state: scroll/zoom/page-resize all move the
  // field span's viewport rect, and a state-driven approach drops frames
  // (the scroll listener races React's render). A rAF loop reads the
  // span's getBoundingClientRect() each frame and pins the X to it.
  const canvasWrapRef = useRef<HTMLDivElement>(null);
  const hoverButtonRef = useRef<HTMLButtonElement>(null);
  const [hoverFieldId, setHoverFieldId] = useState<string | null>(null);

  // ─── Resolve template + load DOCX → HTML on mount ─────────────────────────
  // First check the sessionStorage cache — if the user clicked "Continue to
  // Recipients" then hit "Back to Editor", we restore their working HTML +
  // field list from there instead of re-reading the .docx (which would wipe
  // their edits and reset auto-detected fields back to stock).
  useEffect(() => {
    if (!templateId) return;
    let cancelled = false;
    (async () => {
      setLoading(true);
      setErrorMsg(null);
      try {
        const cached = loadTemplateEditorCache(templateId);
        if (cached) {
          if (cancelled) return;
          setDocTitle(cached.docTitle);
          setFields(cached.fields);
          setPendingHtml(cached.html);
          return;
        }

        const builtIn = BUILT_IN_TEMPLATES.find(t => t.id === templateId);
        let arrayBuffer: ArrayBuffer | null = null;
        let title = 'Untitled Document';

        if (builtIn) {
          title = builtIn.title;
          // [STANDALONE-WEB ADAPTATION] Built-in DOCX templates require the
          // Electron-only window.signTemplates bridge (bundled-file reader +
          // headless PDF renderer), which has no browser equivalent. Surface a
          // clear message instead of a raw TypeError and point at the core flow.
          if (!window.signTemplates?.readBuiltin) {
            throw new Error('Built-in DOCX templates are a desktop-app feature. In the web app, start a document by uploading a PDF from the Documents page.');
          }
          arrayBuffer = await window.signTemplates.readBuiltin(builtIn.docxFile);
        } else {
          const custom = getCustomTemplates().find(t => t.id === templateId);
          if (!custom) throw new Error('Template not found');
          if (custom.kind !== 'docx') {
            throw new Error('This template is a PDF — open it from the Documents flow instead.');
          }
          title = custom.title;
          const { data: blob, error } = await supabase.storage
            .from('sign-documents')
            .download(custom.storagePath);
          if (error || !blob) throw new Error(error?.message || 'Could not download template file');
          arrayBuffer = await blob.arrayBuffer();
        }

        if (cancelled) return;
        if (!arrayBuffer) return;
        const result = await mammoth.convertToHtml({ arrayBuffer });
        const cleanHtml = result.value || '<p></p>';
        // Detect fields in the mammoth output and convert each to atomic span.
        const { html, fields: detected } = extractFieldsFromHtml(cleanHtml);
        if (cancelled) return;
        setDocTitle(title);
        setFields(detected);
        setPendingHtml(html);
      } catch (err) {
        if (cancelled) return;
        console.error('TemplateEditor load failed:', err);
        setErrorMsg(err instanceof Error ? err.message : 'Failed to load template');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [templateId]);

  // ─── Auto-save the working state to sessionStorage ─────────────────────────
  // Debounced so we don't thrash on every keystroke. Persists the editor's
  // current HTML + field list + title so a round-trip through EnvelopeNew
  // (Continue → Back to Editor) can restore the in-progress edits.
  useEffect(() => {
    if (loading || !templateId || !editorRef.current) return;
    const root = editorRef.current;
    const handle = window.setTimeout(() => {
      saveTemplateEditorCache(templateId, {
        html: root.innerHTML,
        docTitle,
        fields,
      });
    }, 400);
    return () => window.clearTimeout(handle);
  }, [loading, templateId, docTitle, fields]);

  // ─── Inject the loaded HTML into the contenteditable AFTER it mounts ──────
  // This runs after `loading` flips to false (so the editor div is in the
  // DOM and the ref is attached). Direct DOM injection is preferred over
  // dangerouslySetInnerHTML because contenteditable + React diffing don't
  // play nicely together.
  useEffect(() => {
    if (loading || !pendingHtml || !editorRef.current) return;
    editorRef.current.innerHTML = pendingHtml;
    setPendingHtml(null);
  }, [loading, pendingHtml]);

  // ─── MutationObserver: keep the sidebar field list in sync with the DOM ───
  useEffect(() => {
    const root = editorRef.current;
    if (!root || loading) return;
    let frame: number | null = null;
    const refresh = () => {
      if (frame != null) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        setFields(readFieldsFromDom(root));
      });
    };
    const obs = new MutationObserver(refresh);
    obs.observe(root, { childList: true, subtree: true, characterData: true });
    return () => {
      obs.disconnect();
      if (frame != null) cancelAnimationFrame(frame);
    };
  }, [loading]);

  // ─── Backspace integration: delete a field span as a unit ─────────────────
  useEffect(() => {
    const root = editorRef.current;
    if (!root || loading) return;
    const onKeyDown = (e: KeyboardEvent) => handleBackspaceAtField(e, root);
    root.addEventListener('keydown', onKeyDown);
    return () => root.removeEventListener('keydown', onKeyDown);
  }, [loading]);

  // ─── Click-on-field selection ─────────────────────────────────────────────
  useEffect(() => {
    const root = editorRef.current;
    if (!root || loading) return;
    const onClick = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      const span = target.closest('.docx-field') as HTMLSpanElement | null;
      if (span?.dataset.fieldId) {
        setSelectedFieldId(span.dataset.fieldId);
      } else {
        setSelectedFieldId(null);
      }
    };
    root.addEventListener('click', onClick);
    return () => root.removeEventListener('click', onClick);
  }, [loading]);

  // ─── Hover-X tracking: which field is hovered? ────────────────────────────
  // Just identifies the field; positioning happens imperatively in the rAF
  // loop below. mouseover bubbles, so a single delegated listener on the
  // editor root catches entry/exit on every field span. We don't clear
  // hover when the mouse moves INTO the X button — that target is allowed
  // to keep the hover active so the user can actually click it.
  useEffect(() => {
    const root = editorRef.current;
    if (!root || loading) return;
    function onMouseOver(e: MouseEvent) {
      const span = (e.target as HTMLElement | null)?.closest?.('.docx-field') as HTMLSpanElement | null;
      const id = span?.dataset?.fieldId ?? null;
      setHoverFieldId(curr => (curr === id ? curr : id));
    }
    function onMouseOut(e: MouseEvent) {
      const next = e.relatedTarget as HTMLElement | null;
      // Don't clear if we're moving INTO either another field or the
      // floating X — both count as a continuation of the hover.
      if (next?.closest?.('.docx-field') || next?.closest?.('.docx-hover-x')) return;
      setHoverFieldId(null);
    }
    root.addEventListener('mouseover', onMouseOver);
    root.addEventListener('mouseout', onMouseOut);
    return () => {
      root.removeEventListener('mouseover', onMouseOver);
      root.removeEventListener('mouseout', onMouseOut);
    };
  }, [loading]);

  // rAF loop pins the X to the hovered field's current viewport rect every
  // frame — survives scroll, zoom, page resize, and content reflow without
  // any event listeners. Cost is bounded: only runs while a field is
  // hovered, one rect read + two style writes per frame.
  useEffect(() => {
    if (!hoverFieldId) return;
    const btn = hoverButtonRef.current;
    if (!btn) return;
    let rafId = 0;
    function tick() {
      const span = editorRef.current?.querySelector<HTMLSpanElement>(`[data-field-id="${cssEscape(hoverFieldId!)}"]`);
      if (!span || !btn) {
        // Field was removed from the DOM (deleted, replaced) — clear.
        setHoverFieldId(null);
        return;
      }
      const r = span.getBoundingClientRect();
      // Anchor at the top-right of the span. Half-button offset puts the
      // X visually on the corner rather than inside the text bounds. Fixed
      // positioning means we use viewport coordinates directly — no
      // scroll-container math needed.
      btn.style.top = `${r.top - 9}px`;
      btn.style.left = `${r.right - 9}px`;
      rafId = requestAnimationFrame(tick);
    }
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [hoverFieldId]);

  // ─── Highlight the currently-selected field span ──────────────────────────
  useEffect(() => {
    const root = editorRef.current;
    if (!root) return;
    for (const el of Array.from(root.querySelectorAll<HTMLSpanElement>('.docx-field'))) {
      el.classList.toggle('docx-field-selected', el.dataset.fieldId === selectedFieldId);
    }
  }, [selectedFieldId, fields]);

  // ─── Insert a new field at the current caret position ─────────────────────
  function insertFieldAtCaret() {
    const root = editorRef.current;
    if (!root) return;
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) {
      toast.info('Click anywhere in the document first, then add a field.');
      return;
    }
    const range = sel.getRangeAt(0);
    // Make sure the caret is inside the editor (not the sidebar etc.).
    if (!root.contains(range.startContainer)) {
      toast.info('Click inside the document first, then add a field.');
      return;
    }
    // Don't allow nesting fields.
    const enclosing = (range.startContainer.nodeType === Node.ELEMENT_NODE ? range.startContainer as HTMLElement : range.startContainer.parentElement);
    if (enclosing?.closest('.docx-field')) {
      toast.info("Can't place a field inside another field.");
      return;
    }

    const span = document.createElement('span');
    span.className = 'docx-field';
    span.setAttribute('contenteditable', 'false');
    const id = (typeof crypto !== 'undefined' && crypto.randomUUID) ? 'fld_' + crypto.randomUUID() : 'fld_' + Math.random().toString(36).slice(2);
    const label = 'New Field';
    span.dataset.fieldId = id;
    span.dataset.fieldName = label;
    span.dataset.fieldType = 'textbox';
    span.textContent = label;

    range.deleteContents();
    range.insertNode(span);
    // Move caret after the new span.
    range.setStartAfter(span);
    range.setEndAfter(span);
    sel.removeAllRanges();
    sel.addRange(range);

    setSelectedFieldId(id);
    setFields(readFieldsFromDom(root));
  }

  // ─── Delete a field via the sidebar list ──────────────────────────────────
  function deleteField(id: string) {
    const root = editorRef.current;
    if (!root) return;
    const span = root.querySelector(`[data-field-id="${cssEscape(id)}"]`);
    if (span?.parentNode) {
      span.parentNode.removeChild(span);
      setFields(readFieldsFromDom(root));
      setSelectedFieldId(curr => (curr === id ? null : curr));
    }
  }

  // ─── Rename a field via the sidebar input ────────────────────────────────
  // Updates both the visible text inside the span and the stored field name.
  // The visible text matters for two things: it's what the user sees in the
  // editor while drafting, and it's the placeholder label TemplateFill shows
  // when the sender is filling in the data on the next step.
  function renameField(id: string, newName: string) {
    const root = editorRef.current;
    if (!root) return;
    const span = root.querySelector<HTMLSpanElement>(`[data-field-id="${cssEscape(id)}"]`);
    if (!span) return;
    const trimmed = newName.trim() || 'Field';
    span.dataset.fieldName = trimmed;
    span.textContent = trimmed;
    setFields(readFieldsFromDom(root));
  }

  // ─── "Continue to Recipients" ─────────────────────────────────────────────
  // If the doc has any detected fields, route through TemplateFill so the
  // sender fills every value before the PDF is rendered. Otherwise render
  // straight away and hand off to EnvelopeNew (skipping a useless empty
  // intermediate step).
  async function handleSend() {
    const root = editorRef.current;
    if (!root) return;

    // Persist the working state synchronously before we navigate. The
    // debounced save effect won't always have fired (e.g. user types and
    // immediately clicks Continue inside the 400ms window) and its cleanup
    // cancels any in-flight timeout on unmount. Saving here guarantees the
    // round-trip Editor → TemplateFill / EnvelopeNew → Back to Editor
    // restores the user's exact in-progress state on remount.
    if (templateId) {
      saveTemplateEditorCache(templateId, {
        html: root.innerHTML,
        docTitle,
        fields,
      });
    }

    if (fields.length > 0) {
      // Pass the editor's working HTML through to TemplateFill. It collects
      // values, substitutes them, and runs the PDF render itself.
      navigate(`/finance/templates/${templateId}/fill`, {
        state: {
          docTitle,
          editorHtml: root.innerHTML,
          fields,
        },
      });
      return;
    }

    // Zero detected fields — skip TemplateFill and render the PDF straight
    // away, then route to EnvelopeNew. The sender adds recipient action
    // fields (signature, etc.) on EnvelopePrepare.
    setSending(true);
    try {
      const { serializeFinalHtml } = await import('./fieldDetection');
      const printHtml = serializeFinalHtml(root);
      const result = await window.signTemplates.renderToPdf(printHtml, docTitle);
      navigate('/finance/envelopes/new', {
        state: {
          templateId,
          templateTitle: docTitle,
          templateMessage: '',
          templatePdfBytes: result.pdfBytes,
          templateFileName: docTitle.replace(/[^a-z0-9]+/gi, '-').toLowerCase() + '.pdf',
        },
      });
    } catch (err) {
      console.error('Render-to-PDF failed:', err);
      toast.error(err instanceof Error ? err.message : 'Failed to generate PDF');
      setSending(false);
    }
  }

  // ─── Sidebar derived data ─────────────────────────────────────────────────
  const fieldDisplay = useMemo(() => {
    // Show duplicates with a (n) suffix so the user can disambiguate.
    const counts: Record<string, number> = {};
    return fields.map(f => {
      const n = (counts[f.name] = (counts[f.name] || 0) + 1);
      return { ...f, displayName: n > 1 ? `${f.name} (${n})` : f.name };
    });
  }, [fields]);

  // ─── Render ───────────────────────────────────────────────────────────────
  if (errorMsg) {
    return (
      <div className="docx-editor-shell" style={{ alignItems: 'center', justifyContent: 'center' }}>
        <div style={{ background: '#fff', padding: 32, borderRadius: 16, maxWidth: 480, textAlign: 'center', boxShadow: '0 4px 16px rgba(0,0,0,0.06)' }}>
          <h2 style={{ fontSize: 18, fontWeight: 800, color: B.text, marginBottom: 8 }}>Couldn't open this template</h2>
          <p style={{ fontSize: 13, color: B.textSoft, marginBottom: 20 }}>{errorMsg}</p>
          <Button variant="primary" onClick={() => navigate('/finance/templates')}>Back to Templates</Button>
        </div>
      </div>
    );
  }

  return (
    <div className="docx-editor-shell">
      <header className="docx-editor-topbar">
        <button
          onClick={() => {
            // Going back to the template library is a deliberate exit — drop
            // any in-progress edits so re-opening this template starts fresh.
            // (The cache exists to survive Editor → Recipients → Back, not
            // an explicit Back-to-Templates click.)
            if (templateId) clearTemplateEditorCache(templateId);
            navigate('/finance/templates');
          }}
          className="flex items-center gap-2 text-[13px] font-semibold cursor-pointer transition-colors"
          style={{ color: B.textFade, background: 'transparent', border: 'none' }}
          onMouseEnter={e => (e.currentTarget.style.color = B.text)}
          onMouseLeave={e => (e.currentTarget.style.color = B.textFade)}
        >
          <ArrowLeft size={14} weight="bold" /> Back to Templates
        </button>
        <div className="w-px h-5" style={{ background: B.border }} />
        <input
          type="text"
          value={docTitle}
          onChange={e => setDocTitle(e.target.value)}
          className="text-[14px] font-bold flex-1 min-w-0"
          style={{ background: 'transparent', border: 'none', outline: 'none', color: B.text }}
          aria-label="Document title"
        />
        <Button
          onClick={handleSend}
          variant="primary"
          disabled={sending || loading}
          leadingIcon={sending ? <CircleNotch size={14} weight="bold" className="animate-spin" /> : undefined}
          trailingIcon={!sending ? <ArrowRight size={14} weight="bold" /> : undefined}
        >
          {sending ? 'Generating PDF…' : 'Continue to Recipients'}
        </Button>
      </header>

      <div className="docx-editor-main">
        <aside className="docx-editor-sidebar">
          {/* Pinned top — primary action stays visible regardless of list length */}
          <section className="docx-editor-sidebar-fixed-top">
            <h3>Add Field</h3>
            <div className="docx-palette">
              <button onClick={() => insertFieldAtCaret()} type="button">
                <TextAlignLeft size={15} weight="bold" /> Add Field
              </button>
            </div>
            <p className="docx-palette-hint">
              Recipient action fields (signature, date signed, etc.) are placed on the next page.
            </p>
          </section>

          {/* Scrollable middle — fields + selection. Long lists no longer push
              the bottom hint off-screen because the scroll is scoped here. */}
          <div className="docx-editor-sidebar-scroll">
            <section>
              <h3>Detected Fields ({fields.length})</h3>
              {fieldDisplay.length === 0 ? (
                <div className="docx-empty-fields">No fields yet — add one to start.</div>
              ) : (
                <div className="docx-field-list">
                  {fieldDisplay.map(f => (
                    <FieldListItem
                      key={f.id}
                      field={f}
                      selected={selectedFieldId === f.id}
                      onSelect={() => {
                        setSelectedFieldId(f.id);
                        const root = editorRef.current;
                        if (root) {
                          const el = root.querySelector(`[data-field-id="${cssEscape(f.id)}"]`);
                          el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                        }
                      }}
                    />
                  ))}
                </div>
              )}
            </section>

            {selectedFieldId && (
              <section>
                <h3>Selected Field</h3>
                <FieldQuickEdit
                  field={fields.find(f => f.id === selectedFieldId)}
                  onRename={(name) => renameField(selectedFieldId, name)}
                  onDelete={() => deleteField(selectedFieldId)}
                />
              </section>
            )}
          </div>

          {/* Pinned bottom — concise hint, always visible */}
          <div className="docx-hint">
            <strong>Tip:</strong> click a field to rename it, hover for a quick <strong>×</strong> to remove it, or press <strong>Backspace</strong> right after a field to delete it inline.
          </div>
        </aside>

        <section className="docx-editor-canvas" ref={canvasWrapRef}>
          {loading ? (
            <div className="docx-editor-loading">
              <CircleNotch size={24} weight="bold" className="animate-spin" style={{ color: A.main }} />
              <div style={{ marginTop: 12 }}>Loading template…</div>
            </div>
          ) : (
            <div
              ref={editorRef}
              className="docx-editor-paper"
              contentEditable
              suppressContentEditableWarning
              spellCheck
            />
          )}
        </section>
        {/* Hover-X overlay: a single shared delete button rendered as a
            sibling at the editor-shell level with `position: fixed`. The
            rAF loop above writes its top/left every frame so it stays glued
            to the field span through scrolling, zooming, or window resize.
            Rendered outside the canvas so canvas overflow:hidden never
            clips it on the page boundaries. */}
        {hoverFieldId && (
          <button
            ref={hoverButtonRef}
            type="button"
            className="docx-hover-x"
            aria-label="Remove field"
            title="Remove field"
            onMouseLeave={() => setHoverFieldId(null)}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              const id = hoverFieldId;
              setHoverFieldId(null);
              deleteField(id);
            }}
          >
            <X size={11} weight="bold" />
          </button>
        )}
      </div>
    </div>
  );
}

// ─── Sub-component: a single row in the sidebar field list ─────────────────
function FieldListItem(props: {
  field: DetectedField & { displayName: string };
  selected: boolean;
  onSelect: () => void;
}) {
  const { field, selected, onSelect } = props;
  return (
    <div
      className={'docx-field-list-item ' + (selected ? 'docx-field-list-item-selected' : '')}
      onClick={onSelect}
    >
      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{field.displayName}</span>
    </div>
  );
}

// ─── Sub-component: per-field quick edit panel ──────────────────────────────
// Editor fields are sender-fill data slots only — recipient action fields
// live exclusively on EnvelopePrepare. The user just renames (so the label
// reads cleanly in the editor and in TemplateFill on the next step) or
// removes; there's no type or owner to choose.
function FieldQuickEdit(props: {
  field: DetectedField | undefined;
  onRename: (name: string) => void;
  onDelete: () => void;
}) {
  const { field, onRename, onDelete } = props;
  // Local input state lets the user type freely without forcing a DOM round
  // trip on every keystroke; we commit on blur / Enter via onRename.
  const [draft, setDraft] = useState(field?.name ?? '');
  // Re-sync when the parent swaps to a different selected field.
  useEffect(() => { setDraft(field?.name ?? ''); }, [field?.id, field?.name]);
  if (!field) return null;

  function commit() {
    const trimmed = draft.trim();
    if (trimmed && trimmed !== field?.name) onRename(trimmed);
    else if (!trimmed) setDraft(field?.name ?? '');
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 11, color: B.textFade }}>
        Name
        <input
          type="text"
          value={draft}
          onChange={e => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={e => {
            if (e.key === 'Enter') { e.preventDefault(); commit(); (e.currentTarget as HTMLInputElement).blur(); }
            else if (e.key === 'Escape') { setDraft(field?.name ?? ''); (e.currentTarget as HTMLInputElement).blur(); }
          }}
          placeholder="Field name"
          style={{ padding: '6px 8px', borderRadius: 8, border: `1px solid ${B.border}`, background: B.warm, color: B.text, fontFamily: 'inherit', fontSize: 13, outline: 'none' }}
        />
      </label>

      <button
        onClick={onDelete}
        type="button"
        style={{
          padding: '6px 10px',
          borderRadius: 8,
          border: '1px solid rgba(160,80,80,0.18)',
          background: 'transparent',
          color: '#a05050',
          fontFamily: 'inherit',
          fontSize: 12,
          fontWeight: 600,
          cursor: 'pointer',
        }}
      >
        Remove field
      </button>
    </div>
  );
}

// ── helper ──
function cssEscape(s: string): string {
  // Minimal escape — IDs are UUID-ish (starts with `fld_`) so the simple
  // built-in CSS.escape covers everything we'd produce.
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(s);
  return s.replace(/([^a-zA-Z0-9_-])/g, '\\$1');
}
