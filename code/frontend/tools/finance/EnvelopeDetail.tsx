import { useState, useEffect, useMemo } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import {
  ArrowLeft, CheckCircle, Clock, XCircle,
  DownloadSimple, Copy, CircleNotch, PencilLine, Eye, Trash,
  ShieldWarning, ArrowsClockwise, Bell, CaretRight, CaretDown,
  ShieldCheck, FileText,
} from '@phosphor-icons/react';
import { supabase } from '@/lib/supabase';
import { useAuth } from '@/context/AuthContext';
import { useOrg } from '@/context/OrgContext';
import { toast } from 'sonner';
import { format } from 'date-fns';
import { B, A, CARD_SHADOW } from '@/theme/hybrid';
import {
  Button, IconButton, StatusPill, KebabMenu, ConfirmationModal,
  type KebabAction,
} from './components/ui';
import { buildSignedPdfBytes, triggerPdfDownload } from './signedPdf';
import { hardDeleteEnvelope } from './lib/hardDeleteEnvelope';
import { buildSigningInviteHtml } from './lib/inviteHtml';
import { deriveInitials } from './lib/recipientFormat';

interface Envelope {
  id: string;
  title: string;
  message: string | null;
  status: string;
  created_at: string;
  completed_at: string | null;
  voided_at: string | null;
  signed_pdf_path: string | null;
  pdf_hash: string | null;
  invite_subject: string | null;
  completion_subject: string | null;
  body_text: string | null;
  user_id: string;
}

interface Recipient {
  id: string;
  name: string;
  email: string;
  role: string;
  status: string;
  token: string;
  signed_at: string | null;
  viewed_at: string | null;
  ip_address: string | null;
  // Populated by handleSendReminder when a reminder email succeeds. Drives
  // the "Reminded Xh ago" chip on the recipient row and the cooldown gate
  // on the Remind button.
  last_reminded_at: string | null;
  reminder_count: number;
}

interface AuditEntry {
  id: string;
  actor_email: string | null;
  action: string;
  metadata: Record<string, unknown> | null;
  ip_address: string | null;
  created_at: string;
}

// TODO(post-launch): activity-log entries currently display only the OneKit
// account email (actor_email). The pre-launch plan §2.4 recommends surfacing
// the delivery channel (Gmail address that actually sent the message, or
// "Resend fallback") as a secondary muted line for envelope_sent /
// reminder_sent rows. Requires capturing delivery_channel in metadata at
// send time; defer until after the launch deadline.
const ACTION_LABELS: Record<string, string> = {
  envelope_created: 'Document created',
  envelope_sent: 'Document sent',
  recipient_viewed: 'Recipient viewed document',
  recipient_signed: 'Recipient signed',
  recipient_declined: 'Recipient declined',
  envelope_completed: 'Document completed',
  envelope_voided: 'Document canceled',
  reminder_sent: 'Reminder sent',
};

// Reminders are gated to one per hour per recipient (soft block in the UI;
// server-side dedupe would be the harder guarantee but not required for v1).
const REMINDER_COOLDOWN_MS = 60 * 60 * 1000;

