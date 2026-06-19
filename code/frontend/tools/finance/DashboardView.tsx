import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  PencilLine, FileText, ArrowRight, Plus, CaretRight,
  Clock, CheckCircle, XCircle, FilePdf, EnvelopeSimple, ChartBar,
} from '@phosphor-icons/react';
import { relativeTime } from './lib/relativeTime';
import { supabase } from '@/lib/supabase';
import { useAuth } from '@/context/AuthContext';
import { useOrg } from '@/context/OrgContext';
import { B, A, CARD_SHADOW, CARD_SHADOW_HOVER } from '@/theme/hybrid';
import { StatusPill } from './components/ui';
import { GetStartedBand, type GetStartedStep } from './components/GetStartedBand';
import { useGmailConnection } from './hooks/useGmailConnection';
import { getCustomTemplates } from './templates';

interface Envelope {
  id: string;
  title: string;
  status: string;
  created_at: string;
  completed_at: string | null;
}

type StatusKey = 'draft' | 'sent' | 'completed' | 'voided';

const STATUS_OVERVIEW: { key: StatusKey; label: string; icon: typeof Clock; accent: string }[] = [
  { key: 'draft',     label: 'Drafts',      icon: PencilLine,  accent: '#6b7fa8' },
  { key: 'sent',      label: 'In progress', icon: Clock,       accent: A.main   },
  { key: 'completed', label: 'Completed',   icon: CheckCircle, accent: '#10b981' },
  { key: 'voided',    label: 'Canceled',    icon: XCircle,     accent: '#a05050' },
];

