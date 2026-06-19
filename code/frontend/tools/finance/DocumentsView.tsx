import { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  PencilLine, XCircle,
  Trash, DownloadSimple, ArrowCounterClockwise,
  CircleNotch, Check, ShieldWarning, X, MagnifyingGlass, Calendar, Funnel,
  CaretLeft, CaretRight, CheckSquare, Eye, FileText,
} from '@phosphor-icons/react';
import { supabase } from '@/lib/supabase';
import { useAuth } from '@/context/AuthContext';
import { useOrg } from '@/context/OrgContext';
import { toast } from 'sonner';
import { format, subDays, subMonths } from 'date-fns';
import { B, A } from '@/theme/hybrid';
import {
  Button, StatusPill, FilterChip, Popover, KebabMenu, ConfirmationModal,
  EmptyState, type KebabAction,
} from './components/ui';
import { buildSignedPdfBytes, triggerPdfDownload } from './signedPdf';
import { hardDeleteEnvelope } from './lib/hardDeleteEnvelope';
import { relativeTime } from './lib/relativeTime';

export type StatusBucket = 'all' | 'draft' | 'sent' | 'completed' | 'voided' | 'deleted';

// Status filter options. Trash sits at the bottom, visually demoted inside the
// popover (separator + muted color). Active selection drives the chip label.
const STATUS_OPTIONS: { value: StatusBucket; label: string; demoted?: boolean }[] = [
  { value: 'all',       label: 'All' },
  { value: 'draft',     label: 'Drafts' },
  { value: 'sent',      label: 'Sent' },
  { value: 'completed', label: 'Completed' },
  { value: 'voided',    label: 'Canceled' },
  { value: 'deleted',   label: 'Trash', demoted: true },
];
const ALL_BUCKET_KEYS: StatusBucket[] = STATUS_OPTIONS.map(o => o.value);

type EnvelopeStatus = 'draft' | 'sent' | 'completed' | 'voided' | 'deleted';
type DensityMode = 'comfortable' | 'compact';
type DateRange = 'all' | '7d' | '30d' | '6m' | '1y';

interface Envelope {
  id: string;
  title: string;
  message: string | null;
  status: string;
  created_at: string;
  completed_at: string | null;
  signed_pdf_path: string | null;
  sign_recipients: { id: string; name: string; email: string; role: string; status: string }[];
}

const DATE_OPTIONS: { value: DateRange; label: string }[] = [
  { value: 'all', label: 'All time' },
  { value: '7d',  label: 'Last 7 days' },
  { value: '30d', label: 'Last 30 days' },
  { value: '6m',  label: 'Last 6 months' },
  { value: '1y',  label: 'Last year' },
];

const PAGE_SIZE_OPTIONS = [10, 25, 50, 100] as const;
const DENSITY_KEY = 'onekit:esig:density';

// Default desktop column widths. Used as the fallback before ResizeObserver
// measures the table on first paint, and as the spec for responsiveGrid's
// derived templates (see useMemo below). Order: checkbox / name (flex) /
// status / recipients / last activity / date / actions.

