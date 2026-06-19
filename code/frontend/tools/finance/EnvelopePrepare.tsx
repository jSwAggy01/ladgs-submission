import { useState, useEffect, useRef, useCallback } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import {
  ArrowLeft, FloppyDisk, PaperPlaneTilt, CircleNotch, X, TextT, PencilSimple, Hash,
  Calendar, TextAlignLeft, CheckSquare, MagicWand, Warning, Sparkle, Trash,
  ArrowCounterClockwise, ArrowClockwise, MagnifyingGlassMinus, MagnifyingGlassPlus,
  type Icon as PhosphorIcon,
} from '@phosphor-icons/react';
import { supabase } from '@/lib/supabase';
import { useAuth } from '@/context/AuthContext';
import { useOrg } from '@/context/OrgContext';
import { toast } from 'sonner';
import * as pdfjsLib from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { B, A } from '@/theme/hybrid';
import { Button, ConfirmationModal, ModalPortal } from './components/ui';
import { ReviewAndSendModal, type ReviewAndSendValues } from './components/ReviewAndSendModal';
import { RECIPIENT_COLORS } from './constants';
import { useFieldDetection } from './detection/useFieldDetection';
import { useGmailConnection } from './hooks/useGmailConnection';
import { GmailSendPermissionNotice } from './components/GmailSendPermissionNotice';
import type { DetectionSource } from './detection/types';
import { DETECTION_SOURCE_COLORS, LOW_CONFIDENCE_THRESHOLD, AI_DETECT_PAGE_CAP } from './detection/constants';
import { deriveInitials, deriveFullName } from './lib/recipientFormat';
import { buildSigningInviteHtml } from './lib/inviteHtml';

pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl;

// ─── Types ────────────────────────────────────────────────────────────────────

type FieldType = 'signature' | 'initials' | 'full_name' | 'date_signed' | 'textbox' | 'checkmark';

interface PlacedField {
  id: string;
  document_id: string;
  recipient_id: string;
  field_type: FieldType;
  page: number;
  x: number;   // % of page width
  y: number;   // % of page height
  width: number;
  height: number;
  required: boolean;
  // Detection metadata (added by auto-detection pipeline)
  confidence?: number;
  detection_source?: DetectionSource;
  near_text?: string;
}

interface Recipient {
  id: string;
  name: string;
  email: string;
  role: string;
}

interface Doc {
  id: string;
  name: string;
  storage_path: string;
}

interface Envelope {
  id: string;
  title: string;
  message: string | null;
  status: string;
  invite_subject: string | null;
  completion_subject: string | null;
  body_text: string | null;
}

// ─── Constants ────────────────────────────────────────────────────────────────

// `auto` marks field types OneKit fills automatically — recipients see them
// as sealed read-only stamps rather than editable inputs. Initials and
// full_name resolve at send time from the recipient's name; date_signed
// resolves at signing time to today's date in the signer's locale.
const FIELD_TYPES: { type: FieldType; label: string; icon: PhosphorIcon; defaultWidth: number; defaultHeight: number; auto?: boolean }[] = [
  { type: 'signature',   label: 'Signature',   icon: PencilSimple,   defaultWidth: 18, defaultHeight: 6   },
  { type: 'initials',    label: 'Initials',    icon: Hash,           defaultWidth: 8,  defaultHeight: 5,   auto: true },
  { type: 'full_name',   label: 'Full Name',   icon: TextT,          defaultWidth: 16, defaultHeight: 5,   auto: true },
  { type: 'date_signed', label: 'Date Signed', icon: Calendar,       defaultWidth: 12, defaultHeight: 5,   auto: true },
  { type: 'textbox',     label: 'Textbox',     icon: TextAlignLeft,  defaultWidth: 20, defaultHeight: 5   },
  { type: 'checkmark',   label: 'Checkmark',   icon: CheckSquare,    defaultWidth: 4,  defaultHeight: 2.5 },
];

// Auto-stamped value for full_name / initials fields stored at send time so
// the recipient page renders them as locked stamps. Date_signed deliberately
// returns null here — the date is computed at SIGNING time (not envelope
// prep), so we don't pre-write a stale value into sign_fields.value.
function stampedValueForField(fieldType: FieldType, recipientName: string | undefined | null): string | null {
  if (fieldType === 'full_name') return deriveFullName(recipientName) || null;
  if (fieldType === 'initials')  return deriveInitials(recipientName);
  return null;
}

// Sender-side canvas preview for auto fields. Mirrors what the recipient
// will see — concrete value for name-derived fields, a "today's date"
// placeholder for date_signed since the actual date isn't knowable yet.
function autoPreviewLabel(fieldType: FieldType, recipientName: string | undefined | null): string | null {
  const stamped = stampedValueForField(fieldType, recipientName);
  if (stamped !== null) return stamped;
  if (fieldType === 'date_signed') {
    // Show today's date in the preview so the sender sees the format and
    // approximate width on the canvas. The actual stamp uses the SIGNER's
    // signing-day date, computed at signing time inside sign/index.ts.
    return new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
  }
  return null;
}

// ─── Component ───────────────────────────────────────────────────────────────