export default function DashboardView() {
  const navigate = useNavigate();
  const { user } = useAuth();
  const { currentOrg } = useOrg();
  const { connected, connect, loading: gmailLoading } = useGmailConnection(user?.id ?? null);
  const [envelopes, setEnvelopes] = useState<Envelope[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!user || !currentOrg) return;
    (async () => {
      setLoading(true);
      const { data } = await supabase
        .from('sign_envelopes')
        .select('id, title, status, created_at, completed_at')
        .eq('org_id', currentOrg.id)
        .neq('status', 'deleted')
        .order('created_at', { ascending: false })
        .limit(50);
      setEnvelopes((data as Envelope[]) || []);
      setLoading(false);
    })();
  }, [user, currentOrg]);

  const counts: Record<StatusKey, number> = useMemo(() => {
    const c: Record<StatusKey, number> = { draft: 0, sent: 0, completed: 0, voided: 0 };
    for (const e of envelopes) {
      if (e.status in c) c[e.status as StatusKey]++;
    }
    return c;
  }, [envelopes]);

  const recent = envelopes.slice(0, 5);

  const hasSentEnvelope = envelopes.some(e => e.status !== 'draft');
  const hasCustomTemplate = getCustomTemplates().length > 0;

  const firstName = (() => {
    const meta = (user as { user_metadata?: { full_name?: string; name?: string } } | null)
      ?.user_metadata;
    if (meta?.full_name) return meta.full_name.split(' ')[0];
    if (meta?.name) return meta.name.split(' ')[0];
    const local = user?.email?.split('@')[0] ?? '';
    if (!local) return 'there';
    return local.charAt(0).toUpperCase() + local.slice(1);
  })();

  const greeting = (() => {
    const hr = new Date().getHours();
    if (hr < 5)  return 'Working late';
    if (hr < 12) return 'Good morning';
    if (hr < 18) return 'Good afternoon';
    return 'Good evening';
  })();

  const steps: GetStartedStep[] = [
    { key: 'gmail',    label: 'Connect Gmail',           done: connected,         onClick: () => { if (!connected) connect(); } },
    { key: 'envelope', label: 'Send your first document', done: hasSentEnvelope,  onClick: () => navigate('/finance/envelopes/new') },
    { key: 'template', label: 'Save your first template', done: hasCustomTemplate, onClick: () => {
        navigate('/finance/templates');
        setTimeout(() => window.dispatchEvent(new CustomEvent('esig:create-template')), 0);
      } },
  ];

  function gotoStatus(status: StatusKey) {
    navigate(`/finance/documents?status=${status}`);
  }

  return (
    <div className="mx-auto px-9 py-7 flex flex-col gap-6" style={{ maxWidth: 1120 }}>
      <GetStartedBand steps={steps} loading={loading || gmailLoading} />

      {/* Welcome */}
      <div className="flex flex-col gap-1.5" style={{ animation: 'fadeUp 0.3s ease-out' }}>
        <span className="text-[11.5px] font-bold uppercase tracking-wider" style={{ color: B.textFade }}>
          {greeting}
        </span>
        <h1 className="text-[30px] font-extrabold leading-tight" style={{ color: B.text, letterSpacing: '-0.03em' }}>
          Welcome back, {firstName}
        </h1>
        <p className="text-[13.5px]" style={{ color: B.textSoft }}>
          Send a document for signing, or pick up where you left off.
        </p>
      </div>

      {/* Start cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <StartCard
          icon={EnvelopeSimple}
          label="Create new document"
          body="Upload a PDF, add signers, and place fields."
          onClick={() => navigate('/finance/envelopes/new')}
          variant="primary"
        />
        <StartCard
          icon={FileText}
          label="Use a template"
          body="Start from an NDA, invoice, lease, and more."
          onClick={() => navigate('/finance/templates')}
          variant="secondary"
        />
      </div>

      {/* Overview */}
      <div className="flex flex-col gap-3">
        <div className="flex items-center gap-2">
          <ChartBar size={13} weight="bold" style={{ color: B.textFade }} />
          <span className="text-[11px] font-bold uppercase tracking-wider" style={{ color: B.textFade }}>
            Overview
          </span>
        </div>
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          {STATUS_OVERVIEW.map((s) => {
            const Icon = s.icon;
            return (
              <button
                key={s.key}
                onClick={() => gotoStatus(s.key)}
                className="rounded-2xl p-4 flex flex-col gap-1.5 cursor-pointer transition-all duration-200 text-left group"
                style={{ background: '#fff', border: `1px solid ${B.borderCard}`, boxShadow: CARD_SHADOW }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.boxShadow = CARD_SHADOW_HOVER;
                  e.currentTarget.style.transform = 'translateY(-2px)';
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.boxShadow = CARD_SHADOW;
                  e.currentTarget.style.transform = 'translateY(0)';
                }}
              >
                <div className="flex items-center justify-between">
                  <div
                    className="w-8 h-8 rounded-lg flex items-center justify-center"
                    style={{
                      background: `${s.accent}14`,
                      color: s.accent,
                      border: `1px solid ${s.accent}28`,
                    }}
                  >
                    <Icon size={15} weight="bold" />
                  </div>
                  <ArrowRight size={13} weight="bold" style={{ color: B.textFaint }} />
                </div>
                <div className="text-[12.5px] font-semibold" style={{ color: B.textMid }}>{s.label}</div>
                <div className="text-[26px] font-extrabold leading-none tabular-nums" style={{ color: B.text, letterSpacing: '-0.02em' }}>
                  {loading ? '—' : counts[s.key]}
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* Recent activity */}
      <div className="flex flex-col gap-3">
        <div className="flex items-center justify-between">
          <span className="text-[11px] font-bold uppercase tracking-wider" style={{ color: B.textFade }}>
            Recent activity
          </span>
          <button
            onClick={() => navigate('/finance/documents')}
            className="inline-flex items-center gap-1 text-[12px] font-semibold cursor-pointer transition-colors"
            style={{ color: A.text, background: 'transparent', border: 'none' }}
            onMouseEnter={(e) => (e.currentTarget.style.color = A.main)}
            onMouseLeave={(e) => (e.currentTarget.style.color = A.text)}
          >
            View all <CaretRight size={11} weight="bold" />
          </button>
        </div>
        <div
          className="rounded-[10px] overflow-hidden"
          style={{ background: '#fff', border: `1px solid ${B.border}` }}
        >
          {loading ? (
            <div className="px-5 py-8 text-center text-[13px]" style={{ color: B.textFade }}>
              Loading…
            </div>
          ) : recent.length === 0 ? (
            <div className="px-5 py-10 flex flex-col items-center gap-3 text-center">
              <div
                className="w-12 h-12 rounded-xl flex items-center justify-center"
                style={{ background: A.soft, border: `1px solid ${A.med}`, color: A.main }}
              >
                <FilePdf size={20} weight="duotone" />
              </div>
              <div className="text-[14px] font-bold" style={{ color: B.text }}>No documents yet</div>
              <div className="text-[12.5px]" style={{ color: B.textFade }}>
                Send your first document and it'll show up here.
              </div>
            </div>
          ) : recent.map((env, i) => {
            const isLast = i === recent.length - 1;
            const activityDate = new Date(env.completed_at ?? env.created_at);
            return (
              <div
                key={env.id}
                role="row"
                onClick={() => env.status === 'draft'
                  ? navigate(`/finance/envelopes/${env.id}/prepare`)
                  : navigate(`/finance/envelopes/${env.id}`)}
                className="grid items-center gap-3 cursor-pointer transition-colors duration-150"
                style={{
                  gridTemplateColumns: 'minmax(0,1fr) 110px 130px',
                  padding: '0 16px',
                  height: 48,
                  background: '#fff',
                  borderBottom: isLast ? 'none' : `1px solid ${B.border}`,
                }}
                onMouseEnter={(e) => { e.currentTarget.style.background = '#fafaf7'; }}
                onMouseLeave={(e) => { e.currentTarget.style.background = '#fff'; }}
              >
                {/* Name */}
                <div role="cell" className="flex items-center gap-3 min-w-0">
                  <div
                    className="w-7 h-7 rounded-lg flex items-center justify-center shrink-0"
                    style={{ background: A.soft, border: `1px solid ${A.med}` }}
                  >
                    <PencilLine size={14} weight="duotone" style={{ color: A.main }} />
                  </div>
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

                {/* Last activity */}
                <div role="cell" className="text-[12.5px]" style={{ color: B.textMid }}>
                  {relativeTime(activityDate)}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

interface StartCardProps {
  icon: typeof EnvelopeSimple;
  label: string;
  body: string;
  onClick: () => void;
  variant: 'primary' | 'secondary';
}

function StartCard({ icon: Icon, label, body, onClick, variant }: StartCardProps) {
  const isPrimary = variant === 'primary';
  return (
    <button
      onClick={onClick}
      className="rounded-2xl p-4 flex items-center gap-3.5 cursor-pointer transition-all duration-200 group text-left"
      style={{
        background: isPrimary ? A.gradient : '#fff',
        border: isPrimary ? '1px solid transparent' : `1px solid ${B.borderCard}`,
        boxShadow: isPrimary ? '0 8px 28px rgba(224,119,46,0.22)' : CARD_SHADOW,
        color: isPrimary ? '#fff' : B.text,
      }}
      onMouseEnter={(e) => {
        e.currentTarget.style.transform = 'translateY(-2px)';
        if (!isPrimary) e.currentTarget.style.boxShadow = CARD_SHADOW_HOVER;
      }}
      onMouseLeave={(e) => {
        e.currentTarget.style.transform = 'translateY(0)';
        if (!isPrimary) e.currentTarget.style.boxShadow = CARD_SHADOW;
      }}
    >
      <div
        className="w-10 h-10 rounded-xl flex items-center justify-center shrink-0"
        style={{
          background: isPrimary ? 'rgba(255,255,255,0.18)' : A.soft,
          color: isPrimary ? '#fff' : A.main,
          border: isPrimary ? '1px solid rgba(255,255,255,0.22)' : `1px solid ${A.med}`,
        }}
      >
        <Icon size={18} weight={isPrimary ? 'fill' : 'duotone'} />
      </div>
      <div className="flex-1 min-w-0">
        <div className="text-[14px] font-extrabold leading-tight" style={{ color: isPrimary ? '#fff' : B.text }}>
          {label}
        </div>
        <div className="text-[12px] mt-0.5" style={{ color: isPrimary ? 'rgba(255,255,255,0.85)' : B.textFade }}>
          {body}
        </div>
      </div>
      <div
        className="inline-flex items-center justify-center w-7 h-7 rounded-lg shrink-0"
        style={{
          background: isPrimary ? 'rgba(255,255,255,0.18)' : B.warm,
          color: isPrimary ? '#fff' : B.textMid,
        }}
      >
        {isPrimary ? <Plus size={14} weight="bold" /> : <ArrowRight size={13} weight="bold" />}
      </div>
    </button>
  );
}