// Recipient avatars are intentionally neutral (single warm-gray tone) so
// they don't compete with the soft-tinted status badges for the eye. Color
// in a row should mean exactly one thing: status state. Identity comes from
// initials + title-on-hover.
function initialsForName(name: string) {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

export default function DocumentsView() {
  const navigate = useNavigate();
  const { user } = useAuth();
  const { currentOrg } = useOrg();
  const [searchParams, setSearchParams] = useSearchParams();
  const [envelopes, setEnvelopes] = useState<Envelope[]>([]);
  const [loading, setLoading] = useState(true);

  // ── Status bucket (URL-synced) ─────────────────────────────────────
  const initialStatus = (searchParams.get('status') as StatusBucket) || 'all';
  const [bucket, setBucket] = useState<StatusBucket>(
    ALL_BUCKET_KEYS.includes(initialStatus) ? initialStatus : 'all',
  );

  // ── Status counts (for tab strip + onboarding signal) ──────────────
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [countsLoaded, setCountsLoaded] = useState(false);

  // ── Inline filters (search + status + date) ───────────────────────
  const [dateRange, setDateRange] = useState<DateRange>('all');
  const [search, setSearch] = useState('');
  const [searchFocused, setSearchFocused] = useState(false);
  const [dateOpen, setDateOpen] = useState(false);
  const dateBtnRef = useRef<HTMLButtonElement>(null);
  const [statusOpen, setStatusOpen] = useState(false);
  const statusBtnRef = useRef<HTMLButtonElement>(null);

  // ── Selection + bulk + confirmation ────────────────────────────────
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  const [confirmBulkHardDelete, setConfirmBulkHardDelete] = useState(false);
  const [confirm, setConfirm] = useState<{ kind: 'void' | 'softDelete' | 'deleteDraft'; env: Envelope } | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  // ── Density + pagination ───────────────────────────────────────────
  const [density, setDensity] = useState<DensityMode>(() =>
    (localStorage.getItem(DENSITY_KEY) as DensityMode) || 'comfortable'
  );
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<number>(25);

  // Width-driven column collapse for the documents table. We measure the
  // table's own container with ResizeObserver because the rest of the app
  // can shift the available width independent of the viewport (sidebar
  // toggle, future right-rail, etc.) — a plain @media query would miss it.
  //
  // Callback ref (not a regular ref + useEffect) because the table is
  // conditionally rendered — it only mounts once data loads. A useEffect
  // with [] deps runs once at component mount when the table doesn't yet
  // exist, so the observer would never attach. The callback ref re-fires
  // whenever the element appears/disappears and re-creates the observer.
  const [tableWidth, setTableWidth] = useState<number>(1200);
  const observerRef = useRef<ResizeObserver | null>(null);
  const setTableContainerRef = useCallback((el: HTMLDivElement | null) => {
    if (observerRef.current) {
      observerRef.current.disconnect();
      observerRef.current = null;
    }
    if (!el) return;
    // Seed with the current width so the first render after the table
    // mounts gets the correct tier immediately (no flash of wide layout).
    const initial = el.getBoundingClientRect().width;
    if (initial > 0) setTableWidth(initial);
    observerRef.current = new ResizeObserver(entries => {
      const w = entries[0]?.contentRect.width ?? 0;
      if (w > 0) setTableWidth(w);
    });
    observerRef.current.observe(el);
  }, []);
  // Width-driven layout tiers. Wide tiers use the desktop multi-column
  // grid; narrow widths (<820) switch to a STACKED row layout where the
  // document name is the visual anchor and status / recipients / activity
  // collapse into a small secondary metadata strip beneath the name. This
  // matches the responsive pattern modern document tools (DocuSign,
  // PandaDoc, Dropbox Sign) use at narrow widths.
  const stackedMode = tableWidth < 820;
  const responsiveCols = useMemo(() => {
    const showDate = tableWidth >= 1000;
    const showActivity = tableWidth >= 820;
    const showRecipients = tableWidth >= 580;
    const recipientsCompact = !showDate && showRecipients;
    return { showDate, showActivity, showRecipients, recipientsCompact };
  }, [tableWidth]);
  const responsiveGrid = useMemo(() => {
    if (stackedMode) {
      // Just checkbox / name+metadata / actions. Status / recipients /
      // activity are rendered inside the name cell as a muted strip below
      // the title.
      return '24px minmax(0,1fr) 36px';
    }
    // Column order: checkbox / name (flex) / status / [recipients] /
    // [last activity] / [date] / actions. Dropped columns are removed
    // from both the template AND the rendered cells (CSS-only hiding
    // leaves the grid mis-aligned). Fixed column widths also shrink a
    // bit at narrow tiers so the name column doesn't choke.
    const parts: string[] = ['24px', 'minmax(0,1fr)'];
    parts.push('110px');                                          // Status
    if (responsiveCols.showRecipients) parts.push(responsiveCols.recipientsCompact ? '56px' : '120px');
    if (responsiveCols.showActivity)   parts.push(tableWidth < 1000 ? '108px' : '130px');
    if (responsiveCols.showDate)       parts.push('100px');
    parts.push('36px');
    return parts.join(' ');
  }, [responsiveCols, tableWidth, stackedMode]);
  // Narrow tiers shrink the inter-column gap so the name column recovers
  // ~16px (4 gaps × 4px) of breathing room.
  const responsiveGapClass = tableWidth < 900 ? 'gap-2' : 'gap-3';

  useEffect(() => { localStorage.setItem(DENSITY_KEY, density); }, [density]);

  function clearSelection() { setSelectedIds(new Set()); }
  function toggleSelect(id: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }

  async function fetchEnvelopes() {
    if (!user || !currentOrg) return;
    setLoading(true);
    const { data, error } = await supabase
      .from('sign_envelopes')
      .select('*, sign_recipients(id, name, email, role, status)')
      .eq('org_id', currentOrg.id)
      .order('created_at', { ascending: false });
    if (error) toast.error('Failed to load documents');
    else setEnvelopes((data as unknown as Envelope[]) || []);
    setLoading(false);
  }

  async function fetchCounts() {
    if (!currentOrg) return;
    const { data } = await supabase
      .from('sign_envelopes')
      .select('status')
      .eq('org_id', currentOrg.id);
    const next: Record<string, number> = { all: 0 };
    for (const row of (data ?? []) as { status: string }[]) {
      next[row.status] = (next[row.status] ?? 0) + 1;
      if (row.status !== 'deleted') next.all = (next.all ?? 0) + 1;
    }
    setCounts(next);
    setCountsLoaded(true);
  }

  function requireRefresh() {
    fetchEnvelopes();
    fetchCounts();
  }

  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { fetchEnvelopes(); fetchCounts(); }, [user, currentOrg]);

  // Keep ?status= in sync with the active bucket so deep links and refresh
  // both round-trip the user's selection.
  useEffect(() => {
    const next = new URLSearchParams(searchParams);
    if (bucket === 'all') next.delete('status');
    else next.set('status', bucket);
    setSearchParams(next, { replace: true });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bucket]);

  // Reset page + selection any time the bucket flips so we don't carry
  // stale selections across status views.
  useEffect(() => {
    setPage(1);
    clearSelection();
  }, [bucket]);

  // Filter pipeline
  const filtered = useMemo(() => {
    const now = Date.now();
    const cutoff =
      dateRange === '7d'  ? subDays(now, 7).getTime() :
      dateRange === '30d' ? subDays(now, 30).getTime() :
      dateRange === '6m'  ? subMonths(now, 6).getTime() :
      dateRange === '1y'  ? subMonths(now, 12).getTime() :
      null;
    const q = search.trim().toLowerCase();
    return envelopes.filter((env) => {
      // Bucket filter: "all" excludes deleted; otherwise exact status match.
      if (bucket === 'all') { if (env.status === 'deleted') return false; }
      else if (env.status !== bucket) return false;

      if (cutoff !== null && new Date(env.created_at).getTime() < cutoff) return false;
      if (q) {
        const hayTitle = env.title.toLowerCase();
        const hayRecipients = env.sign_recipients
          ?.map(r => `${r.name} ${r.email}`.toLowerCase()).join(' ') || '';
        if (!hayTitle.includes(q) && !hayRecipients.includes(q)) return false;
      }
      return true;
    });
  }, [envelopes, bucket, dateRange, search]);

  useEffect(() => {
    const lastPage = Math.max(1, Math.ceil(filtered.length / pageSize));
    if (page > lastPage) setPage(lastPage);
  }, [filtered.length, pageSize, page]);

  useEffect(() => { clearSelection(); }, [dateRange, search]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const pageRows = useMemo(
    () => filtered.slice((page - 1) * pageSize, page * pageSize),
    [filtered, page, pageSize],
  );

  const dateFilterActive = dateRange !== 'all';
  const searchFilterActive = search.trim().length > 0;
  const statusFilterActive = bucket !== 'all';
  const anyInlineFilterActive = dateFilterActive || searchFilterActive || statusFilterActive;
  const dateChipValue = () => dateFilterActive
    ? (DATE_OPTIONS.find(o => o.value === dateRange)?.label ?? null)
    : null;

  function clearInlineFilters() {
    setDateRange('all');
    setSearch('');
    setBucket('all');
  }

  // ── Per-row action runners ────────────────────────────────────────
  async function runConfirm() {
    if (!confirm) return;
    setConfirmBusy(true);
    try {
      const { env, kind } = confirm;
      if (kind === 'void') {
        const { error } = await supabase
          .from('sign_envelopes')
          .update({ status: 'voided', voided_at: new Date().toISOString() })
          .eq('id', env.id);
        if (error) throw error;
        toast.success('Document canceled');
      } else if (kind === 'softDelete') {
        // Stash the current status so Trash restore can put it back where
        // it was. env.status is the row from the list query — accurate
        // at the moment the user clicked Move to trash.
        const update: Record<string, unknown> = { status: 'deleted' };
        if (env.status && env.status !== 'deleted') {
          update.previous_status = env.status;
        }
        const { error } = await supabase
          .from('sign_envelopes').update(update).eq('id', env.id);
        if (error) throw error;
        toast.success('Moved to trash');
      } else if (kind === 'deleteDraft') {
        const { error } = await supabase.from('sign_envelopes').delete().eq('id', env.id);
        if (error) throw error;
        toast.success('Draft deleted');
      }
      setConfirm(null);
      fetchEnvelopes();
      requireRefresh();
    } catch (err) {
      console.error(err);
      toast.error(err instanceof Error ? err.message : 'Action failed');
    } finally {
      setConfirmBusy(false);
    }
  }

  async function handleRestoreFromTrash(id: string) {
    // Read the stashed previous_status (captured on soft-delete) and
    // restore the row to that. Legacy rows that were trashed before this
    // column existed fall back to 'draft' rather than the old 'voided'
    // behavior — better mental model ("restored but needs your attention")
    // than silently flipping Completed docs to Cancelled.
    const { data: row } = await supabase
      .from('sign_envelopes')
      .select('previous_status')
      .eq('id', id)
      .maybeSingle();
    const restored = (row as { previous_status?: string | null } | null)?.previous_status || 'draft';
    const { error } = await supabase
      .from('sign_envelopes')
      .update({ status: restored, previous_status: null })
      .eq('id', id);
    if (error) { toast.error('Failed to restore'); return; }
    toast.success('Document restored');
    fetchEnvelopes();
    requireRefresh();
  }

  // ── Bulk ───────────────────────────────────────────────────────────
  async function handleBulkDelete() {
    if (selectedIds.size === 0) return;
    setBulkBusy(true);
    try {
      const ids = Array.from(selectedIds);
      const selected = envelopes.filter(e => ids.includes(e.id));
      const draftIds = selected.filter(e => e.status === 'draft').map(e => e.id);
      const otherIds = selected.filter(e => e.status !== 'draft').map(e => e.id);
      const ops: Promise<unknown>[] = [];
      if (otherIds.length > 0) {
        // Per-row capture: each soft-deleted envelope stashes whatever
        // status it currently holds (Completed, Sent, Voided, ...) into
        // previous_status so a later restore puts it back. The selected
        // array already has the current status from the list query, so
        // no extra SELECT is needed.
        const otherSelected = selected.filter(e => otherIds.includes(e.id));
        const perRow = otherSelected.map(e =>
          supabase
            .from('sign_envelopes')
            .update({ status: 'deleted', previous_status: e.status })
            .eq('id', e.id),
        );
        ops.push(Promise.all(perRow));
      }
      if (draftIds.length > 0) ops.push(...draftIds.map(id => hardDeleteEnvelope(id)));
      await Promise.all(ops);
      toast.success(`${ids.length} document${ids.length !== 1 ? 's' : ''} moved to trash`);
      clearSelection();
      fetchEnvelopes();
      requireRefresh();
    } catch (err) {
      console.error('Bulk delete failed:', err);
      toast.error('Some documents failed to delete');
    } finally {
      setBulkBusy(false);
    }
  }
  async function handleBulkRestore() {
    if (selectedIds.size === 0) return;
    setBulkBusy(true);
    try {
      const ids = Array.from(selectedIds);
      // Bulk restore needs each row's stashed previous_status. Pull them
      // in one SELECT, then fan out the per-row updates so each envelope
      // returns to its individual prior state. Legacy rows fall back to
      // draft.
      const { data: rows } = await supabase
        .from('sign_envelopes')
        .select('id, previous_status')
        .in('id', ids);
      const priorById = new Map<string, string>(
        ((rows as { id: string; previous_status: string | null }[]) ?? [])
          .map(r => [r.id, r.previous_status || 'draft']),
      );
      const updates = ids.map(id =>
        supabase
          .from('sign_envelopes')
          .update({ status: priorById.get(id) ?? 'draft', previous_status: null })
          .eq('id', id),
      );
      const results = await Promise.all(updates);
      const failed = results.filter(r => r.error).length;
      if (failed > 0) throw new Error(`${failed} restore(s) failed`);
      toast.success(`${ids.length} document${ids.length !== 1 ? 's' : ''} restored`);
      clearSelection();
      fetchEnvelopes();
      requireRefresh();
    } catch (err) {
      console.error('Bulk restore failed:', err);
      toast.error('Some documents failed to restore');
    } finally {
      setBulkBusy(false);
    }
  }
  async function handleBulkHardDelete() {
    if (selectedIds.size === 0) return;
    setConfirmBulkHardDelete(false);
    setBulkBusy(true);
    try {
      const ids = Array.from(selectedIds);
      const results = await Promise.allSettled(ids.map(id => hardDeleteEnvelope(id)));
      const failures = results.filter(r => r.status === 'rejected').length;
      if (failures > 0) toast.error(`${failures} of ${ids.length} document${ids.length !== 1 ? 's' : ''} failed to delete`);
      else toast.success(`${ids.length} document${ids.length !== 1 ? 's' : ''} permanently erased`);
      clearSelection();
      fetchEnvelopes();
      requireRefresh();
    } catch (err) {
      console.error('Bulk hard delete failed:', err);
      toast.error('Failed to permanently delete documents');
    } finally {
      setBulkBusy(false);
    }
  }

  async function handleDownload(env: Envelope) {
    const safeTitle = (env.title || 'document').replace(/[^a-z0-9]+/gi, '-').toLowerCase();
    const filename = `${safeTitle}-signed.pdf`;
    const dlToast = toast.loading('Preparing signed PDF…');
    try {
      if (env.signed_pdf_path) {
        const { data: blob, error: dlErr } = await supabase.storage
          .from('sign-documents').download(env.signed_pdf_path);
        if (!dlErr && blob) {
          const bytes = new Uint8Array(await blob.arrayBuffer());
          triggerPdfDownload(bytes, filename);
          toast.dismiss(dlToast);
          toast.success('Signed PDF downloaded');
          return;
        }
      }
      const bytes = await buildSignedPdfBytes(env.id);
      triggerPdfDownload(bytes, filename);
      toast.dismiss(dlToast);
      toast.success('Signed PDF downloaded');
    } catch (err) {
      console.error('Signed PDF download failed:', err);
      toast.dismiss(dlToast);
      toast.error(err instanceof Error ? err.message : 'Could not generate signed PDF');
    }
  }

  // ── Select-all (current page) ──────────────────────────────────────
  const allVisibleSelected = pageRows.length > 0 && pageRows.every(e => selectedIds.has(e.id));
  const someVisibleSelected = !allVisibleSelected && pageRows.some(e => selectedIds.has(e.id));
  const selectedEnvelopes = filtered.filter(e => selectedIds.has(e.id));
  const allSelectedDeleted = selectedEnvelopes.length > 0 && selectedEnvelopes.every(e => e.status === 'deleted');

  function toggleSelectAllVisible() {
    if (allVisibleSelected) {
      setSelectedIds(prev => {
        const next = new Set(prev);
        for (const e of pageRows) next.delete(e.id);
        return next;
      });
    } else {
      setSelectedIds(prev => {
        const next = new Set(prev);
        for (const e of pageRows) next.add(e.id);
        return next;
      });
    }
  }

  function rowActions(env: Envelope): KebabAction[] {
    const actions: KebabAction[] = [];
    actions.push({
      label: 'Open',
      icon: <Eye size={13} weight="bold" />,
      onClick: () => env.status === 'draft'
        ? navigate(`/finance/envelopes/${env.id}/prepare`)
        : navigate(`/finance/envelopes/${env.id}`),
    });
    if (env.status === 'completed') {
      actions.push({
        label: 'Download signed PDF',
        icon: <DownloadSimple size={13} weight="bold" />,
        onClick: () => handleDownload(env),
      });
    }
    if (env.status === 'sent') {
      actions.push({
        label: 'Cancel document',
        icon: <XCircle size={13} weight="bold" />,
        onClick: () => setConfirm({ kind: 'void', env }),
        danger: true, divider: true,
      });
    }
    if (env.status === 'draft') {
      actions.push({
        label: 'Delete draft',
        icon: <Trash size={13} weight="bold" />,
        onClick: () => setConfirm({ kind: 'deleteDraft', env }),
        danger: true, divider: true,
      });
    } else if (env.status === 'deleted') {
      actions.push({
        label: 'Restore',
        icon: <ArrowCounterClockwise size={13} weight="bold" />,
        onClick: () => handleRestoreFromTrash(env.id),
      });
    } else {
      actions.push({
        label: 'Move to trash',
        icon: <Trash size={13} weight="bold" />,
        onClick: () => setConfirm({ kind: 'softDelete', env }),
        danger: true, divider: true,
      });
    }
    return actions;
  }

  const compact = density === 'compact';

  return (
    <div className="px-7 py-5 flex flex-col gap-4">
      {/* Inline filter row — search + status + date + density */}
      <div className="flex items-center gap-2 flex-wrap">
        <div
          className="flex items-center gap-2 px-3 h-9 rounded-xl transition-all duration-150"
          style={{
            background: searchFocused || search ? '#fff' : B.warm,
            border: searchFocused ? `1.5px solid ${A.main}` : `1px solid ${B.border}`,
            boxShadow: searchFocused ? `0 0 0 3px ${A.glow}` : 'none',
            minWidth: 240, flex: '1 1 280px', maxWidth: 420,
          }}
        >
          <MagnifyingGlass size={14} style={{ color: searchFocused ? A.main : B.textFaint }} />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onFocus={() => setSearchFocused(true)}
            onBlur={() => setSearchFocused(false)}
            placeholder="Search documents or recipients…"
            className="flex-1 bg-transparent text-[13px] outline-none placeholder:text-[#b4b9c6]"
            style={{ color: B.text }}
          />
          {search && (
            <button
              onClick={() => setSearch('')}
              className="inline-flex items-center justify-center w-4 h-4 rounded cursor-pointer"
              aria-label="Clear search"
              style={{ color: B.textFade }}
            >
              <X size={11} weight="bold" />
            </button>
          )}
        </div>

        <FilterChip
          ref={statusBtnRef}
          label="Status"
          leadingIcon={<Funnel size={12} weight="bold" />}
          value={bucket === 'all' ? null : (STATUS_OPTIONS.find(o => o.value === bucket)?.label ?? null)}
          onClick={() => setStatusOpen(true)}
          onClear={bucket !== 'all' ? () => setBucket('all') : undefined}
        />
        <Popover open={statusOpen} onClose={() => setStatusOpen(false)} anchorRef={statusBtnRef} width={220}>
          <div className="py-1">
            {STATUS_OPTIONS.map((opt, i) => {
              const isFirstDemoted = opt.demoted && !STATUS_OPTIONS[i - 1]?.demoted;
              const c = opt.value === 'all' ? counts.all : counts[opt.value];
              const isActive = opt.value === bucket;
              return (
                <div key={opt.value}>
                  {isFirstDemoted && (
                    <div aria-hidden style={{ height: 1, background: B.sand, margin: '4px 8px' }} />
                  )}
                  <button
                    onClick={() => { setBucket(opt.value); setStatusOpen(false); }}
                    className="w-full flex items-center justify-between gap-2 px-3 py-2 text-[13px] font-semibold cursor-pointer transition-colors text-left"
                    style={{
                      color: isActive ? A.text : (opt.demoted ? B.textFade : B.textMid),
                    }}
                    onMouseEnter={(e) => (e.currentTarget.style.background = 'rgba(0,0,0,0.04)')}
                    onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
                  >
                    <span className="flex items-center gap-2">
                      {opt.label}
                      {countsLoaded && (c ?? 0) > 0 && (
                        <span
                          className="text-[11px] font-bold tabular-nums px-1.5 py-0.5 rounded-md"
                          style={{
                            background: isActive ? A.soft : B.warm,
                            color: isActive ? A.text : B.textFade,
                          }}
                        >
                          {c}
                        </span>
                      )}
                    </span>
                    {isActive && <Check size={12} weight="bold" style={{ color: A.main }} />}
                  </button>
                </div>
              );
            })}
          </div>
        </Popover>

        <FilterChip
          ref={dateBtnRef}
          label="Date"
          leadingIcon={<Calendar size={12} weight="bold" />}
          value={dateChipValue()}
          onClick={() => setDateOpen(true)}
          onClear={dateFilterActive ? () => setDateRange('all') : undefined}
        />
        <Popover open={dateOpen} onClose={() => setDateOpen(false)} anchorRef={dateBtnRef} width={200}>
          <div className="py-1">
            {DATE_OPTIONS.map(opt => (
              <button
                key={opt.value}
                onClick={() => { setDateRange(opt.value); setDateOpen(false); }}
                className="w-full flex items-center justify-between gap-2 px-3 py-2 text-[13px] font-semibold cursor-pointer transition-colors text-left"
                style={{ color: opt.value === dateRange ? A.text : B.textMid }}
                onMouseEnter={(e) => (e.currentTarget.style.background = 'rgba(0,0,0,0.04)')}
                onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
              >
                {opt.label}
                {opt.value === dateRange && <Check size={12} weight="bold" style={{ color: A.main }} />}
              </button>
            ))}
          </div>
        </Popover>

        {anyInlineFilterActive && (
          <button
            onClick={clearInlineFilters}
            className="text-[12.5px] font-semibold cursor-pointer transition-colors px-2 h-9 rounded-lg"
            style={{ color: B.textFade }}
            onMouseEnter={(e) => (e.currentTarget.style.color = B.text)}
            onMouseLeave={(e) => (e.currentTarget.style.color = B.textFade)}
          >
            Clear
          </button>
        )}

        <div className="flex-1" />

        <div
          className="inline-flex items-center rounded-xl"
          style={{ background: B.warm, border: `1px solid ${B.border}`, height: 36, padding: 3 }}
        >
          {(['comfortable', 'compact'] as DensityMode[]).map(d => {
            const active = density === d;
            return (
              <button
                key={d}
                onClick={() => setDensity(d)}
                title={`${d.charAt(0).toUpperCase() + d.slice(1)} density`}
                className="px-2.5 h-full rounded-lg text-[11.5px] font-bold cursor-pointer transition-all capitalize"
                style={{
                  background: active ? '#fff' : 'transparent',
                  color: active ? A.text : B.textFade,
                  boxShadow: active ? '0 1px 2px rgba(0,0,0,0.06)' : 'none',
                }}
              >
                {d}
              </button>
            );
          })}
        </div>
      </div>

      {/* Bulk action bar */}
      {selectedIds.size > 0 && (
        <div
          className="flex items-center justify-between gap-3 px-4 py-2.5 rounded-xl"
          style={{ background: A.soft, border: `1px solid ${A.med}` }}
        >
          <div className="flex items-center gap-2 text-[13px] font-semibold" style={{ color: A.main }}>
            <CheckSquare size={14} weight="bold" />
            {selectedIds.size} selected
          </div>
          <div className="flex items-center gap-2">
            {allSelectedDeleted ? (
              <>
                <Button onClick={handleBulkRestore} disabled={bulkBusy} variant="secondary" size="sm"
                  leadingIcon={<ArrowCounterClockwise size={13} weight="bold" />}>Restore</Button>
                <Button onClick={() => setConfirmBulkHardDelete(true)} disabled={bulkBusy} variant="danger" size="sm"
                  leadingIcon={bulkBusy
                    ? <CircleNotch size={13} weight="bold" className="animate-spin" />
                    : <ShieldWarning size={13} weight="bold" />}>Erase permanently</Button>
              </>
            ) : (
              <Button onClick={handleBulkDelete} disabled={bulkBusy} variant="danger" size="sm"
                leadingIcon={bulkBusy
                  ? <CircleNotch size={13} weight="bold" className="animate-spin" />
                  : <Trash size={13} weight="bold" />}>Move to trash</Button>
            )}
            <button
              onClick={clearSelection}
              disabled={bulkBusy}
              title="Clear selection"
              className="p-1.5 rounded transition-colors"
              style={{ color: B.textMid, cursor: bulkBusy ? 'wait' : 'pointer' }}
            >
              <X size={14} weight="bold" />
            </button>
          </div>
        </div>
      )}

      {loading ? (
        <div className="flex items-center justify-center py-24">
          <CircleNotch size={24} weight="bold" className="animate-spin" style={{ color: A.main }} />
        </div>
      ) : filtered.length === 0 ? (
        envelopes.length === 0 ? (
          <EmptyState
            icon={<PencilLine size={28} weight="duotone" />}
            title="No documents yet"
            body="Upload a PDF, add recipients, and collect signatures."
            primary={
              <Button onClick={() => navigate('/finance/envelopes/new')} variant="primary" size="sm"
                leadingIcon={<PencilLine size={13} weight="bold" />}>Send for signature</Button>
            }
            secondary={
              <Button onClick={() => navigate('/finance/templates')} variant="secondary" size="sm"
                leadingIcon={<FileText size={13} weight="bold" />}>Use a template</Button>
            }
          />
        ) : (
          <EmptyState
            icon={<PencilLine size={28} weight="duotone" />}
            title="No documents match these filters"
            body="Try a different status or widen the date range."
            primary={anyInlineFilterActive ? (
              <Button onClick={clearInlineFilters} variant="secondary" size="sm">Clear filters</Button>
            ) : undefined}
          />
        )
      ) : (
        <>
          <div
            ref={setTableContainerRef}
            className="rounded-[10px] overflow-hidden"
            style={{ background: '#fff', border: `1px solid ${B.border}` }}
          >
            {/* Header row. min-w-0 + whitespace-nowrap + overflow-hidden +
                text-ellipsis keep header labels on a single line at every
                width — without this, narrow columns wrap "Document name"
                across two lines and crash visually into the next header. */}
            <div
              className={`grid items-center ${responsiveGapClass} text-[11px] font-bold uppercase tracking-wider`}
              style={{
                gridTemplateColumns: responsiveGrid,
                color: B.textMid,
                background: B.warmDeep,
                borderBottom: `1px solid ${B.sand}`,
                padding: '0 16px',
                height: 38,
              }}
              role="row"
            >
              <div className="flex items-center" role="columnheader">
                <SelectAllCheckbox
                  state={allVisibleSelected ? 'all' : someVisibleSelected ? 'some' : 'none'}
                  onClick={toggleSelectAllVisible}
                />
              </div>
              <div role="columnheader" className="min-w-0 whitespace-nowrap overflow-hidden text-ellipsis" title="Document">
                {stackedMode ? 'Document' : tableWidth < 580 ? 'Name' : 'Document name'}
              </div>
              {!stackedMode && (
                <>
                  <div role="columnheader" className="min-w-0 whitespace-nowrap overflow-hidden text-ellipsis">Status</div>
                  {responsiveCols.showRecipients && (
                    <div role="columnheader" className="min-w-0 whitespace-nowrap overflow-hidden text-ellipsis" title="Recipients">
                      {responsiveCols.recipientsCompact ? '#' : 'Recipients'}
                    </div>
                  )}
                  {responsiveCols.showActivity && (
                    <div role="columnheader" className="min-w-0 whitespace-nowrap overflow-hidden text-ellipsis" title="Last activity">
                      {tableWidth < 1000 ? 'Activity' : 'Last activity'}
                    </div>
                  )}
                  {responsiveCols.showDate && <div role="columnheader" className="min-w-0 whitespace-nowrap overflow-hidden text-ellipsis">Date</div>}
                </>
              )}
              <div role="columnheader" aria-label="Actions" />
            </div>

            {/* Body rows */}
            {pageRows.map((env, idx) => {
              const signers = env.sign_recipients?.filter(r => r.role !== 'cc') || [];
              const checked = selectedIds.has(env.id);
              const isLast = idx === pageRows.length - 1;
              // Stacked rows are taller — name on top, metadata strip below.
              const rowH = stackedMode ? (compact ? 60 : 72) : (compact ? 40 : 56);
              const activityDate = new Date(env.completed_at ?? env.created_at);
              return (
                <div
                  key={env.id}
                  role="row"
                  className={`grid items-center ${responsiveGapClass} cursor-pointer transition-colors duration-150`}
                  style={{
                    gridTemplateColumns: responsiveGrid,
                    padding: '0 16px',
                    height: rowH,
                    background: checked ? A.soft : '#fff',
                    borderBottom: isLast ? 'none' : `1px solid ${B.border}`,
                  }}
                  onMouseEnter={(e) => {
                    if (checked) return;
                    e.currentTarget.style.background = '#fafaf7';
                  }}
                  onMouseLeave={(e) => {
                    if (checked) return;
                    e.currentTarget.style.background = '#fff';
                  }}
                  onClick={() =>
                    env.status === 'draft'
                      ? navigate(`/finance/envelopes/${env.id}/prepare`)
                      : navigate(`/finance/envelopes/${env.id}`)
                  }
                >
                  {/* Checkbox */}
                  <div role="cell" className="flex items-center" onClick={(e) => e.stopPropagation()}>
                    <RowCheckbox
                      checked={checked}
                      onClick={() => toggleSelect(env.id)}
                    />
                  </div>

                  {stackedMode ? (
                    /* Stacked layout: name as the visual anchor on top, a
                       muted metadata strip beneath (status pill · recipients
                       · activity). At narrow widths this reads far better
                       than four parallel cells fighting for attention. */
                    <div role="cell" className="flex items-center gap-3 min-w-0">
                      {!compact && (
                        <div
                          className="w-8 h-8 rounded-lg flex items-center justify-center shrink-0"
                          style={{ background: A.soft, border: `1px solid ${A.med}` }}
                        >
                          <PencilLine size={15} weight="duotone" style={{ color: A.main }} />
                        </div>
                      )}
                      <div className="min-w-0 flex flex-col gap-0.5">
                        <span
                          className="text-[13px] font-semibold truncate"
                          style={{ color: B.text }}
                          title={env.title}
                        >
                          {env.title}
                        </span>
                        <div className="flex items-center gap-2 min-w-0 text-[11.5px]" style={{ color: B.textFade }}>
                          <StatusPill status={env.status} size="sm" />
                          {signers.length > 0 && (
                            <>
                              <span aria-hidden>·</span>
                              <span
                                className="truncate"
                                title={signers.map(r => r.name).join(', ')}
                              >
                                {signers.length} signer{signers.length !== 1 ? 's' : ''}
                              </span>
                            </>
                          )}
                          <span aria-hidden>·</span>
                          <span className="whitespace-nowrap">{relativeTime(activityDate)}</span>
                        </div>
                      </div>
                    </div>
                  ) : (
                    <>
                      {/* Name (icon in comfortable mode + title) */}
                      <div role="cell" className="flex items-center gap-3 min-w-0">
                        {!compact && (
                          <div
                            className="w-7 h-7 rounded-lg flex items-center justify-center shrink-0"
                            style={{ background: A.soft, border: `1px solid ${A.med}` }}
                          >
                            <PencilLine size={14} weight="duotone" style={{ color: A.main }} />
                          </div>
                        )}
                        <span
                          className="text-[13px] font-semibold truncate"
                          style={{ color: B.text }}
                          title={env.title}
                        >
                          {env.title}
                        </span>
                      </div>

                      {/* Status */}
                      <div role="cell"><StatusPill status={env.status} /></div>

                      {/* Recipients — full avatar stack on wide screens, a
                          count chip on medium-narrow, and dropped entirely
                          below 580px (the row click-through to the detail
                          page shows full recipient info anyway). */}
                      {responsiveCols.showRecipients && (
                        <div role="cell">
                          {signers.length === 0 ? (
                            <span className="text-[12px]" style={{ color: B.textFaint }}>—</span>
                          ) : responsiveCols.recipientsCompact ? (
                            <span
                              className="inline-flex items-center justify-center w-7 h-6 rounded-full text-[11px] font-semibold tabular-nums"
                              style={{ background: B.warm, border: `1px solid ${B.border}`, color: B.textMid }}
                              title={signers.map(r => r.name).join(', ')}
                            >
                              {signers.length}
                            </span>
                          ) : (
                            <RecipientAvatars recipients={signers} max={3} />
                          )}
                        </div>
                      )}

                      {/* Last activity — dropped below 720px */}
                      {responsiveCols.showActivity && (
                        <div role="cell" className="text-[12.5px]" style={{ color: B.textMid }}>
                          {relativeTime(activityDate)}
                        </div>
                      )}

                      {/* Date — dropped below 900px (still derivable from
                          Last activity for the common case). */}
                      {responsiveCols.showDate && (
                        <div role="cell" className="text-[12.5px] tabular-nums" style={{ color: B.textFade }}>
                          {format(new Date(env.created_at), 'MMM d, yyyy')}
                        </div>
                      )}
                    </>
                  )}

                  {/* Actions */}
                  <div role="cell" className="flex items-center justify-end" onClick={(e) => e.stopPropagation()}>
                    <KebabMenu actions={rowActions(env)} />
                  </div>
                </div>
              );
            })}
          </div>

          <div className="flex items-center justify-between gap-3 pt-2">
            <div className="flex items-center gap-2 text-[12px]" style={{ color: B.textFade }}>
              <select
                value={pageSize}
                onChange={(e) => { setPageSize(Number(e.target.value)); setPage(1); }}
                className="rounded-lg px-2 py-1 text-[12px] font-semibold outline-none cursor-pointer"
                style={{ background: B.warm, border: `1px solid ${B.border}`, color: B.textMid }}
              >
                {PAGE_SIZE_OPTIONS.map(n => <option key={n} value={n}>{n} / page</option>)}
              </select>
              <span>
                Showing {Math.min(filtered.length, (page - 1) * pageSize + 1)}–{Math.min(filtered.length, page * pageSize)} of {filtered.length}
              </span>
            </div>
            <div className="flex items-center gap-1">
              <button
                onClick={() => setPage(p => Math.max(1, p - 1))}
                disabled={page <= 1}
                className="inline-flex items-center justify-center w-8 h-8 rounded-lg cursor-pointer transition-colors disabled:opacity-30 disabled:cursor-not-allowed"
                style={{ color: B.textMid, background: 'transparent' }}
              >
                <CaretLeft size={14} weight="bold" />
              </button>
              <span className="text-[12.5px] font-semibold tabular-nums px-2" style={{ color: B.textMid }}>
                Page {page} of {totalPages}
              </span>
              <button
                onClick={() => setPage(p => Math.min(totalPages, p + 1))}
                disabled={page >= totalPages}
                className="inline-flex items-center justify-center w-8 h-8 rounded-lg cursor-pointer transition-colors disabled:opacity-30 disabled:cursor-not-allowed"
                style={{ color: B.textMid, background: 'transparent' }}
              >
                <CaretRight size={14} weight="bold" />
              </button>
            </div>
          </div>
        </>
      )}

      <ConfirmationModal
        open={!!confirm}
        title={
          confirm?.kind === 'void' ? 'Cancel this document?' :
          confirm?.kind === 'deleteDraft' ? 'Delete this draft?' :
          'Move to trash?'
        }
        body={
          confirm?.kind === 'void'
            ? <>All signing links for <strong>{confirm.env.title}</strong> will expire immediately. This cannot be undone.</>
          : confirm?.kind === 'deleteDraft'
            ? <>This will permanently delete <strong>{confirm?.env.title}</strong>. This cannot be undone.</>
          : <>Move <strong>{confirm?.env.title}</strong> to trash? You can restore it later from the Trash filter.</>
        }
        confirmLabel={
          confirm?.kind === 'void' ? 'Cancel document' :
          confirm?.kind === 'deleteDraft' ? 'Delete draft' :
          'Move to trash'
        }
        variant={confirm?.kind === 'deleteDraft' || confirm?.kind === 'void' ? 'danger' : 'warning'}
        loading={confirmBusy}
        onConfirm={runConfirm}
        onCancel={() => !confirmBusy && setConfirm(null)}
      />

      <ConfirmationModal
        open={confirmBulkHardDelete}
        title={`Permanently delete ${selectedIds.size}?`}
        body={
          <>This will erase {selectedIds.size} document{selectedIds.size !== 1 ? 's' : ''} and every related signature, recipient, and audit-log entry. <strong>This cannot be undone.</strong></>
        }
        confirmLabel="Erase permanently"
        variant="danger"
        loading={bulkBusy}
        onConfirm={handleBulkHardDelete}
        onCancel={() => !bulkBusy && setConfirmBulkHardDelete(false)}
      />
    </div>
  );
}

// ─── Table cell helpers ───────────────────────────────────────────────────────

interface SelectAllCheckboxProps {
  state: 'all' | 'some' | 'none';
  onClick: () => void;
}

function SelectAllCheckbox({ state, onClick }: SelectAllCheckboxProps) {
  const active = state !== 'none';
  return (
    <button
      onClick={onClick}
      role="checkbox"
      aria-checked={state === 'all' ? true : state === 'some' ? 'mixed' : false}
      title={state === 'all' ? 'Deselect all visible' : 'Select all visible'}
      aria-label={state === 'all' ? 'Deselect all visible' : 'Select all visible'}
      className="w-[16px] h-[16px] rounded-[4px] flex items-center justify-center shrink-0 transition-all"
      style={{
        background: state === 'all' ? A.main : state === 'some' ? A.med : '#fff',
        border: `1.5px solid ${active ? A.main : B.textFaint}`,
        boxShadow: active
          ? '0 1px 2px rgba(224,119,46,0.15)'
          : 'inset 0 1px 1px rgba(0,0,0,0.03)',
        cursor: 'pointer',
      }}
      onMouseEnter={(e) => {
        if (!active) {
          e.currentTarget.style.borderColor = A.main;
          e.currentTarget.style.background = A.soft;
        }
      }}
      onMouseLeave={(e) => {
        if (!active) {
          e.currentTarget.style.borderColor = B.textFaint;
          e.currentTarget.style.background = '#fff';
        }
      }}
    >
      {state === 'all' ? (
        <Check size={11} weight="bold" style={{ color: '#fff' }} />
      ) : state === 'some' ? (
        <span style={{ width: 7, height: 2, background: '#fff', borderRadius: 1 }} />
      ) : null}
    </button>
  );
}

interface RowCheckboxProps {
  checked: boolean;
  onClick: () => void;
}

function RowCheckbox({ checked, onClick }: RowCheckboxProps) {
  return (
    <button
      onClick={onClick}
      role="checkbox"
      aria-checked={checked}
      title={checked ? 'Deselect document' : 'Select document'}
      aria-label={checked ? 'Deselect document' : 'Select document'}
      className="w-[16px] h-[16px] rounded-[4px] flex items-center justify-center shrink-0 transition-all"
      style={{
        background: checked ? A.main : '#fff',
        border: `1.5px solid ${checked ? A.main : B.textFaint}`,
        boxShadow: checked
          ? '0 1px 2px rgba(224,119,46,0.15)'
          : 'inset 0 1px 1px rgba(0,0,0,0.03)',
        cursor: 'pointer',
      }}
      onMouseEnter={(e) => {
        if (!checked) {
          e.currentTarget.style.borderColor = A.main;
          e.currentTarget.style.background = A.soft;
        }
      }}
      onMouseLeave={(e) => {
        if (!checked) {
          e.currentTarget.style.borderColor = B.textFaint;
          e.currentTarget.style.background = '#fff';
        }
      }}
    >
      {checked && <Check size={11} weight="bold" style={{ color: '#fff' }} />}
    </button>
  );
}

interface Signer { id: string; name: string; email: string; status: string }

function RecipientAvatars({ recipients, max }: { recipients: Signer[]; max: number }) {
  const shown = recipients.slice(0, max);
  const overflow = recipients.length - shown.length;
  return (
    <div className="flex items-center">
      {shown.map((r, i) => (
        <div
          key={r.id}
          title={`${r.name || r.email} · ${r.status}`}
          className="w-[24px] h-[24px] rounded-full flex items-center justify-center text-[10px] font-semibold"
          style={{
            background: B.warmDeep,
            color: B.textMid,
            border: '1.5px solid #fff',
            marginLeft: i === 0 ? 0 : -6,
            zIndex: shown.length - i,
          }}
        >
          {initialsForName(r.name || r.email)}
        </div>
      ))}
      {overflow > 0 && (
        <div
          title={`+${overflow} more`}
          className="w-[24px] h-[24px] rounded-full flex items-center justify-center text-[10px] font-semibold"
          style={{
            background: B.sand,
            color: B.textFade,
            border: '1.5px solid #fff',
            marginLeft: -6,
          }}
        >
          +{overflow}
        </div>
      )}
    </div>
  );
}