export default function EnvelopePrepare() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { user } = useAuth();
  const { currentOrg } = useOrg();
  // Gmail send-permission state. If a Gmail account is linked but hasn't
  // granted the send scope, invites can't go from the user's inbox — we block
  // the send and prompt to reconnect rather than marking the envelope "Sent".
  const { connection: gmailConnection, needsSendPermission, connect: reconnectGmail, connecting: gmailConnecting } =
    useGmailConnection(user?.id ?? null);

  const [envelope, setEnvelope] = useState<Envelope | null>(null);
  const [doc, setDoc] = useState<Doc | null>(null);
  const [recipients, setRecipients] = useState<Recipient[]>([]);
  const [fields, setFields] = useState<PlacedField[]>([]);
  const [pages, setPages] = useState<HTMLCanvasElement[]>([]);
  const [selectedRecipient, setSelectedRecipient] = useState<string>('');
  const [selectedFieldType, setSelectedFieldType] = useState<FieldType>('signature');
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [saving, setSaving] = useState(false);
  const [draggingField, setDraggingField] = useState<string | null>(null);
  const [resizingField, setResizingField] = useState<string | null>(null);
  const [dragOffset, setDragOffset] = useState({ x: 0, y: 0 });
  const pdfContainerRef = useRef<HTMLDivElement>(null);
  const loadedIdRef = useRef<string | null>(null);

  // ── Review & Send modal state ──────────────────────────────────────────────
  // Senders open this from the "Send Document" button. It captures custom
  // invite subject, message, and completion-email subject before kicking off
  // the actual send pipeline (handleSend).
  const [reviewOpen, setReviewOpen] = useState(false);
  const [senderDisplayName, setSenderDisplayName] = useState<string>('');

  // AI Detect modal backdrop ref — same drag-out guard as the other modals
  // so a text-selection release outside the modal doesn't dismiss it.
  const aiDetectDownOnBackdropRef = useRef(false);

  // ── Undo/redo (feature 1) ─────────────────────────────────────────────────
  // History stack of field snapshots. Push BEFORE each user mutation; on undo
  // we step back to the prior snapshot. Max 50 entries to cap memory.
  const HISTORY_LIMIT = 50;
  const [historyStack, setHistoryStack] = useState<PlacedField[][]>([[]]);
  const [historyIndex, setHistoryIndex] = useState(0);
  const canUndo = historyIndex > 0;
  const canRedo = historyIndex < historyStack.length - 1;

  // ── Zoom (feature 2) ──────────────────────────────────────────────────────
  // 0.5 → 2.0 in 25% steps. PDF canvas re-renders when this changes; field
  // positions are %-based so they stay aligned automatically.
  const ZOOM_LEVELS = [0.5, 0.75, 1.0, 1.25, 1.5, 1.75, 2.0];
  const [zoomLevel, setZoomLevel] = useState(1.0);

  // ── Inline title rename (feature 8) ───────────────────────────────────────
  const [titleDraft, setTitleDraft] = useState('');
  const [titleSaving, setTitleSaving] = useState(false);

  // ── Auto-detection ────────────────────────────────────────────────────────
  const { startDetection, detectionStatus, detectionResult, detectionError, resetDetection, hasApiKey } = useFieldDetection();
  const pdfDocRef = useRef<any>(null); // keep the loaded PDFDocumentProxy for re-detection
  // Modal state for the AI Detect explanation/progress dialog. Opens when
  // the user clicks the button; auto-closes ~1.2s after a successful run
  // so the toast can take over.
  const [aiDetectModal, setAiDetectModal] = useState<{
    status: 'confirm' | 'running' | 'success' | 'error';
    message?: string;
    /** For the 'confirm' state on oversized PDFs: total pages vs. the AI cap. */
    pageInfo?: { total: number; cap: number };
  } | null>(null);
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false);

  const isReadOnly = envelope ? envelope.status !== 'draft' : false;

  // ── Load data ──────────────────────────────────────────────────────────────

  useEffect(() => {
    if (!id || loadedIdRef.current === id) return;
    loadedIdRef.current = id;
    loadData();
  }, [id]);

  // Re-render PDF canvases when zoom changes. Skips on first run since
  // loadPDF already renders at the current zoom.
  const initialZoomRenderRef = useRef(true);
  useEffect(() => {
    if (initialZoomRenderRef.current) {
      initialZoomRenderRef.current = false;
      return;
    }
    const pdf = pdfDocRef.current;
    if (!pdf) return;
    let cancelled = false;
    (async () => {
      const canvases: HTMLCanvasElement[] = [];
      for (let i = 1; i <= pdf.numPages; i++) {
        if (cancelled) return;
        const page = await pdf.getPage(i);
        const viewport = page.getViewport({ scale: 1.5 * zoomLevel });
        const canvas = document.createElement('canvas');
        canvas.width = viewport.width;
        canvas.height = viewport.height;
        const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
        await page.render({ canvasContext: ctx as any, viewport }).promise;
        canvases.push(canvas);
      }
      if (!cancelled) setPages(canvases);
    })();
    return () => { cancelled = true; };
  }, [zoomLevel]);

  // Fit-to-width on first open. The default 1.0 zoom renders a Letter page at
  // ~918px which overflows the canvas area on smaller windows and reads as
  // "too zoomed in". Once the layout is mounted (loading=false) and the first
  // pages exist, measure the real PDF container and snap the zoom DOWN to the
  // largest discrete ZOOM_LEVEL that fits the available width (never above
  // 100%). Runs once — later manual zooming is never overridden.
  const didFitRef = useRef(false);
  useEffect(() => {
    if (didFitRef.current) return;
    if (loading || pages.length === 0) return;
    const container = pdfContainerRef.current;
    const pdf = pdfDocRef.current;
    if (!container || !pdf) return;
    didFitRef.current = true;
    pdf.getPage(1).then((page: any) => {
      const baseWidth = page.getViewport({ scale: 1.5 }).width; // px at zoom 1.0
      const avail = container.clientWidth - 64; // p-8 padding on both sides
      if (avail <= 0 || baseWidth <= 0) return;
      const raw = Math.min(avail / baseWidth, 1.0);
      const fit = [...ZOOM_LEVELS].reverse().find(z => z <= raw) ?? ZOOM_LEVELS[0];
      setZoomLevel(prev => (fit !== prev ? fit : prev));
    }).catch(() => { /* keep current zoom on measure failure */ });
  }, [loading, pages.length]);

  async function loadData() {
    if (!id) return;
    setLoading(true);
    try {
      const [envRes, docRes, recRes, fieldRes] = await Promise.all([
        supabase.from('sign_envelopes').select('*').eq('id', id).single(),
        supabase.from('sign_documents').select('*').eq('envelope_id', id).order('order_index').limit(1).single(),
        supabase.from('sign_recipients').select('*').eq('envelope_id', id).order('order_index'),
        supabase.from('sign_fields').select('*, sign_documents!inner(envelope_id)').eq('sign_documents.envelope_id', id),
      ]);

      if (envRes.error) throw envRes.error;
      const env = envRes.data as unknown as Envelope;
      setEnvelope(env);
      setTitleDraft(env.title);
      setDoc(docRes.data as unknown as Doc);
      setRecipients((recRes.data as unknown as Recipient[]) || []);

      // Cache the sender's display name — the Review & Send modal needs it
      // to compute the default invite subject before the user actually sends.
      if (user) {
        const { data: profile } = await supabase
          .from('profiles')
          .select('full_name, display_name')
          .eq('id', user.id)
          .single();
        const name = (profile as { full_name?: string; display_name?: string } | null)?.full_name
          || (profile as { full_name?: string; display_name?: string } | null)?.display_name
          || user.email || 'Someone';
        setSenderDisplayName(name);
      }

      const existingFields = (fieldRes.data as unknown as PlacedField[]) || [];
      setFields(existingFields);
      // Seed undo stack with the loaded snapshot so first user mutation has a
      // pristine state to fall back to.
      setHistoryStack([existingFields]);
      setHistoryIndex(0);

      // Set default selected recipient (first signer)
      const firstSigner = ((recRes.data as unknown as Recipient[]) || []).find(r => r.role === 'signer');
      if (firstSigner) setSelectedRecipient(firstSigner.id);

      // Load PDF — isolated in its own try/catch so a PDF fetch/render
      // failure doesn't surface as the misleading "Failed to load envelope" toast.
      if (docRes.data) {
        try {
          await loadPDF((docRes.data as unknown as Doc).storage_path, existingFields, docRes.data.id, firstSigner?.id);
        } catch (pdfErr) {
          console.error('PDF load error:', pdfErr);
          const msg = pdfErr instanceof Error ? pdfErr.message : String(pdfErr);
          toast.error(`PDF error: ${msg}`);
        }
      }
    } catch (err) {
      console.error('Envelope load error:', err);
      toast.error('Failed to load document');
    } finally {
      setLoading(false);
    }
  }


  // ── Undo/redo helpers ─────────────────────────────────────────────────────
  // POST-state semantics: stack[i] = the state of fields AFTER mutation i.
  // historyIndex points at the CURRENT state. To undo, decrement and restore
  // stack[index]. Always pass the NEW (post-mutation) snapshot to pushHistory.
  // Skips no-op pushes (identical to the current snapshot) so e.g. a mouse-down
  // followed by mouse-up with no movement doesn't bloat the stack.
  const pushHistory = useCallback((snapshot: PlacedField[]) => {
    setHistoryStack(prev => {
      const truncated = prev.slice(0, historyIndex + 1);
      const last = truncated[truncated.length - 1];
      const same =
        last &&
        last.length === snapshot.length &&
        last.every((f, i) => {
          const s = snapshot[i];
          return f.id === s.id && f.x === s.x && f.y === s.y && f.width === s.width && f.height === s.height && f.field_type === s.field_type && f.recipient_id === s.recipient_id;
        });
      if (same) return prev;
      const next = [...truncated, snapshot];
      if (next.length > HISTORY_LIMIT) {
        const trimmed = next.slice(next.length - HISTORY_LIMIT);
        setHistoryIndex(trimmed.length - 1);
        return trimmed;
      }
      setHistoryIndex(next.length - 1);
      return next;
    });
  }, [historyIndex]);

  const undo = useCallback(() => {
    if (!canUndo) return;
    const newIdx = historyIndex - 1;
    setHistoryIndex(newIdx);
    setFields(historyStack[newIdx] ?? []);
  }, [canUndo, historyIndex, historyStack]);

  const redo = useCallback(() => {
    if (!canRedo) return;
    const newIdx = historyIndex + 1;
    setHistoryIndex(newIdx);
    setFields(historyStack[newIdx] ?? []);
  }, [canRedo, historyIndex, historyStack]);

  const handleClearAllFields = useCallback(() => {
    pushHistory([]);
    setFields([]);
    setClearConfirmOpen(false);
    toast.success('All fields cleared');
  }, [pushHistory]);

  // Reset history (used after Re-detect, which is a large/non-undoable op).
  const resetHistory = useCallback((snapshot: PlacedField[]) => {
    setHistoryStack([snapshot]);
    setHistoryIndex(0);
  }, []);

  // ── Zoom helpers ──────────────────────────────────────────────────────────
  const zoomIn = useCallback(() => {
    setZoomLevel(z => {
      const idx = ZOOM_LEVELS.indexOf(z);
      const nextIdx = Math.min(idx + 1, ZOOM_LEVELS.length - 1);
      return ZOOM_LEVELS[nextIdx];
    });
  }, []);
  const zoomOut = useCallback(() => {
    setZoomLevel(z => {
      const idx = ZOOM_LEVELS.indexOf(z);
      const prevIdx = Math.max(idx - 1, 0);
      return ZOOM_LEVELS[prevIdx];
    });
  }, []);
  const zoomReset = useCallback(() => setZoomLevel(1.0), []);

  // ── Inline title commit ───────────────────────────────────────────────────
  const commitTitle = useCallback(async () => {
    if (!envelope) return;
    const trimmed = titleDraft.trim();
    // Empty / whitespace-only — silently revert to the saved title.
    if (!trimmed) {
      setTitleDraft(envelope.title);
      return;
    }
    if (trimmed === envelope.title) return;
    if (trimmed.length > 200) {
      toast.error('Title is too long (max 200 characters)');
      setTitleDraft(envelope.title);
      return;
    }
    setTitleSaving(true);
    try {
      const { error } = await supabase
        .from('sign_envelopes')
        .update({ title: trimmed })
        .eq('id', envelope.id);
      if (error) throw error;
      setEnvelope({ ...envelope, title: trimmed });
      toast.success('Title updated');
    } catch (err) {
      console.error('Title update failed:', err);
      toast.error('Failed to update title');
      setTitleDraft(envelope.title);
    } finally {
      setTitleSaving(false);
    }
  }, [envelope, titleDraft]);

  // Keyboard shortcuts: Ctrl/Cmd+Z (undo), Ctrl/Cmd+Shift+Z (redo),
  // Ctrl/Cmd+= (zoom in), Ctrl/Cmd+- (zoom out), Ctrl/Cmd+0 (reset zoom).
  // Ignored when focus is on a text input so typing doesn't fire shortcuts.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      const tgt = e.target as HTMLElement | null;
      if (tgt) {
        const tag = tgt.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tgt.isContentEditable) return;
      }
      const mod = e.ctrlKey || e.metaKey;
      if (!mod) return;
      const k = e.key.toLowerCase();
      if (k === 'z' && !e.shiftKey) {
        e.preventDefault();
        undo();
      } else if ((k === 'z' && e.shiftKey) || k === 'y') {
        e.preventDefault();
        redo();
      } else if (e.key === '=' || e.key === '+') {
        e.preventDefault();
        zoomIn();
      } else if (e.key === '-' || e.key === '_') {
        e.preventDefault();
        zoomOut();
      } else if (e.key === '0') {
        e.preventDefault();
        zoomReset();
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [undo, redo, zoomIn, zoomOut, zoomReset]);

  async function loadPDF(storagePath: string, existingFields: PlacedField[], docId: string, firstSignerId?: string) {
    // Download raw bytes via authenticated client instead of a signed URL.
    // This means pdfjs never makes its own network request (no worker fetch /
    // CORS issues); the worker only needs to parse the bytes we hand it.
    const { data: blob, error: dlErr } = await supabase.storage
      .from('sign-documents')
      .download(storagePath);
    if (dlErr || !blob) {
      toast.error(`Failed to download PDF: ${dlErr?.message ?? 'unknown'}`);
      return;
    }

    const arrayBuffer = await blob.arrayBuffer();
    const pdf = await pdfjsLib.getDocument({ data: new Uint8Array(arrayBuffer) }).promise;
    pdfDocRef.current = pdf; // Store for re-detection AND zoom re-renders
    const canvases: HTMLCanvasElement[] = [];

    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i);
      const viewport = page.getViewport({ scale: 1.5 * zoomLevel });

      // Render to a CPU-backed (software-rasterised) canvas.
      // Using { willReadFrequently: true } opts out of GPU compositing, which
      // prevents the black-canvas bug that occurs in Electron when the browser
      // can't read pixels back from GPU memory.
      const canvas = document.createElement('canvas');
      canvas.width = viewport.width;
      canvas.height = viewport.height;
      const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
      await page.render({ canvasContext: ctx as any, viewport }).promise;
      canvases.push(canvas);
    }
    setPages(canvases);

    // Auto-detect AcroForm widgets on first open ONLY. Two conditions:
    //   1. Envelope has no existing fields yet (don't clobber prior work)
    //   2. PDF actually declares AcroForm widgets (a "fillable" PDF)
    // For flat PDFs (no widgets), we deliberately do nothing here — the user
    // can opt in via the "Re-detect" button which runs the more expensive
    // anchor-text / AI scan. This avoids surprising the sender with
    // auto-placed fields on every open of a regular contract PDF.
    if (existingFields.length === 0 && firstSignerId) {
      const acroFormFields = await scanAcroFormWidgets(pdf, docId, firstSignerId);
      if (acroFormFields.length > 0) {
        setFields(acroFormFields);
        toast.success(`Found ${acroFormFields.length} fillable widgets in the PDF`);
      }
    }

    // Update page count
    await supabase.from('sign_documents').update({ page_count: pdf.numPages }).eq('id', docId);
  }

  // Walk the PDF's native AcroForm widgets. Cheap (no AI calls, no text scan).
  // Used both by first-open auto-detect (in loadPDF) and by the Re-detect
  // button (which also falls back to anchor-text if no widgets exist).
  async function scanAcroFormWidgets(pdf: any, docId: string, recipientId: string): Promise<PlacedField[]> {
    const out: PlacedField[] = [];
    try {
      const usedRects = new Set<string>();
      for (let i = 1; i <= pdf.numPages; i++) {
        const page = await pdf.getPage(i);
        const annotations = await page.getAnnotations();
        for (const ann of annotations) {
          if (ann.subtype !== 'Widget' || !ann.rect) continue;
          const rectKey = ann.rect.join(',');
          if (usedRects.has(rectKey)) continue;
          usedRects.add(rectKey);
          const [xLL, , xUR, yUR] = ann.rect;
          const pageWidth = page.view[2] || 612;
          const pageHeight = page.view[3] || 792;
          const widthRaw = xUR - xLL;
          const heightRaw = yUR - ann.rect[1];
          const xPct = (xLL / pageWidth) * 100;
          const topPx = pageHeight - yUR;
          const yPct = (topPx / pageHeight) * 100;
          const wPct = (widthRaw / pageWidth) * 100;
          const hPct = (heightRaw / pageHeight) * 100;
          let fType: FieldType = 'textbox';
          if (ann.fieldType === 'Sig') fType = 'signature';
          if (ann.fieldType === 'Btn') fType = 'checkmark';
          out.push({
            id: crypto.randomUUID(),
            document_id: docId,
            recipient_id: recipientId,
            field_type: fType,
            page: i,
            x: Math.max(0, Math.min(xPct, 100 - wPct)),
            y: Math.max(0, Math.min(yPct, 100 - hPct)),
            width: wPct,
            height: hPct,
            required: false,
            confidence: 0.95,
            detection_source: 'acroform',
          });
        }
      }
    } catch (e) {
      console.warn('AcroForm parse failed:', e);
    }
    return out;
  }

  // ── Field placement ────────────────────────────────────────────────────────

  function handlePageClick(e: React.MouseEvent<HTMLDivElement>, pageIndex: number) {
    if (!doc || !selectedRecipient) return;
    if (draggingField) return; // don't add field if we just finished dragging

    const rect = e.currentTarget.getBoundingClientRect();
    const xPct = ((e.clientX - rect.left) / rect.width) * 100;
    const yPct = ((e.clientY - rect.top) / rect.height) * 100;

    const fieldDef = FIELD_TYPES.find(f => f.type === selectedFieldType)!;
    const newField: PlacedField = {
      id: crypto.randomUUID(),
      document_id: doc.id,
      recipient_id: selectedRecipient,
      field_type: selectedFieldType,
      page: pageIndex + 1,
      x: Math.min(xPct, 100 - fieldDef.defaultWidth),
      y: Math.min(yPct, 100 - fieldDef.defaultHeight),
      width: fieldDef.defaultWidth,
      height: fieldDef.defaultHeight,
      required: true,
    };
    const next = [...fields, newField];
    pushHistory(next);
    setFields(next);
  }

  function startDrag(e: React.MouseEvent, fieldId: string, pageEl: HTMLDivElement) {
    if (resizingField) return; // Prevent drag if resize was clicked
    e.stopPropagation();
    const field = fields.find(f => f.id === fieldId);
    if (!field) return;

    const rect = pageEl.getBoundingClientRect();
    const fieldXPx = (field.x / 100) * rect.width;
    const fieldYPx = (field.y / 100) * rect.height;
    setDragOffset({ x: e.clientX - rect.left - fieldXPx, y: e.clientY - rect.top - fieldYPx });
    setDraggingField(fieldId);
    // Snapshot is taken on mouse-up (post-drag state) so a single drag
    // produces a single history entry, not one per pointer move.
  }

  function startResize(e: React.MouseEvent, fieldId: string) {
    e.stopPropagation();
    const field = fields.find(f => f.id === fieldId);
    if (!field) return;

    setDragOffset({ x: e.clientX, y: e.clientY }); // Store initial mouse pos
    setResizingField(fieldId);
    // Snapshot taken on mouse-up (post-resize state).
  }

  const handleMouseMove = useCallback((e: MouseEvent, pageIndex: number, pageEl: HTMLDivElement) => {
    if (draggingField) {
      const field = fields.find(f => f.id === draggingField);
      if (!field || field.page !== pageIndex + 1) return;

      const rect = pageEl.getBoundingClientRect();
      const newX = Math.max(0, Math.min(((e.clientX - rect.left - dragOffset.x) / rect.width) * 100, 100 - field.width));
      const newY = Math.max(0, Math.min(((e.clientY - rect.top - dragOffset.y) / rect.height) * 100, 100 - field.height));
      setFields(fs => fs.map(f => f.id === draggingField ? { ...f, x: newX, y: newY } : f));
    } else if (resizingField) {
      const field = fields.find(f => f.id === resizingField);
      if (!field || field.page !== pageIndex + 1) return;

      const rect = pageEl.getBoundingClientRect();
      const dx = e.clientX - dragOffset.x;
      const dy = e.clientY - dragOffset.y;

      const wPctDelta = (dx / rect.width) * 100;
      const hPctDelta = (dy / rect.height) * 100;

      setDragOffset({ x: e.clientX, y: e.clientY });

      setFields(fs => fs.map(f => {
        if (f.id === resizingField) {
          const newW = Math.max(2, Math.min(f.width + wPctDelta, 100 - f.x));
          const newH = Math.max(1, Math.min(f.height + hPctDelta, 100 - f.y));
          return { ...f, width: newW, height: newH };
        }
        return f;
      }));
    }
  }, [draggingField, resizingField, dragOffset, fields]);

  // ── Persistence ────────────────────────────────────────────────────────────

  async function saveFields() {
    if (!doc) return;
    setSaving(true);
    try {
      // Delete existing fields for this document, then re-insert.
      // Rows are mapped to explicit columns only — DB-loaded objects carry extra
      // join properties (e.g. sign_documents) that PostgREST rejects on INSERT.
      await supabase.from('sign_fields').delete().eq('document_id', doc.id);
      if (fields.length > 0) {
        const rows = fields.map(f => {
          const recipient = recipients.find(r => r.id === f.recipient_id);
          return {
            document_id: f.document_id,
            recipient_id: f.recipient_id,
            field_type: f.field_type,
            page: f.page,
            x: f.x,
            y: f.y,
            width: f.width,
            height: f.height,
            required: f.required,
            value: stampedValueForField(f.field_type, recipient?.name),
            org_id: currentOrg?.id,
          };
        });
        const { error } = await supabase.from('sign_fields').insert(rows);
        if (error) throw error;
      }
      toast.success('Fields saved');
    } catch (err) {
      console.error(err);
      toast.error('Failed to save fields');
    } finally {
      setSaving(false);
    }
  }

  // Pre-flight validation runs when the user clicks "Send Document" so the
  // Review & Send modal only opens if the envelope is actually sendable.
  function openReviewAndSend() {
    if (!envelope || !doc) return;
    // Gmail linked but missing send permission: don't open Review & Send (and
    // don't mark the envelope Sent). The notice above the toolbar prompts the
    // user to reconnect; nudge them there.
    if (needsSendPermission) {
      toast.error('OneKit can\'t send from your Gmail yet — finish Gmail setup above, then send.');
      return;
    }
    const signers = recipients.filter(r => r.role === 'signer');
    for (const signer of signers) {
      const signerFields = fields.filter(f => f.recipient_id === signer.id);
      if (signerFields.length === 0) {
        toast.error(`${signer.name} has no fields assigned. Add at least one field for each signer.`);
        return;
      }
    }
    setReviewOpen(true);
  }

  async function handleSend(values: ReviewAndSendValues) {
    if (!envelope || !doc || !user) return;
    // Defensive: never flip the envelope to "Sent" if OneKit can't actually
    // send from the linked Gmail. openReviewAndSend already blocks this, but
    // guard here too so the status change and send loop can't run.
    if (needsSendPermission) {
      toast.error('Finish Gmail setup before sending — invites can\'t be delivered yet.');
      return;
    }

    setSending(true);
    try {
      // Save fields first — same explicit-column mapping as saveFields()
      await supabase.from('sign_fields').delete().eq('document_id', doc.id).throwOnError();
      if (fields.length > 0) {
        const rows = fields.map(f => {
          const recipient = recipients.find(r => r.id === f.recipient_id);
          return {
            document_id: f.document_id,
            recipient_id: f.recipient_id,
            field_type: f.field_type,
            page: f.page,
            x: f.x,
            y: f.y,
            width: f.width,
            height: f.height,
            required: f.required,
            value: stampedValueForField(f.field_type, recipient?.name),
            org_id: currentOrg?.id,
          };
        });
        await supabase.from('sign_fields').insert(rows).throwOnError();
      }

      // Fetch fresh tokens
      const { data: freshRecipients } = await supabase
        .from('sign_recipients')
        .select('*')
        .eq('envelope_id', envelope.id)
        .throwOnError();

      // Persist the sender's custom subject + message + completion subject
      // alongside the status flip so the values stored on sign_envelopes
      // match what we're about to send. Mirror to local state so a
      // subsequent re-open of the modal (rare; we navigate away on success)
      // shows the values the user just confirmed.
      const inviteSubjectFinal = values.invite_subject;
      const completionSubjectFinal = values.completion_subject;
      const messageFinal = values.message;
      const bodyTextFinal = values.body_text;
      // Defensive: if the sign_polish (or sign_previous_status) migration
      // hasn't been applied yet, PostgREST returns PGRST204 for the unknown
      // columns and the whole UPDATE fails. Detect that, warn, and retry
      // with only the pre-migration column set so sending still works. The
      // chosen invite subject is still applied to the outgoing email this
      // turn; only the persistent customization is dropped.
      let droppedCustomSubjects = false;
      const updatePayload: Record<string, unknown> = {
        status: 'sent',
        invite_subject: inviteSubjectFinal,
        completion_subject: completionSubjectFinal,
        body_text: bodyTextFinal,
        message: messageFinal,
      };
      const updFull = await supabase
        .from('sign_envelopes')
        .update(updatePayload)
        .eq('id', envelope.id);
      if (updFull.error) {
        const msg = updFull.error.message || '';
        const isSchemaCacheMiss = msg.includes('schema cache') || updFull.error.code === 'PGRST204';
        if (!isSchemaCacheMiss) throw updFull.error;
        console.warn('[sign_polish] schema cache missing one of invite_subject / completion_subject / body_text — retrying with status+message only. Apply supabase/migrations/20260524000000_sign_polish.sql and 20260525000000_sign_previous_status.sql to enable full customization.');
        droppedCustomSubjects = true;
        const fallbackUpd = await supabase
          .from('sign_envelopes')
          .update({ status: 'sent', message: messageFinal })
          .eq('id', envelope.id);
        if (fallbackUpd.error) throw fallbackUpd.error;
      }
      setEnvelope(e => e ? {
        ...e,
        status: 'sent',
        invite_subject: droppedCustomSubjects ? null : inviteSubjectFinal,
        completion_subject: droppedCustomSubjects ? null : completionSubjectFinal,
        body_text: droppedCustomSubjects ? null : bodyTextFinal,
        message: messageFinal,
      } : e);

      // Sender name was resolved in loadData; fall back to a fresh lookup if
      // the cache is empty (e.g. profile created between mount and send).
      let senderName = senderDisplayName;
      if (!senderName) {
        const { data: profile } = await supabase
          .from('profiles')
          .select('full_name, display_name')
          .eq('id', user.id)
          .single();
        senderName = (profile as { full_name?: string; display_name?: string } | null)?.full_name
          || (profile as { full_name?: string; display_name?: string } | null)?.display_name
          || user.email || 'Someone';
      }

      // Send invite emails to signers via the email-send edge function.
      // Gmail-first (uses sender's connected Gmail), Resend fallback when
      // Gmail isn't connected. Each send is isolated so one failure cannot
      // block the others.
      const supabaseUrl = import.meta.env.VITE_SUPABASE_URL as string;
      const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY as string;
      const { data: { session } } = await supabase.auth.getSession();
      const accessToken = session?.access_token;
      const signers = (freshRecipients as unknown as (Recipient & { token: string })[] | null)?.filter(r => r.role === 'signer') ?? [];
      let emailSuccess = 0;
      let emailFail = 0;
      let needGmailConnect = false;
      // Invites that "succeeded" only via the Resend backup mailer because the
      // user's Gmail rejected the send (typically the send permission wasn't
      // granted). These shouldn't read as a clean success — see toast below.
      let resendFallback = 0;
      for (const rec of signers) {
        // Per-recipient delivery outcome, recorded into the audit metadata
        // below so the document detail page can flag invites that never went
        // out (the envelope is still "Sent" — links are live — but the email
        // failed).
        let delivered = false;
        let failReason: string | undefined;
        let viaProvider: string | undefined;
        // Edge function 302-redirects direct browser requests to the bootstrapper.
        // VITE_SIGN_BASE_URL is kept as an optional override for testing.
        const signBase = (import.meta.env.VITE_SIGN_BASE_URL as string) || `${supabaseUrl}/functions/v1/sign`;
        const signingUrl = `${signBase}?token=${rec.token}`;
        const html = buildSigningInviteHtml({
          recipientName: rec.name,
          senderName,
          envelopeTitle: envelope.title,
          signingUrl,
          message: messageFinal,
          bodyText: bodyTextFinal,
        });
        try {
          const headers: Record<string, string> = {
            'Content-Type': 'application/json',
            apikey: supabaseAnonKey,
          };
          if (accessToken) headers['Authorization'] = `Bearer ${accessToken}`;
          const res = await fetch(`${supabaseUrl}/functions/v1/email-send`, {
            method: 'POST',
            headers,
            body: JSON.stringify({
              action: 'send_transactional',
              user_id: user.id,
              org_id: currentOrg?.id,
              to_email: rec.email,
              to_name: rec.name,
              subject: inviteSubjectFinal,
              html,
              from_name: senderName,
              allow_fallback: true,
            }),
          });
          const json = (await res.json().catch(() => ({}))) as { error?: string; need_gmail_connect?: boolean; provider?: string };
          if (!res.ok || json.error) {
            emailFail++;
            if (json.need_gmail_connect) needGmailConnect = true;
            failReason = json.need_gmail_connect ? 'gmail_not_connected' : (json.error || `http_${res.status}`);
            // Include the HTTP status + URL + JSON body so users reporting
            // this from the field can paste the console log for triage.
            console.error('[email-send] invite failed', {
              recipient: rec.email,
              httpStatus: res.status,
              endpoint: `${supabaseUrl}/functions/v1/email-send`,
              response: json,
            });
          } else {
            emailSuccess++;
            delivered = true;
            viaProvider = json.provider;
            // provider==='resend' means Gmail rejected the send (usually a
            // missing send permission) and email-send fell back to the backup
            // mailer. Track it so we warn rather than report a clean success.
            if (json.provider === 'resend') resendFallback++;
          }
        } catch (mailErr) {
          emailFail++;
          failReason = 'network_error';
          console.error(`Failed to send invite to ${rec.email}:`, mailErr);
        }

        // Audit log is best-effort — don't await/throw on it. `delivered`
        // (and `reason` on failure) let the detail page flag undelivered
        // invites without changing the envelope status.
        supabase.from('sign_audit_log').insert({
          envelope_id: envelope.id,
          org_id: currentOrg?.id,
          actor_email: user.email,
          action: 'envelope_sent',
          metadata: { recipient_email: rec.email, recipient_name: rec.name, delivered, ...(delivered ? (viaProvider ? { via: viaProvider } : {}) : { reason: failReason }) },
        }).then(({ error }) => { if (error) console.warn('audit log insert failed:', error.message); });
      }

      if (droppedCustomSubjects) {
        // Surface the migration miss explicitly so QA knows their custom
        // subjects didn't persist. The send itself still succeeded with the
        // chosen invite subject applied to the email (we just couldn't
        // store it for the completion mailer that fires later).
        toast.warning(
          'Apply pending migration: 20260524000000_sign_polish.sql. Custom subjects were used for this send but not stored — the completion email will use the default subject. Run the migration in Supabase Studio (SQL Editor → paste contents → Run).',
          { duration: 14000 },
        );
      }
      if (emailFail === 0 && resendFallback === 0) {
        toast.success('Document sent! Recipients will receive an email shortly.');
      } else if (emailFail === 0 && resendFallback > 0) {
        // Invites sent, but through the backup mailer because OneKit couldn't
        // send from the user's Gmail — almost always a missing send permission.
        // Don't report this as a clean success; point the user at reconnecting.
        toast.warning(
          `Document sent, but ${resendFallback} invite${resendFallback !== 1 ? 's went' : ' went'} out through our backup mailer because OneKit isn't authorized to send from your Gmail. Reconnect Gmail from the sidebar and grant the send permission so invites come from your inbox — backup-mailer email may not reach every recipient.`,
          { duration: 12000 },
        );
      } else if (needGmailConnect) {
        // Sender wording matches OneKit's actual UI: the Gmail chip lives in
        // the E-Signatures top bar, not in any "Settings → Email" page.
        toast.warning(
          `Document sent — ${emailFail} invite${emailFail !== 1 ? 's' : ''} failed to deliver. Connect Gmail from the top bar of E-Signatures to send invites from your inbox, or copy the signing links manually from the document detail page.`,
          { duration: 10000 },
        );
      } else if (emailSuccess > 0) {
        toast.warning(
          `Document sent — ${emailSuccess} invite${emailSuccess !== 1 ? 's' : ''} delivered, ${emailFail} failed. Copy signing links manually from the document detail page.`,
          { duration: 10000 },
        );
      } else {
        toast.warning(
          'Document marked as sent, but invite emails failed to deliver. Copy signing links manually from the document detail page, or connect Gmail from the top bar of E-Signatures to retry.',
          { duration: 10000 },
        );
      }

      // Play a success chime using Web Audio API
      try {
        const audioCtx = new AudioContext();
        const playTone = (freq: number, startTime: number, duration: number) => {
          const osc = audioCtx.createOscillator();
          const gain = audioCtx.createGain();
          osc.connect(gain);
          gain.connect(audioCtx.destination);
          osc.frequency.value = freq;
          osc.type = 'sine';
          gain.gain.setValueAtTime(0.15, startTime);
          gain.gain.exponentialRampToValueAtTime(0.001, startTime + duration);
          osc.start(startTime);
          osc.stop(startTime + duration);
        };
        const now = audioCtx.currentTime;
        playTone(523.25, now, 0.15);       // C5
        playTone(659.25, now + 0.12, 0.15); // E5
        playTone(783.99, now + 0.24, 0.25); // G5
      } catch { /* Audio not available — ignore */ }

      navigate(`/finance/envelopes/${envelope.id}`);
    } catch (err) {
      console.error(err);
      const msg = err instanceof Error ? err.message : String(err);
      toast.error(`Failed to send document: ${msg}`);
    } finally {
      setSending(false);
    }
  }

  // ── Re-detect ─────────────────────────────────────────────────────────────

  async function handleRedetect() {
    if (!pdfDocRef.current || !doc || !selectedRecipient) return;
    // Cost guard: warn before AI-scanning an oversized PDF. The AI pass is
    // capped at AI_DETECT_PAGE_CAP pages either way (see fieldDetectionService),
    // but the confirm makes the trade-off explicit instead of a silent surprise.
    const total: number = pdfDocRef.current.numPages;
    if (total > AI_DETECT_PAGE_CAP) {
      setAiDetectModal({ status: 'confirm', pageInfo: { total, cap: AI_DETECT_PAGE_CAP } });
      return;
    }
    await runRedetect();
  }

  async function runRedetect() {
    if (!pdfDocRef.current || !doc || !selectedRecipient) return;
    setAiDetectModal({ status: 'running' });
    resetDetection();
    // Clear only auto-detected fields, keep manually placed ones
    const manualOnly = fields.filter(f => f.detection_source === 'manual' || !f.detection_source);
    setFields(manualOnly);

    // First pass: walk the PDF's native AcroForm widgets. The most reliable
    // signal — the PDF author already declared form fields. If any are found,
    // skip the more expensive anchor-text / AI scan.
    const acroFormFields = await scanAcroFormWidgets(pdfDocRef.current, doc.id, selectedRecipient);
    if (acroFormFields.length > 0) {
      const next = [...manualOnly, ...acroFormFields];
      setFields(next);
      resetHistory(next);
      const msg = `Found ${acroFormFields.length} fillable widget${acroFormFields.length !== 1 ? 's' : ''} in the PDF.`;
      setAiDetectModal({ status: 'success', message: msg });
      toast.success(msg);
      setTimeout(() => setAiDetectModal(null), 1500);
      return;
    }

    // Second pass: anchor-text / AI detection on the rendered text layer.
    try {
      const detectedFields = await startDetection(pdfDocRef.current, doc.id, selectedRecipient, { forceRedetect: true });
      const totalPages: number = pdfDocRef.current.numPages;
      const capNote = totalPages > AI_DETECT_PAGE_CAP
        ? ` AI scanned the first ${AI_DETECT_PAGE_CAP} of ${totalPages} pages to control cost — review later pages and add any fields manually.`
        : '';
      if (detectedFields.length > 0) {
        const next = [...manualOnly, ...detectedFields];
        setFields(next);
        resetHistory(next);
        const msg = `Detected ${detectedFields.length} field${detectedFields.length !== 1 ? 's' : ''} — review and adjust as needed.${capNote}`;
        setAiDetectModal({ status: 'success', message: msg });
        toast.success(msg);
        setTimeout(() => setAiDetectModal(null), 1500);
      } else {
        resetHistory(manualOnly);
        const msg = `No fields detected. Try placing them manually with the palette.${capNote}`;
        setAiDetectModal({ status: 'success', message: msg });
        toast.info(msg);
        setTimeout(() => setAiDetectModal(null), 1800);
      }
    } catch (err) {
      console.warn('Re-detection failed:', err);
      const msg = err instanceof Error ? err.message : 'Detection failed';
      setAiDetectModal({ status: 'error', message: msg });
      toast.error('Detection failed');
    }
  }

  // ── Detection status helpers ──────────────────────────────────────────────

  const autoDetectedCount = fields.filter(f => f.detection_source && f.detection_source !== 'manual').length;
  const lowConfidenceCount = fields.filter(f => f.confidence !== undefined && f.confidence < LOW_CONFIDENCE_THRESHOLD).length;

  // ── Render ──────────────────────────────────────────────────────────────────

  if (loading) {
    return (
      <div className="flex items-center justify-center h-full">
        <CircleNotch size={24} weight="bold" className="animate-spin" style={{ color: A.main }} />
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full overflow-hidden" style={{ background: B.bg }}>
      {/* Top bar */}
      <div
        className="px-4 py-3 flex items-center gap-3 shrink-0"
        style={{ background: '#fff', borderBottom: `1px solid ${B.border}` }}
      >
        <button
          onClick={() => navigate('/finance/documents')}
          className="flex items-center gap-2 text-[13px] font-semibold cursor-pointer transition-colors"
          style={{ color: B.textFade }}
          onMouseEnter={e => (e.currentTarget.style.color = B.text)}
          onMouseLeave={e => (e.currentTarget.style.color = B.textFade)}
        >
          <ArrowLeft size={14} weight="bold" /> Back to Documents
        </button>
        <div className="w-px h-5" style={{ background: B.border }} />
        {/* Inline editable title (feature 8) */}
        <input
          value={titleDraft}
          onChange={e => setTitleDraft(e.target.value)}
          onBlur={commitTitle}
          onKeyDown={e => {
            if (e.key === 'Enter') {
              e.preventDefault();
              (e.currentTarget as HTMLInputElement).blur();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              setTitleDraft(envelope?.title ?? '');
              (e.currentTarget as HTMLInputElement).blur();
            }
          }}
          disabled={isReadOnly || titleSaving}
          maxLength={200}
          className="text-[13px] font-semibold truncate bg-transparent rounded px-1.5 py-0.5 outline-none transition-colors max-w-[280px] min-w-0 shrink"
          style={{
            color: B.text,
            border: '1px solid transparent',
          }}
          onFocus={e => { e.currentTarget.style.borderColor = B.border; e.currentTarget.style.background = '#fafaf9'; }}
          onMouseEnter={e => { if (document.activeElement !== e.currentTarget && !isReadOnly) e.currentTarget.style.background = 'rgba(0,0,0,0.03)'; }}
          onMouseLeave={e => { if (document.activeElement !== e.currentTarget) e.currentTarget.style.background = 'transparent'; }}
          onAnimationEnd={e => { e.currentTarget.style.borderColor = 'transparent'; e.currentTarget.style.background = 'transparent'; }}
          title="Click to rename"
        />
        {/* Subtitle: kept on one line and dropped on narrower widths so it
            never wraps to "· Place fields / below" behind the toolbar. */}
        <span className="text-[12px] ml-1 whitespace-nowrap shrink-0 hidden lg:inline" style={{ color: B.textFade }}>· Place fields below</span>

        {!isReadOnly && (
          <div className="ml-auto flex items-center gap-2">
            {/* Undo / Redo (feature 1) */}
            <button
              onClick={undo}
              disabled={!canUndo}
              title="Undo (Ctrl+Z)"
              className="p-1.5 rounded transition-colors"
              style={{
                color: canUndo ? B.textMid : B.textFaint,
                cursor: canUndo ? 'pointer' : 'not-allowed',
                opacity: canUndo ? 1 : 0.4,
              }}
              onMouseEnter={e => { if (canUndo) e.currentTarget.style.background = 'rgba(0,0,0,0.05)'; }}
              onMouseLeave={e => { e.currentTarget.style.background = 'transparent'; }}
            >
              <ArrowCounterClockwise size={15} weight="bold" />
            </button>
            <button
              onClick={redo}
              disabled={!canRedo}
              title="Redo (Ctrl+Shift+Z)"
              className="p-1.5 rounded transition-colors"
              style={{
                color: canRedo ? B.textMid : B.textFaint,
                cursor: canRedo ? 'pointer' : 'not-allowed',
                opacity: canRedo ? 1 : 0.4,
              }}
              onMouseEnter={e => { if (canRedo) e.currentTarget.style.background = 'rgba(0,0,0,0.05)'; }}
              onMouseLeave={e => { e.currentTarget.style.background = 'transparent'; }}
            >
              <ArrowClockwise size={15} weight="bold" />
            </button>
            <div className="w-px h-5" style={{ background: B.border }} />
            {/* Zoom (feature 2) */}
            <button
              onClick={zoomOut}
              disabled={zoomLevel <= ZOOM_LEVELS[0]}
              title="Zoom out (Ctrl+-)"
              className="p-1.5 rounded transition-colors"
              style={{
                color: zoomLevel > ZOOM_LEVELS[0] ? B.textMid : B.textFaint,
                cursor: zoomLevel > ZOOM_LEVELS[0] ? 'pointer' : 'not-allowed',
                opacity: zoomLevel > ZOOM_LEVELS[0] ? 1 : 0.4,
              }}
              onMouseEnter={e => { if (zoomLevel > ZOOM_LEVELS[0]) e.currentTarget.style.background = 'rgba(0,0,0,0.05)'; }}
              onMouseLeave={e => { e.currentTarget.style.background = 'transparent'; }}
            >
              <MagnifyingGlassMinus size={15} weight="bold" />
            </button>
            <button
              onClick={zoomReset}
              title="Reset zoom (Ctrl+0)"
              className="text-[12px] font-semibold px-1.5 py-0.5 rounded transition-colors min-w-[44px]"
              style={{ color: B.textMid, cursor: 'pointer' }}
              onMouseEnter={e => { e.currentTarget.style.background = 'rgba(0,0,0,0.05)'; }}
              onMouseLeave={e => { e.currentTarget.style.background = 'transparent'; }}
            >
              {Math.round(zoomLevel * 100)}%
            </button>
            <button
              onClick={zoomIn}
              disabled={zoomLevel >= ZOOM_LEVELS[ZOOM_LEVELS.length - 1]}
              title="Zoom in (Ctrl+=)"
              className="p-1.5 rounded transition-colors"
              style={{
                color: zoomLevel < ZOOM_LEVELS[ZOOM_LEVELS.length - 1] ? B.textMid : B.textFaint,
                cursor: zoomLevel < ZOOM_LEVELS[ZOOM_LEVELS.length - 1] ? 'pointer' : 'not-allowed',
                opacity: zoomLevel < ZOOM_LEVELS[ZOOM_LEVELS.length - 1] ? 1 : 0.4,
              }}
              onMouseEnter={e => { if (zoomLevel < ZOOM_LEVELS[ZOOM_LEVELS.length - 1]) e.currentTarget.style.background = 'rgba(0,0,0,0.05)'; }}
              onMouseLeave={e => { e.currentTarget.style.background = 'transparent'; }}
            >
              <MagnifyingGlassPlus size={15} weight="bold" />
            </button>
            <div className="w-px h-5" style={{ background: B.border }} />
            <button
              onClick={() => fields.length > 0 && setClearConfirmOpen(true)}
              disabled={fields.length === 0}
              title={fields.length === 0 ? 'No fields to clear' : 'Clear all fields'}
              className="p-1.5 rounded transition-colors"
              style={{
                color: fields.length > 0 ? '#a05050' : B.textFaint,
                cursor: fields.length > 0 ? 'pointer' : 'not-allowed',
                opacity: fields.length > 0 ? 1 : 0.4,
              }}
              onMouseEnter={e => { if (fields.length > 0) e.currentTarget.style.background = 'rgba(160,80,80,0.08)'; }}
              onMouseLeave={e => { e.currentTarget.style.background = 'transparent'; }}
            >
              <Trash size={15} weight="bold" />
            </button>
            <Button
              onClick={handleRedetect}
              disabled={detectionStatus === 'detecting' || !pdfDocRef.current}
              variant="secondary"
              size="sm"
              title="Auto-detect form fields with AI"
              leadingIcon={detectionStatus === 'detecting'
                ? <CircleNotch size={13} weight="bold" className="animate-spin" />
                : <Sparkle size={13} weight="bold" />}
            >
              AI Detect
            </Button>
            <div className="w-px h-5" style={{ background: B.border }} />
            <Button
              onClick={saveFields}
              disabled={saving}
              variant="secondary"
              size="sm"
              leadingIcon={saving ? <CircleNotch size={13} weight="bold" className="animate-spin" /> : <FloppyDisk size={13} weight="bold" />}
            >
              Save Draft
            </Button>
            <Button
              onClick={openReviewAndSend}
              disabled={sending || fields.length === 0 || needsSendPermission}
              variant="primary"
              size="md"
              title={needsSendPermission ? 'Finish Gmail setup to send' : undefined}
              leadingIcon={sending ? <CircleNotch size={14} weight="bold" className="animate-spin" /> : <PaperPlaneTilt size={14} weight="bold" />}
            >
              Send Document
            </Button>
          </div>
        )}
      </div>

      {/* Gmail linked but send permission missing — block the send and prompt
          to reconnect, so the envelope is never marked Sent when invites
          can't actually be delivered. */}
      {!isReadOnly && needsSendPermission && gmailConnection && (
        <div className="px-4 pt-3 shrink-0">
          <GmailSendPermissionNotice
            email={gmailConnection.email_address}
            onConnect={reconnectGmail}
            connecting={gmailConnecting}
          />
        </div>
      )}

      <div className="flex flex-1 overflow-hidden">
        {/* Left sidebar — field palette */}
        {!isReadOnly && (
          <div
            className="w-64 flex flex-col shrink-0"
            style={{ background: '#fff', borderRight: `1px solid ${B.border}` }}
          >
          <div className="flex-1 min-h-0 overflow-y-auto p-4 flex flex-col gap-5 scrollbar-none">
          {/* Recipient selector */}
          <div>
            <p className="text-[11px] font-bold uppercase tracking-wider mb-2" style={{ color: B.textFade }}>Assign to</p>
            <div className="space-y-1">
              {recipients.filter(r => r.role === 'signer').map((r, idx) => {
                const active = selectedRecipient === r.id;
                return (
                  <button
                    key={r.id}
                    onClick={() => setSelectedRecipient(r.id)}
                    className="w-full flex items-center gap-2.5 px-3 py-2 rounded-xl text-[13px] cursor-pointer transition-colors"
                    style={{
                      background: active ? B.warm : 'transparent',
                      color: active ? B.text : B.textSoft,
                      fontWeight: active ? 600 : 500,
                    }}
                    onMouseEnter={(e) => { if (!active) e.currentTarget.style.background = 'rgba(0,0,0,0.03)'; }}
                    onMouseLeave={(e) => { if (!active) e.currentTarget.style.background = 'transparent'; }}
                  >
                    <span
                      className="w-3 h-3 rounded-full shrink-0"
                      style={{ backgroundColor: RECIPIENT_COLORS[idx % RECIPIENT_COLORS.length] }}
                    />
                    <span className="truncate">{r.name}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="h-px" style={{ background: B.border }} />

          {/* Field type palette */}
          <div>
            <p className="text-[11px] font-bold uppercase tracking-wider mb-2" style={{ color: B.textFade }}>Field type</p>
            <div className="space-y-1">
              {FIELD_TYPES.map(ft => {
                const Icon = ft.icon;
                const active = selectedFieldType === ft.type;
                return (
                  <button
                    key={ft.type}
                    onClick={() => setSelectedFieldType(ft.type)}
                    className="w-full flex items-center gap-2.5 px-3 py-2 rounded-xl text-[13px] cursor-pointer transition-colors"
                    style={{
                      background: active ? A.soft : 'transparent',
                      color: active ? A.text : B.textSoft,
                      border: `1px solid ${active ? A.med : 'transparent'}`,
                      fontWeight: active ? 600 : 500,
                    }}
                    onMouseEnter={(e) => { if (!active) e.currentTarget.style.background = 'rgba(0,0,0,0.03)'; }}
                    onMouseLeave={(e) => { if (!active) e.currentTarget.style.background = 'transparent'; }}
                    title={ft.auto ? 'Auto-filled from the recipient’s name on file. Recipients cannot edit this field.' : undefined}
                  >
                    <Icon size={15} weight="bold" />
                    <span className="truncate flex-1 text-left">{ft.label}</span>
                    {ft.auto && (
                      <span
                        className="text-[9px] font-bold uppercase tracking-wider px-1.5 py-0.5 rounded shrink-0"
                        style={{
                          background: active ? 'rgba(0,0,0,0.06)' : B.warm,
                          color: active ? A.text : B.textFade,
                          letterSpacing: '0.05em',
                        }}
                      >
                        Auto
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
            <p className="text-[11px] mt-2 leading-snug" style={{ color: B.textFade }}>
              <span className="font-semibold" style={{ color: B.textSoft }}>Auto</span> fields are stamped from the recipient&rsquo;s name &mdash; they can&rsquo;t edit them.
            </p>
          </div>

          <div className="h-px" style={{ background: B.border }} />

          {/* Placed fields summary */}
          <div>
            <p className="text-[11px] font-bold uppercase tracking-wider mb-2" style={{ color: B.textFade }}>Placed fields ({fields.length})</p>
            <div className="space-y-1.5">
              {recipients.filter(r => r.role === 'signer').map((r, idx) => {
                const count = fields.filter(f => f.recipient_id === r.id).length;
                return (
                  <div key={r.id} className="flex items-center gap-2 text-[12px]" style={{ color: B.textSoft }}>
                    <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: RECIPIENT_COLORS[idx % RECIPIENT_COLORS.length] }} />
                    <span className="truncate">{r.name}</span>
                    <span className="ml-auto font-semibold" style={{ color: B.textMid }}>{count}</span>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Detection summary */}
          {autoDetectedCount > 0 && (
            <>
              <div className="h-px" style={{ background: B.border }} />
              <div>
                <p className="text-[11px] font-bold uppercase tracking-wider mb-2" style={{ color: B.textFade }}>Auto-detected</p>
                <div className="space-y-1.5">
                  {(['ai', 'anchor_text', 'acroform'] as const).map(source => {
                    const count = fields.filter(f => f.detection_source === source).length;
                    if (count === 0) return null;
                    const cfg = DETECTION_SOURCE_COLORS[source];
                    return (
                      <div key={source} className="flex items-center gap-2 text-[12px]" style={{ color: B.textSoft }}>
                        <span className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${cfg.bg} ${cfg.text}`}>{cfg.label}</span>
                        <span className="ml-auto font-semibold" style={{ color: B.textMid }}>{count} field{count !== 1 ? 's' : ''}</span>
                      </div>
                    );
                  })}
                  {lowConfidenceCount > 0 && (
                    <div className="flex items-center gap-1.5 text-[12px] mt-1" style={{ color: '#a08550' }}>
                      <Warning size={12} weight="bold" />
                      <span>{lowConfidenceCount} low confidence</span>
                    </div>
                  )}
                </div>
              </div>
            </>
          )}

          </div>
          <div className="shrink-0 p-4 pt-0">
            <div
              className="rounded-xl p-3"
              style={{ background: B.warm, border: `1px solid ${B.border}` }}
            >
              <p className="text-[12px] leading-relaxed" style={{ color: B.textSoft }}>
                <span className="font-semibold" style={{ color: B.text }}>Click anywhere on the PDF</span> to place a field for the selected recipient.
              </p>
            </div>
          </div>
        </div>
        )}

        {/* PDF area */}
        <div ref={pdfContainerRef} className="flex-1 overflow-auto p-8" style={{ background: '#1a1c25' }}>
          {/* Detection status banner */}
          {detectionStatus === 'detecting' && (
            <div
              className="mb-4 mx-auto w-fit flex items-center gap-3 px-5 py-3 rounded-2xl text-[13px] font-medium animate-pulse"
              style={{ background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(255,255,255,0.10)', color: 'rgba(255,255,255,0.85)' }}
            >
              <MagicWand size={14} weight="bold" />
              <span>{hasApiKey ? 'AI analyzing document…' : 'Scanning text layer for fields…'}</span>
              <CircleNotch size={14} weight="bold" className="animate-spin" />
            </div>
          )}
          {detectionStatus === 'complete' && autoDetectedCount > 0 && (
            <div
              className="mb-4 mx-auto w-fit flex items-center gap-3 px-5 py-3 rounded-2xl text-[13px] font-medium"
              style={{ background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(255,255,255,0.10)', color: 'rgba(255,255,255,0.85)' }}
            >
              <Sparkle size={14} weight="bold" />
              <span>
                Found <strong style={{ color: '#fff' }}>{autoDetectedCount}</strong> field{autoDetectedCount !== 1 ? 's' : ''}
                {lowConfidenceCount > 0 && (
                  <span className="ml-1" style={{ color: '#d8b87a' }}>
                    · {lowConfidenceCount} need{lowConfidenceCount !== 1 ? '' : 's'} review
                  </span>
                )}
                — drag to adjust, then send.
              </span>
            </div>
          )}
          {detectionStatus === 'error' && (
            <div
              className="mb-4 mx-auto w-fit flex items-center gap-3 px-5 py-3 rounded-2xl text-[13px] font-medium"
              style={{ background: 'rgba(160,80,80,0.18)', border: '1px solid rgba(160,80,80,0.32)', color: '#e9c0c0' }}
            >
              <Warning size={14} weight="bold" />
              <span>Detection error: {detectionError ?? 'unknown'}</span>
            </div>
          )}
          {pages.length === 0 ? (
            <div className="flex items-center justify-center h-full">
              <CircleNotch size={24} weight="bold" className="animate-spin" style={{ color: 'rgba(255,255,255,0.5)' }} />
            </div>
          ) : (
            <div className="space-y-6 w-fit mx-auto">
              {pages.map((canvas, pageIdx) => {
                const pageFields = fields.filter(f => f.page === pageIdx + 1);
                return (
                  <PageOverlay
                    key={pageIdx}
                    canvas={canvas}
                    pageIndex={pageIdx}
                    fields={pageFields}
                    recipients={recipients}
                    onPageClick={handlePageClick}
                    onStartDrag={startDrag}
                    onStartResize={startResize}
                    onMouseMove={handleMouseMove}
                    onMouseUp={() => {
                      // Push POST-state so a drag/resize counts as one
                      // history entry. pushHistory dedupes if the snapshot
                      // matches the previous entry (e.g. mouse down/up with
                      // no movement → no entry added).
                      if (draggingField || resizingField) pushHistory(fields);
                      setDraggingField(null);
                      setResizingField(null);
                    }}
                    onDeleteField={fieldId => {
                      const next = fields.filter(f => f.id !== fieldId);
                      pushHistory(next);
                      setFields(next);
                    }}
                    draggingField={draggingField}
                    resizingField={resizingField}
                    isReadOnly={isReadOnly}
                  />
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* AI Detect modal — explanatory loader so teammates aren't left
          wondering whether the click registered. Auto-dismisses ~1.5s after
          a successful run; sticky on error so the user can read the cause. */}
      <ReviewAndSendModal
        open={reviewOpen && !!envelope}
        envelopeTitle={envelope?.title ?? ''}
        senderName={senderDisplayName || user?.email || 'You'}
        recipients={recipients}
        initialInviteSubject={envelope?.invite_subject ?? null}
        initialMessage={envelope?.message ?? null}
        initialCompletionSubject={envelope?.completion_subject ?? null}
        initialBodyText={envelope?.body_text ?? null}
        sending={sending}
        onCancel={() => { if (!sending) setReviewOpen(false); }}
        onSend={async (values) => {
          // The modal stays mounted while sending so the button shows the
          // spinner and Cancel is disabled. handleSend closes it on success
          // by navigating away; on failure it stays open for retry.
          await handleSend(values);
        }}
      />

      <ConfirmationModal
        open={clearConfirmOpen}
        title="Clear All Fields"
        body={
          <>
            This will remove all <strong>{fields.length} field{fields.length !== 1 ? 's' : ''}</strong> placed on the document.
            You can undo this action with <strong>Ctrl+Z</strong>.
          </>
        }
        confirmLabel="Clear All Fields"
        variant="danger"
        onConfirm={handleClearAllFields}
        onCancel={() => setClearConfirmOpen(false)}
      />

      {aiDetectModal && (
        <ModalPortal>
        <div
          className="absolute inset-0 z-50 flex items-center justify-center p-4"
          style={{ background: 'rgba(0,0,0,0.55)', animation: 'fadeIn 0.15s ease-out' }}
          onMouseDown={(e) => { aiDetectDownOnBackdropRef.current = e.target === e.currentTarget; }}
          onMouseUp={(e) => {
            const down = aiDetectDownOnBackdropRef.current;
            aiDetectDownOnBackdropRef.current = false;
            if (down && e.target === e.currentTarget && aiDetectModal?.status !== 'running') {
              setAiDetectModal(null);
            }
          }}
        >
          <div
            className="rounded-2xl max-w-md w-full p-6 flex flex-col gap-3"
            style={{ background: '#fff', animation: 'fadeInScale 0.18s ease-out' }}
            onMouseDown={(e) => e.stopPropagation()}
          >
            <div className="flex items-center gap-3">
              <div
                className="w-10 h-10 rounded-full flex items-center justify-center shrink-0"
                style={{
                  background: aiDetectModal.status === 'error' ? 'rgba(160,80,80,0.10)' : A.soft,
                  border: aiDetectModal.status === 'error' ? '1px solid rgba(160,80,80,0.22)' : `1px solid ${A.med}`,
                  color: aiDetectModal.status === 'error' ? '#a05050' : A.main,
                }}
              >
                {aiDetectModal.status === 'running' ? (
                  <CircleNotch size={18} weight="bold" className="animate-spin" />
                ) : aiDetectModal.status === 'error' ? (
                  <Warning size={18} weight="bold" />
                ) : (
                  <Sparkle size={18} weight="bold" />
                )}
              </div>
              <h3 className="text-[15px] font-extrabold" style={{ color: B.text }}>
                {aiDetectModal.status === 'running'
                  ? 'Detecting fields…'
                  : aiDetectModal.status === 'error'
                    ? 'Detection failed'
                    : aiDetectModal.status === 'confirm'
                      ? 'Large document'
                      : 'Detection complete'}
              </h3>
            </div>
            {aiDetectModal.status === 'confirm' ? (
              <p className="text-[12.5px] leading-relaxed" style={{ color: B.textMid }}>
                This PDF has <strong style={{ color: B.text }}>{aiDetectModal.pageInfo?.total} pages</strong>. To control AI cost,
                {' '}AI Detect will scan only the <strong style={{ color: B.text }}>first {aiDetectModal.pageInfo?.cap} pages</strong>.
                {' '}You can place fields on the remaining pages manually with the palette.
              </p>
            ) : (
              <p className="text-[12.5px] leading-relaxed" style={{ color: B.textMid }}>
                We'll scan the document and place fields where recipients need to fill out information.
                {' '}
                <strong style={{ color: B.text }}>This feature is experimental</strong> — please review the detected fields and fix any issues before sending.
              </p>
            )}
            {aiDetectModal.message && (
              <p className="text-[12.5px] rounded-lg px-3 py-2"
                style={{
                  background: aiDetectModal.status === 'error' ? 'rgba(160,80,80,0.06)' : B.warm,
                  color: aiDetectModal.status === 'error' ? '#a05050' : B.textMid,
                  border: `1px solid ${aiDetectModal.status === 'error' ? 'rgba(160,80,80,0.18)' : B.border}`,
                }}>
                {aiDetectModal.message}
              </p>
            )}
            {aiDetectModal.status === 'confirm' ? (
              <div className="flex justify-end gap-2 mt-1">
                <Button size="sm" variant="secondary" onClick={() => setAiDetectModal(null)}>
                  Cancel
                </Button>
                <Button size="sm" onClick={() => { void runRedetect(); }}>
                  Scan first {aiDetectModal.pageInfo?.cap} pages
                </Button>
              </div>
            ) : aiDetectModal.status !== 'running' && (
              <div className="flex justify-end mt-1">
                <Button size="sm" variant="secondary" onClick={() => setAiDetectModal(null)}>
                  Close
                </Button>
              </div>
            )}
          </div>
        </div>
        </ModalPortal>
      )}
    </div>
  );
}

// ─── PageOverlay ───────────────────────────────────────────────────────────────

interface PageOverlayProps {
  canvas: HTMLCanvasElement;
  pageIndex: number;
  fields: PlacedField[];
  recipients: Recipient[];
  onPageClick: (e: React.MouseEvent<HTMLDivElement>, pageIndex: number) => void;
  onStartDrag: (e: React.MouseEvent, fieldId: string, pageEl: HTMLDivElement) => void;
  onStartResize: (e: React.MouseEvent, fieldId: string) => void;
  onMouseMove: (e: MouseEvent, pageIndex: number, pageEl: HTMLDivElement) => void;
  onMouseUp: () => void;
  onDeleteField: (id: string) => void;
  draggingField: string | null;
  resizingField: string | null;
  isReadOnly?: boolean;
}

function PageOverlay({ canvas, pageIndex, fields, recipients, onPageClick, onStartDrag, onStartResize, onMouseMove, onMouseUp, onDeleteField, draggingField, resizingField, isReadOnly }: PageOverlayProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasWrapperRef = useRef<HTMLDivElement>(null);

  // Insert the canvas element directly into the DOM instead of converting it
  // to a data URL via toDataURL(). In Electron, toDataURL() on a GPU-accelerated
  // (hardware-composited) canvas returns a black image because the pixel data
  // can't be read back from GPU memory. Appending the canvas element itself
  // bypasses that entirely — the browser displays it natively without any readback.
  useEffect(() => {
    const wrapper = canvasWrapperRef.current;
    if (!wrapper) return;
    // Clear any previous canvas (e.g. if the page re-renders with a new canvas)
    while (wrapper.firstChild) wrapper.removeChild(wrapper.firstChild);
    canvas.style.display = 'block';
    wrapper.appendChild(canvas);
  }, [canvas]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const move = (e: MouseEvent) => onMouseMove(e, pageIndex, el);
    const up = () => onMouseUp();
    el.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
    return () => { el.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); };
  }, [onMouseMove, onMouseUp, pageIndex]);

  return (
    <div className="relative shadow-2xl" style={{ width: canvas.width, userSelect: 'none' }}>
      {/* Canvas inserted directly — avoids the toDataURL black-image bug in Electron */}
      <div ref={canvasWrapperRef} />
      {/* Overlay for click / drag */}
      <div
        ref={containerRef}
        className="absolute inset-0"
        style={{ cursor: isReadOnly ? 'default' : draggingField ? 'grabbing' : 'crosshair' }}
        onClick={e => !isReadOnly && onPageClick(e, pageIndex)}
      >
        {fields.map(field => {
          const recipIdx = recipients.findIndex(r => r.id === field.recipient_id);
          const color = RECIPIENT_COLORS[recipIdx % RECIPIENT_COLORS.length] || RECIPIENT_COLORS[0];
          const recipient = recipients.find(r => r.id === field.recipient_id);
          const ft = FIELD_TYPES.find(f => f.type === field.field_type);
          const isAutoDetected = field.detection_source && field.detection_source !== 'manual';
          const isLowConfidence = field.confidence !== undefined && field.confidence < LOW_CONFIDENCE_THRESHOLD;
          const sourceCfg = field.detection_source ? DETECTION_SOURCE_COLORS[field.detection_source] : null;
          // Preview the actual stamped value for auto fields so the sender can
          // see exactly what each recipient will see on the signing page.
          // initials/full_name use the recipient's name; date_signed shows
          // today's date as an indicator that it'll auto-fill at sign time.
          const stampedValue = autoPreviewLabel(field.field_type, recipient?.name);

          return (
            <div
              key={field.id}
              className="absolute group/field flex items-center justify-center"
              style={{
                left: `${field.x}%`,
                top: `${field.y}%`,
                width: `${field.width}%`,
                height: `${field.height}%`,
                border: `2px ${isAutoDetected ? 'dashed' : 'solid'} ${color}`,
                backgroundColor: `${color}22`,
                borderRadius: 4,
                cursor: isReadOnly ? 'default' : draggingField === field.id ? 'grabbing' : resizingField === field.id ? 'se-resize' : 'grab',
              }}
              onMouseDown={e => {
                e.stopPropagation();
                if (!isReadOnly && containerRef.current) onStartDrag(e, field.id, containerRef.current);
              }}
              onClick={e => e.stopPropagation()}
            >
              {stampedValue !== null ? (
                <span
                  className="text-[11px] font-bold select-none truncate px-1"
                  style={{ color }}
                  title={`${ft?.label} · auto-filled for ${recipient?.name ?? 'recipient'}`}
                >
                  {stampedValue}
                </span>
              ) : (
                <span className="text-[10px] font-semibold select-none truncate px-1" style={{ color }}>
                  {ft?.label} · {recipient?.name?.split(' ')[0]}
                </span>
              )}
              {/* Detection source badge */}
              {isAutoDetected && sourceCfg && (
                <span className={`absolute -bottom-2.5 left-1 px-1 py-0 rounded text-[8px] font-bold ${sourceCfg.bg} ${sourceCfg.text} opacity-0 group-hover/field:opacity-100 transition-opacity shadow-sm`}>
                  {sourceCfg.label}
                </span>
              )}
              {/* Low confidence warning */}
              {isLowConfidence && (
                <span
                  className="absolute -top-2 -left-2 w-4 h-4 rounded-full text-[9px] flex items-center justify-center font-bold shadow-sm"
                  style={{ background: '#b08a52', color: '#fff' }}
                  title={`Confidence: ${Math.round((field.confidence ?? 0) * 100)}%`}
                >
                  !
                </span>
              )}
              {!isReadOnly && (
                <>
                  <button
                    className="absolute -top-2.5 -right-2.5 w-5 h-5 rounded-full text-[10px] flex items-center justify-center opacity-0 group-hover/field:opacity-100 transition-opacity shadow-lg cursor-pointer"
                    style={{ background: '#a37070', color: '#fff' }}
                    onClick={e => { e.stopPropagation(); onDeleteField(field.id); }}
                  >
                    <X size={11} weight="bold" />
                  </button>
                  {/* Resize Handle */}
                  <div
                    className="absolute right-0 bottom-0 w-3 h-3 cursor-se-resize rounded-tl opacity-0 group-hover/field:opacity-100 transition-opacity"
                    style={{ background: '#fff', border: '1px solid #9b958c' }}
                    onMouseDown={e => {
                      onStartResize(e, field.id);
                    }}
                  />
                </>
              )}
            </div>
          );
        })}
      </div>
      <div className="absolute bottom-2 right-3 text-xs text-white/30 pointer-events-none">Page {pageIndex + 1}</div>
    </div>
  );
}