// "Reminded 2h ago" / "Reminded just now" — kept compact to fit on the
// recipient row alongside the status pill.
function relativeReminderLabel(iso: string | null): string | null {
  if (!iso) return null;
  const diff = Date.now() - new Date(iso).getTime();
  if (diff < 0) return 'just now';
  const minutes = Math.floor(diff / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

// Local alias so existing UI sites continue to read `recipientInitials(name)`.
const recipientInitials = deriveInitials;

export default function EnvelopeDetail() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { user } = useAuth();
  const { currentOrg } = useOrg();
  const [envelope, setEnvelope] = useState<Envelope | null>(null);
  const [recipients, setRecipients] = useState<Recipient[]>([]);
  const [audit, setAudit] = useState<AuditEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [auditRefreshing, setAuditRefreshing] = useState(false);

  // Confirmation flows — replaces the old toast-action helpers.
  const [confirmKind, setConfirmKind] = useState<'void' | 'softDelete' | 'hardDelete' | 'reminder' | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  // Tamper-evidence hash card is closed by default — auditor-grade detail.
  const [hashOpen, setHashOpen] = useState(false);

  // Reminder in-flight state and a ticking clock so the cooldown chip /
  // tooltip remain accurate without a full reload.
  const [reminding, setReminding] = useState(false);
  const [, setNowTick] = useState(0);
  useEffect(() => {
    // Drives "Reminded Xm ago" relabeling and cooldown expiry checks.
    const id = setInterval(() => setNowTick(t => t + 1), 60_000);
    return () => clearInterval(id);
  }, []);

  // Single source of truth for refreshing envelope + recipients + audit.
  // `silent` skips the page-level loading spinner so background polls and
  // the manual Refresh button don't flash the page out from under the user.
  async function loadData(opts: { silent?: boolean } = {}) {
    if (!id) return;
    if (!opts.silent) setLoading(true);
    setAuditRefreshing(true);
    try {
      const [envRes, recRes, auditRes] = await Promise.all([
        supabase.from('sign_envelopes').select('*').eq('id', id).single(),
        supabase.from('sign_recipients').select('*').eq('envelope_id', id).order('order_index'),
        supabase.from('sign_audit_log').select('*').eq('envelope_id', id).order('created_at', { ascending: true }),
      ]);
      setEnvelope(envRes.data as unknown as Envelope);
      setRecipients((recRes.data as unknown as Recipient[]) || []);
      setAudit((auditRes.data as unknown as AuditEntry[]) || []);
    } finally {
      setAuditRefreshing(false);
      if (!opts.silent) setLoading(false);
    }
  }

  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { loadData(); }, [id]);

  // Visibility-aware polling: while the envelope is mid-flight (status='sent')
  // and the tab is foregrounded, refresh every 20s so signer statuses and the
  // audit timeline update without the sender hitting Refresh manually. Pauses
  // when the tab is hidden to save bandwidth and audit-log churn.
  useEffect(() => {
    if (!id) return;
    if (!envelope || envelope.status !== 'sent') return;
    let intervalId: number | null = null;
    function start() {
      if (intervalId != null) return;
      intervalId = window.setInterval(() => { loadData({ silent: true }); }, 20_000);
    }
    function stop() {
      if (intervalId == null) return;
      clearInterval(intervalId);
      intervalId = null;
    }
    function onVisibilityChange() { document.hidden ? stop() : start(); }
    if (!document.hidden) start();
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => { stop(); document.removeEventListener('visibilitychange', onVisibilityChange); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, envelope?.status]);

  async function runConfirm() {
    if (!confirmKind || !envelope || !user || !id) return;
    if (confirmKind === 'reminder') {
      // Reminder confirmation routes to its own runner — different busy state
      // (setReminding) and different DB writes than the void/delete paths.
      await runSendReminders();
      return;
    }
    setConfirmBusy(true);
    try {
      if (confirmKind === 'void') {
        await supabase
          .from('sign_envelopes')
          .update({ status: 'voided', voided_at: new Date().toISOString() })
          .eq('id', id);
        await supabase.from('sign_audit_log').insert({
          envelope_id: id, org_id: currentOrg?.id, actor_email: user.email, action: 'envelope_voided',
        });
        toast.success('Document canceled');
        setConfirmKind(null);
        loadData();
      } else if (confirmKind === 'softDelete') {
        // Capture the status we're leaving behind so Trash restore can put
        // the document back where it came from (Completed stays Completed,
        // not turned into Cancelled). envelope.status is the live React
        // state — accurate at click time.
        const update: Record<string, unknown> = { status: 'deleted' };
        if (envelope.status && envelope.status !== 'deleted') {
          update.previous_status = envelope.status;
        }
        const { error } = await supabase
          .from('sign_envelopes')
          .update(update)
          .eq('id', id);
        if (error) throw error;
        await supabase.from('sign_audit_log').insert({
          envelope_id: id, org_id: currentOrg?.id, actor_email: user.email, action: 'envelope_deleted',
        });
        toast.success('Document moved to trash');
        navigate('/finance/documents');
      } else if (confirmKind === 'hardDelete') {
        await hardDeleteEnvelope(id);
        toast.success('Document permanently erased');
        navigate('/finance/documents');
      }
    } catch (err) {
      console.error(err);
      toast.error(err instanceof Error ? err.message : 'Action failed');
    } finally {
      setConfirmBusy(false);
    }
  }

  async function handleDownload() {
    if (!envelope || !id) return;
    const safeTitle = (envelope.title || 'document').replace(/[^a-z0-9]+/gi, '-').toLowerCase();
    const filename = `${safeTitle}-signed.pdf`;
    const dlToast = toast.loading('Preparing signed PDF…');
    try {
      if (envelope.signed_pdf_path) {
        const { data: blob, error: dlErr } = await supabase.storage
          .from('sign-documents')
          .download(envelope.signed_pdf_path);
        if (!dlErr && blob) {
          const bytes = new Uint8Array(await blob.arrayBuffer());
          triggerPdfDownload(bytes, filename);
          toast.dismiss(dlToast);
          toast.success('Signed PDF downloaded');
          return;
        }
      }
      const bytes = await buildSignedPdfBytes(id);
      triggerPdfDownload(bytes, filename);
      toast.dismiss(dlToast);
      toast.success('Signed PDF downloaded');
    } catch (err) {
      console.error('Signed PDF download failed:', err);
      toast.dismiss(dlToast);
      toast.error(err instanceof Error ? err.message : 'Could not generate signed PDF');
    }
  }

  function copySigningLink(token: string) {
    const supabaseUrl = import.meta.env.VITE_SUPABASE_URL as string;
    const signBase = (import.meta.env.VITE_SIGN_BASE_URL as string) || `${supabaseUrl}/functions/v1/sign`;
    const url = `${signBase}?token=${token}`;
    navigator.clipboard.writeText(url);
    toast.success('Signing link copied!');
  }

  // Reminders re-deliver the original signing invite (same token, same link)
  // to signers who have not yet signed or declined. Cooldown is enforced
  // client-side via the REMINDER_COOLDOWN_MS window; the audit log captures
  // each attempt so a stricter server-side guard can be added later.
  function tryHandleSendReminder() {
    if (!envelope || envelope.status !== 'sent') return;
    const pending = recipients.filter(r => r.role === 'signer' && r.status !== 'signed' && r.status !== 'declined');
    if (pending.length === 0) {
      toast.message('No one to remind', { description: 'Every signer has already signed or declined.' });
      return;
    }
    const earliest = pending
      .map(r => r.last_reminded_at ? new Date(r.last_reminded_at).getTime() : 0)
      .filter(t => t > 0)
      .sort((a, b) => b - a)[0];
    if (earliest && Date.now() - earliest < REMINDER_COOLDOWN_MS) {
      const minsLeft = Math.ceil((REMINDER_COOLDOWN_MS - (Date.now() - earliest)) / 60000);
      toast.warning(`Wait ${minsLeft}m before reminding again.`, {
        description: 'Reminders are limited to once per hour to avoid spamming recipients.',
      });
      return;
    }
    setConfirmKind('reminder');
  }

  async function runSendReminders() {
    if (!envelope || !user || !id) return;
    const pending = recipients.filter(r => r.role === 'signer' && r.status !== 'signed' && r.status !== 'declined');
    if (pending.length === 0) return;
    setReminding(true);
    try {
      // Sender display name — mirrors the resolution path used in
      // EnvelopePrepare so the reminder feels like a continuation of the
      // original invite rather than a different sender.
      const { data: profile } = await supabase
        .from('profiles')
        .select('full_name, display_name')
        .eq('id', user.id)
        .single();
      const senderName = (profile as { full_name?: string; display_name?: string } | null)?.full_name
        || (profile as { full_name?: string; display_name?: string } | null)?.display_name
        || user.email || 'Someone';

      const supabaseUrl = import.meta.env.VITE_SUPABASE_URL as string;
      const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY as string;
      const { data: { session } } = await supabase.auth.getSession();
      const accessToken = session?.access_token;
      const signBase = (import.meta.env.VITE_SIGN_BASE_URL as string) || `${supabaseUrl}/functions/v1/sign`;

      let success = 0;
      let fail = 0;
      const rememberedIds: string[] = [];
      for (const rec of pending) {
        const signingUrl = `${signBase}?token=${rec.token}`;
        const html = buildSigningInviteHtml({
          recipientName: rec.name,
          senderName,
          envelopeTitle: envelope.title,
          signingUrl,
          message: envelope.message,
          bodyText: envelope.body_text,
          mode: 'reminder',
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
              subject: `Reminder: Please sign "${envelope.title}"`,
              html,
              from_name: senderName,
              allow_fallback: true,
            }),
          });
          const json = (await res.json().catch(() => ({}))) as { error?: string };
          if (!res.ok || json.error) {
            fail++;
            console.error('[reminder] send failed', { recipient: rec.email, status: res.status, json });
          } else {
            success++;
            rememberedIds.push(rec.id);
            // Audit each successful reminder — best-effort, parallel-fire.
            supabase.from('sign_audit_log').insert({
              envelope_id: id,
              org_id: currentOrg?.id,
              actor_email: user.email,
              action: 'reminder_sent',
              metadata: {
                recipient_email: rec.email,
                recipient_name: rec.name,
                reminder_count: (rec.reminder_count ?? 0) + 1,
              },
            }).then(({ error }) => { if (error) console.warn('reminder audit insert failed:', error.message); });
          }
        } catch (err) {
          fail++;
          console.error('[reminder] network failure', err);
        }
      }

      if (rememberedIds.length > 0) {
        const nowIso = new Date().toISOString();
        // Bump each recipient individually so reminder_count tracks against
        // its own current value. Volume is small (a handful of pending
        // signers per envelope) so the N-query approach is fine for v1.
        // If the sign_polish migration hasn't been applied yet, the columns
        // don't exist in the schema cache; we swallow that one error class
        // and warn so reminders still send + the audit row is still written.
        let schemaCacheMiss = false;
        for (const rid of rememberedIds) {
          const target = recipients.find(r => r.id === rid);
          const { error: updErr } = await supabase
            .from('sign_recipients')
            .update({ last_reminded_at: nowIso, reminder_count: (target?.reminder_count ?? 0) + 1 })
            .eq('id', rid);
          if (updErr) {
            const m = updErr.message || '';
            if (m.includes('schema cache') || updErr.code === 'PGRST204') {
              schemaCacheMiss = true;
              break;
            }
            console.warn('[reminder] recipient update failed:', updErr);
          }
        }
        if (schemaCacheMiss) {
          console.warn('[sign_polish] schema cache missing last_reminded_at / reminder_count. Apply supabase/migrations/20260524000000_sign_polish.sql.');
          toast.warning(
            'Apply pending migration: 20260524000000_sign_polish.sql. Reminder cooldown won’t engage until the new sign_recipients columns exist.',
            { duration: 12000 },
          );
        }
      }

      if (success > 0 && fail === 0) {
        toast.success(success === 1 ? 'Reminded 1 signer.' : `Reminded ${success} signers.`);
      } else if (success > 0 && fail > 0) {
        toast.warning(`Reminded ${success}, ${fail} failed. Check the activity log for details.`);
      } else {
        toast.error('Reminders failed to send. Check that Gmail is connected and try again.');
      }
      // Pull the freshest state so the chips and cooldowns reflect what
      // actually persisted.
      await loadData({ silent: true });
    } finally {
      setReminding(false);
      setConfirmKind(null);
    }
  }

  // ── Derived view state ─────────────────────────────────────────────
  const signers = useMemo(() => recipients.filter(r => r.role !== 'cc'), [recipients]);
  const ccs = useMemo(() => recipients.filter(r => r.role === 'cc'), [recipients]);
  const signedCount = signers.filter(r => r.status === 'signed').length;
  const pendingSigners = signers.filter(r => r.status !== 'signed' && r.status !== 'declined');

  // Signers whose invite email failed to deliver at send time. The envelope is
  // still genuinely "Sent" (the signing links are live and copyable below), so
  // we keep the status but surface this so the sender isn't misled by a plain
  // "Sent" pill into thinking everyone got their email. Derived from the
  // `envelope_sent` audit rows, which carry `metadata.delivered === false` for
  // any recipient the mailer couldn't reach. A signer who has since viewed /
  // signed / declined clearly received their link (via copy-paste or a later
  // reminder), so they drop out of the warning.
  const undeliveredSigners = useMemo(() => {
    const failedEmails = new Set<string>();
    for (const a of audit) {
      if (a.action !== 'envelope_sent' || !a.metadata) continue;
      const meta = a.metadata as { delivered?: boolean; recipient_email?: unknown };
      if (meta.delivered === false && typeof meta.recipient_email === 'string') {
        failedEmails.add(meta.recipient_email.toLowerCase());
      }
    }
    if (failedEmails.size === 0) return [];
    return signers.filter(r =>
      r.role === 'signer' &&
      failedEmails.has(r.email.toLowerCase()) &&
      r.status !== 'signed' && r.status !== 'viewed' && r.status !== 'declined');
  }, [audit, signers]);
  const hasUndelivered = envelope?.status === 'sent' && undeliveredSigners.length > 0;

  // Earliest reminder timestamp across the pending signers — drives the
  // shared cooldown gate so the sender can't bulk-spam.
  const reminderCooldownRemainingMs = useMemo(() => {
    const last = pendingSigners
      .map(r => r.last_reminded_at ? new Date(r.last_reminded_at).getTime() : 0)
      .filter(t => t > 0)
      .sort((a, b) => b - a)[0];
    if (!last) return 0;
    return Math.max(0, REMINDER_COOLDOWN_MS - (Date.now() - last));
  }, [pendingSigners]);
  const reminderDisabled = reminding || pendingSigners.length === 0 || reminderCooldownRemainingMs > 0;
  const reminderTooltip = pendingSigners.length === 0
    ? 'Everyone has signed.'
    : reminderCooldownRemainingMs > 0
      ? `Wait ${Math.ceil(reminderCooldownRemainingMs / 60000)}m before reminding again`
      : `Send a reminder to ${pendingSigners.length} pending signer${pendingSigners.length !== 1 ? 's' : ''}`;

  if (loading) return (
    <div className="flex items-center justify-center py-24">
      <CircleNotch size={24} weight="bold" className="animate-spin" style={{ color: A.main }} />
    </div>
  );

  if (!envelope) return null;

  // ── Status banner config ───────────────────────────────────────────
  type BannerConfig = {
    icon: typeof CheckCircle;
    accent: string;
    bg: string;
    border: string;
    title: string;
    body: string;
    primary?: { label: string; icon: typeof CheckCircle; onClick: () => void };
    secondary?: { label: string; icon: typeof CheckCircle; onClick: () => void };
  };

  const banner: BannerConfig = (() => {
    if (envelope.status === 'completed') return {
      icon: CheckCircle,
      accent: '#10b981', bg: 'rgba(16,185,129,0.06)', border: 'rgba(16,185,129,0.22)',
      title: 'Completed',
      body: envelope.completed_at
        ? `Signed by all parties on ${format(new Date(envelope.completed_at), 'MMM d, yyyy')}`
        : 'Signed by all parties',
      primary: { label: 'Download signed PDF', icon: DownloadSimple, onClick: handleDownload },
    };
    if (envelope.status === 'voided') return {
      icon: XCircle,
      accent: '#a05050', bg: 'rgba(160,80,80,0.06)', border: 'rgba(160,80,80,0.22)',
      title: 'Voided',
      body: envelope.voided_at
        ? `Voided on ${format(new Date(envelope.voided_at), 'MMM d, yyyy')} · signing links no longer work`
        : 'Signing links have been revoked',
    };
    if (envelope.status === 'sent') {
      const waitingNames = pendingSigners.map(r => r.name.split(' ')[0]).slice(0, 2).join(' & ');
      return {
        icon: Clock,
        accent: A.main, bg: A.soft, border: A.med,
        title: pendingSigners.length === 0 ? 'Awaiting completion' : `Waiting on ${waitingNames}${pendingSigners.length > 2 ? ` +${pendingSigners.length - 2}` : ''}`,
        body: `${signedCount} of ${signers.length} signed`,
        primary: pendingSigners.length > 0 ? {
          label: `Remind ${pendingSigners.length} pending`,
          icon: Bell,
          onClick: tryHandleSendReminder,
        } : undefined,
        secondary: { label: 'Preview document', icon: Eye, onClick: () => navigate(`/finance/envelopes/${id}/prepare`) },
      };
    }
    if (envelope.status === 'draft') return {
      icon: PencilLine,
      accent: '#6b7fa8', bg: 'rgba(107,127,168,0.06)', border: 'rgba(107,127,168,0.22)',
      title: 'Draft',
      body: 'This document hasn\'t been sent yet — pick up where you left off.',
      primary: { label: 'Continue preparing', icon: CaretRight, onClick: () => navigate(`/finance/envelopes/${id}/prepare`) },
    };
    if (envelope.status === 'deleted') return {
      icon: Trash,
      accent: B.textFade, bg: B.warm, border: B.border,
      title: 'In trash',
      body: 'This document is in the trash. Restore it to make it active again.',
    };
    return {
      icon: PencilLine,
      accent: B.textFade, bg: B.warm, border: B.border,
      title: envelope.status,
      body: '',
    };
  })();

  // ── Kebab actions on the page header ───────────────────────────────
  const headerActions: KebabAction[] = [];
  if (envelope.status !== 'completed' && envelope.status !== 'deleted' && envelope.signed_pdf_path) {
    headerActions.push({
      label: 'Download signed PDF',
      icon: <DownloadSimple size={13} weight="bold" />,
      onClick: handleDownload,
    });
  }
  if (envelope.status === 'sent') {
    headerActions.push({
      label: pendingSigners.length === 0
        ? 'No one to remind'
        : reminderCooldownRemainingMs > 0
          ? `Reminder cooldown · ${Math.ceil(reminderCooldownRemainingMs / 60000)}m left`
          : `Remind ${pendingSigners.length} pending`,
      icon: <Bell size={13} weight="bold" />,
      onClick: tryHandleSendReminder,
      disabled: reminderDisabled,
    });
    headerActions.push({
      label: 'Cancel document',
      icon: <XCircle size={13} weight="bold" />,
      danger: true,
      divider: true,
      onClick: () => setConfirmKind('void'),
    });
  }
  if (envelope.status !== 'deleted') {
    headerActions.push({
      label: 'Move to trash',
      icon: <Trash size={13} weight="bold" />,
      danger: true,
      onClick: () => setConfirmKind('softDelete'),
    });
  }
  headerActions.push({
    label: 'Erase permanently',
    icon: <ShieldWarning size={13} weight="bold" />,
    danger: true,
    divider: true,
    onClick: () => setConfirmKind('hardDelete'),
  });

  const BannerIcon = banner.icon;

  return (
    <div
      className="absolute inset-0 overflow-y-auto px-9 py-8 scrollbar-none"
      style={{ animation: 'fadeUp 0.5s ease-out' }}
    >
      <div className="max-w-5xl mx-auto">
        {/* Back */}
        <button
          onClick={() => navigate('/finance/documents')}
          className="flex items-center gap-2 text-[13px] font-semibold cursor-pointer transition-colors w-fit mb-5"
          style={{ color: B.textFade }}
          onMouseEnter={(e) => (e.currentTarget.style.color = B.text)}
          onMouseLeave={(e) => (e.currentTarget.style.color = B.textFade)}
        >
          <ArrowLeft size={14} weight="bold" /> Back to Documents
        </button>

        {/* ── Page header (no inline actions — kebab carries them) ─── */}
        <div className="flex items-start justify-between gap-4 mb-5">
          <div className="flex items-center gap-3 min-w-0">
            <div
              className="w-11 h-11 rounded-xl flex items-center justify-center shrink-0"
              style={{ background: A.soft, border: `1px solid ${A.med}` }}
            >
              <PencilLine size={22} weight="duotone" style={{ color: A.main }} />
            </div>
            <div className="min-w-0">
              <h1 className="text-[22px] font-extrabold truncate" style={{ color: B.text, letterSpacing: '-0.02em' }}>
                {envelope.title}
              </h1>
              <div className="flex items-center gap-3 mt-1.5">
                <StatusPill status={envelope.status} />
                <span className="text-[12px]" style={{ color: B.textFade }}>
                  Created {format(new Date(envelope.created_at), 'MMM d, yyyy')}
                </span>
              </div>
            </div>
          </div>

          <div className="flex items-center gap-1 shrink-0">
            {/* Unified refresh — pulls envelope + recipients + audit in one
                go so signer statuses and the activity timeline always agree
                on the same point in time. */}
            <IconButton
              label="Refresh"
              variant="ghost"
              size="md"
              disabled={auditRefreshing}
              onClick={() => loadData({ silent: true })}
            >
              <ArrowsClockwise size={14} weight="bold" className={auditRefreshing ? 'animate-spin' : ''} />
            </IconButton>
            <KebabMenu actions={headerActions} size="md" />
          </div>
        </div>

        {/* ── Status banner ────────────────────────────────────────── */}
        <div
          className="rounded-2xl p-4 mb-6 flex items-center gap-4 flex-wrap"
          style={{ background: banner.bg, border: `1px solid ${banner.border}` }}
        >
          <div
            className="w-10 h-10 rounded-full flex items-center justify-center shrink-0"
            style={{ background: '#fff', border: `1px solid ${banner.border}` }}
          >
            <BannerIcon size={18} weight="bold" style={{ color: banner.accent }} />
          </div>
          <div className="flex-1 min-w-0">
            <div className="text-[14px] font-bold" style={{ color: B.text }}>{banner.title}</div>
            {banner.body && (
              <div className="text-[12.5px] mt-0.5" style={{ color: B.textSoft }}>{banner.body}</div>
            )}
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {banner.secondary && (
              <Button onClick={banner.secondary.onClick} variant="secondary" size="sm"
                leadingIcon={<banner.secondary.icon size={13} weight="bold" />}>
                {banner.secondary.label}
              </Button>
            )}
            {banner.primary && (
              <Button onClick={banner.primary.onClick} variant="primary" size="sm"
                leadingIcon={<banner.primary.icon size={13} weight="bold" />}>
                {banner.primary.label}
              </Button>
            )}
          </div>
        </div>

        {/* ── Delivery-failure notice ──────────────────────────────────
            The envelope is sent, but one or more invite emails bounced /
            couldn't be sent (e.g. Gmail not connected). Keep the document as
            "Sent" — the signing links are live — but tell the sender so the
            plain "Sent" pill doesn't read as "everyone got it". */}
        {hasUndelivered && (
          <div
            className="rounded-2xl p-4 mb-6 flex items-start gap-4"
            style={{ background: 'rgba(217,119,6,0.06)', border: '1px solid rgba(217,119,6,0.22)' }}
          >
            <div
              className="w-10 h-10 rounded-full flex items-center justify-center shrink-0"
              style={{ background: '#fff', border: '1px solid rgba(217,119,6,0.22)' }}
            >
              <ShieldWarning size={18} weight="bold" style={{ color: '#b45309' }} />
            </div>
            <div className="flex-1 min-w-0">
              <div className="text-[14px] font-bold" style={{ color: B.text }}>
                {undeliveredSigners.length} invite{undeliveredSigners.length !== 1 ? 's' : ''} couldn&rsquo;t be delivered
              </div>
              <div className="text-[12.5px] mt-0.5" style={{ color: B.textSoft }}>
                The document was sent and the signing links are live, but the email{undeliveredSigners.length !== 1 ? 's' : ''} to{' '}
                <span className="font-semibold" style={{ color: B.textMid }}>
                  {undeliveredSigners.map(r => r.name || r.email).join(', ')}
                </span>{' '}
                didn&rsquo;t go out. Connect Gmail from the sidebar and use Remind, or copy each signer&rsquo;s link below and share it directly.
              </div>
            </div>
          </div>
        )}

        {/* ── Two-column body: recipients (main) + audit (side) ────── */}
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
          <div className="lg:col-span-2 flex flex-col gap-5">
            {/* Signer stepper */}
            <div className="rounded-[18px] p-5"
              style={{ background: '#fff', border: `1px solid ${B.borderCard}`, boxShadow: CARD_SHADOW }}>
              <div className="flex items-center justify-between mb-4">
                <h2 className="text-[13px] font-bold" style={{ color: B.text }}>Signers</h2>
                {signers.length > 0 && (
                  <span className="text-[11.5px] font-bold tabular-nums" style={{ color: B.textFade }}>
                    {signedCount}/{signers.length} signed
                  </span>
                )}
              </div>

              {/* Horizontal stepper */}
              {signers.length > 0 && (
                <div className="flex items-center gap-1 overflow-x-auto pb-2 mb-3 scrollbar-none">
                  {signers.map((r, idx) => {
                    const isSigned = r.status === 'signed';
                    const isViewed = r.status === 'viewed';
                    const isDeclined = r.status === 'declined';
                    const ringColor = isSigned ? '#10b981'
                      : isDeclined ? '#a05050'
                      : isViewed ? '#6b7fa8'
                      : B.textFaint;
                    return (
                      <div key={r.id} className="flex items-center gap-1 shrink-0">
                        <div className="flex flex-col items-center gap-1.5 min-w-[64px]">
                          <div
                            className="w-9 h-9 rounded-full flex items-center justify-center text-[12px] font-bold"
                            style={{
                              background: '#fff',
                              border: `2px solid ${ringColor}`,
                              color: isSigned ? '#10b981' : B.text,
                              boxShadow: isSigned ? '0 2px 8px rgba(16,185,129,0.18)' : 'none',
                            }}
                            title={`${r.name} — ${r.status}`}
                          >
                            {isSigned ? <CheckCircle size={16} weight="fill" /> :
                             isDeclined ? <XCircle size={16} weight="fill" /> :
                             recipientInitials(r.name)}
                          </div>
                          <div className="text-[10.5px] font-semibold truncate max-w-[80px]" style={{ color: B.textMid }}>
                            {r.name.split(' ')[0]}
                          </div>
                        </div>
                        {idx < signers.length - 1 && (
                          <div className="w-6 h-px shrink-0" style={{ background: B.border }} />
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Per-recipient list */}
              <div className="space-y-0">
                {recipients.map((r, idx) => {
                  const isCc = r.role === 'cc';
                  const StatusIcon = isCc ? Copy
                    : r.status === 'signed'   ? CheckCircle
                    : r.status === 'viewed'   ? Eye
                    : r.status === 'declined' ? XCircle
                    : Clock;
                  return (
                    <div
                      key={r.id}
                      className="flex items-center gap-3 py-3"
                      style={{
                        borderBottom: idx < recipients.length - 1 ? `1px solid ${B.border}` : 'none',
                      }}
                    >
                      <div className="p-1.5 rounded-lg" style={{ background: B.warm }}>
                        <StatusIcon size={14} weight="bold" style={{ color: B.textMid }} />
                      </div>
                      <div className="flex-1 min-w-0">
                        <p className="text-[13px] font-semibold truncate" style={{ color: B.text }}>{r.name}</p>
                        <p className="text-[12px] truncate" style={{ color: B.textFade }}>{r.email}</p>
                        {!isCc && r.signed_at && (
                          <p className="text-[11px] mt-0.5" style={{ color: B.textSoft }}>
                            Signed {format(new Date(r.signed_at), 'MMM d, h:mm a')}
                          </p>
                        )}
                        {!isCc && r.viewed_at && !r.signed_at && (
                          <p className="text-[11px] mt-0.5" style={{ color: B.textSoft }}>
                            Viewed {format(new Date(r.viewed_at), 'MMM d, h:mm a')}
                          </p>
                        )}
                        {isCc && (
                          <p className="text-[11px] mt-0.5" style={{ color: B.textSoft }}>
                            {envelope.status === 'completed'
                              ? 'Sent signed copy on completion'
                              : 'Will receive signed copy on completion'}
                          </p>
                        )}
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        {/* Reminded-ago chip only shows on pending signers — once
                            they sign or decline it's no longer relevant. */}
                        {!isCc && r.last_reminded_at && r.status !== 'signed' && r.status !== 'declined' && (
                          <span
                            className="text-[10.5px] font-semibold px-2 py-1 rounded-md flex items-center gap-1"
                            style={{ background: B.warm, color: B.textMid, border: `1px solid ${B.border}` }}
                            title={`Reminder sent ${format(new Date(r.last_reminded_at), 'MMM d, h:mm a')}${r.reminder_count > 1 ? ` · ${r.reminder_count} reminders total` : ''}`}
                          >
                            <Bell size={10} weight="bold" />
                            Reminded {relativeReminderLabel(r.last_reminded_at)}
                          </span>
                        )}
                        {isCc ? (
                          <span
                            className="text-[10px] font-bold uppercase tracking-wider px-2 py-1 rounded-md"
                            style={{ background: B.warm, color: B.textMid, border: `1px solid ${B.border}` }}
                          >
                            CC
                          </span>
                        ) : (
                          <StatusPill kind="recipient" status={r.status} size="sm" />
                        )}
                        {r.role === 'signer' && envelope.status === 'sent' && (
                          <IconButton label="Copy signing link" variant="ghost" size="sm"
                            onClick={() => copySigningLink(r.token)}>
                            <Copy size={13} weight="bold" />
                          </IconButton>
                        )}
                      </div>
                    </div>
                  );
                })}
                {recipients.length === 0 && (
                  <p className="text-[12.5px]" style={{ color: B.textFade }}>No recipients yet.</p>
                )}
              </div>

              {ccs.length > 0 && envelope.status === 'sent' && (
                <p className="text-[11.5px] mt-3" style={{ color: B.textFade }}>
                  {ccs.length} CC recipient{ccs.length !== 1 ? 's' : ''} will receive the signed copy automatically.
                </p>
              )}
            </div>

            {/* Tamper-evidence (collapsible) */}
            {envelope.pdf_hash && (
              <div className="rounded-[18px]"
                style={{ background: '#fff', border: `1px solid ${B.borderCard}`, boxShadow: CARD_SHADOW }}>
                <button
                  onClick={() => setHashOpen(v => !v)}
                  className="w-full flex items-center gap-3 p-4 cursor-pointer text-left"
                >
                  <div className="w-8 h-8 rounded-lg flex items-center justify-center"
                    style={{ background: 'rgba(16,185,129,0.10)' }}>
                    <ShieldCheck size={16} weight="bold" style={{ color: '#10b981' }} />
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="text-[13px] font-bold" style={{ color: B.text }}>Tamper-evidence verified</div>
                    <div className="text-[11.5px]" style={{ color: B.textFade }}>
                      Signed PDF hash recorded for auditors
                    </div>
                  </div>
                  <CaretDown size={14} weight="bold"
                    style={{ color: B.textFade, transform: hashOpen ? 'rotate(180deg)' : 'none', transition: 'transform 0.18s' }} />
                </button>
                {hashOpen && (
                  <div className="px-4 pb-4">
                    <p className="text-[11.5px] mb-1.5" style={{ color: B.textFade }}>SHA-256 of the final signed PDF:</p>
                    <code className="text-[11px] break-all rounded-lg px-3 py-2 block font-mono"
                      style={{ color: B.textMid, background: B.warm }}>{envelope.pdf_hash}</code>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Audit log column */}
          <div>
            <div className="rounded-[18px] p-5"
              style={{ background: '#fff', border: `1px solid ${B.borderCard}`, boxShadow: CARD_SHADOW }}>
              <div className="flex items-center justify-between mb-4">
                <h2 className="text-[13px] font-bold" style={{ color: B.text }}>Activity</h2>
                {auditRefreshing && (
                  <span className="text-[11px] flex items-center gap-1.5" style={{ color: B.textFade }}>
                    <CircleNotch size={11} weight="bold" className="animate-spin" />
                    Updating
                  </span>
                )}
              </div>
              {audit.length === 0 ? (
                <div className="flex flex-col items-center gap-2 py-6 text-center">
                  <FileText size={20} weight="duotone" style={{ color: B.textFaint }} />
                  <p className="text-[12px]" style={{ color: B.textFade }}>No activity yet.</p>
                </div>
              ) : (
                <div className="space-y-0">
                  {audit.map((entry, idx) => (
                    <div key={entry.id} className="flex gap-3 pb-4 relative">
                      {idx < audit.length - 1 && (
                        <div className="absolute left-[7px] top-5 bottom-0 w-px" style={{ background: B.border }} />
                      )}
                      <div className="w-3.5 h-3.5 rounded-full shrink-0 mt-0.5"
                        style={{ background: A.soft, border: `1px solid ${A.med}` }} />
                      <div className="flex-1 min-w-0">
                        <p className="text-[12px] font-semibold" style={{ color: B.text }}>
                          {ACTION_LABELS[entry.action] ?? entry.action}
                        </p>
                        {entry.actor_email && (
                          <p className="text-[11px] truncate" style={{ color: B.textFade }}>{entry.actor_email}</p>
                        )}
                        {entry.ip_address && (
                          <p className="text-[11px]" style={{ color: B.textFade }}>IP: {entry.ip_address}</p>
                        )}
                        <p className="text-[11px] mt-0.5" style={{ color: B.textFaint }}>
                          {format(new Date(entry.created_at), 'MMM d, h:mm:ss a')}
                        </p>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      <ConfirmationModal
        open={!!confirmKind}
        title={
          confirmKind === 'void' ? 'Cancel this document?' :
          confirmKind === 'hardDelete' ? 'Permanently erase this document?' :
          confirmKind === 'reminder' ? `Send reminder to ${pendingSigners.length} signer${pendingSigners.length !== 1 ? 's' : ''}?` :
          'Move to trash?'
        }
        body={
          confirmKind === 'void'
            ? <>All signing links will expire immediately and signers won't be able to complete it. This cannot be undone.</>
          : confirmKind === 'hardDelete'
            ? <>This will erase the document and every related signature, recipient, and audit-log entry. <strong>This cannot be undone.</strong></>
          : confirmKind === 'reminder'
            ? <>We&rsquo;ll email <strong>{pendingSigners.map(r => r.name).join(', ')}</strong> with the same signing link they received originally, with a &ldquo;Reminder&rdquo; subject. Reminders are limited to once per hour per envelope.</>
          : <>Move <strong>{envelope.title}</strong> to trash? You can restore it later from the Trash filter.</>
        }
        confirmLabel={
          confirmKind === 'void' ? 'Cancel document' :
          confirmKind === 'hardDelete' ? 'Erase permanently' :
          confirmKind === 'reminder' ? 'Send reminder' :
          'Move to trash'
        }
        variant={confirmKind === 'softDelete' || confirmKind === 'reminder' ? 'warning' : 'danger'}
        loading={confirmBusy || (confirmKind === 'reminder' && reminding)}
        onConfirm={runConfirm}
        onCancel={() => !confirmBusy && !reminding && setConfirmKind(null)}
      />
    </div>
  );
}
