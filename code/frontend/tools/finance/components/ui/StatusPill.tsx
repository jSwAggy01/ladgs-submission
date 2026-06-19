// Soft-tinted status badge: the entire pill carries the status color via a
// subtle background + matching text color, no separate dot. Color = status
// state is the only visual semantic in a row (recipient avatars are
// intentionally neutral), so the eye lands on status first.
export type EnvelopeStatusKey = 'draft' | 'sent' | 'completed' | 'voided' | 'deleted';
export type RecipientStatusKey = 'pending' | 'viewed' | 'signed' | 'declined';

interface PillTone {
  label: string;
  bg: string;
  fg: string;
}

const ENVELOPE_STATUS: Record<EnvelopeStatusKey, PillTone> = {
  draft:     { label: 'Draft',     bg: '#e7eaef', fg: '#475569' }, // slate
  sent:      { label: 'Sent',      bg: '#dde6f3', fg: '#3b5a8a' }, // blue-slate
  completed: { label: 'Completed', bg: '#dceae0', fg: '#326e4a' }, // sage
  voided:    { label: 'Canceled',  bg: '#f1dcdd', fg: '#8b3a45' }, // clay (US spelling — single 'l')
  deleted:   { label: 'Trash',     bg: '#ece8e1', fg: '#75716c' }, // warm gray
};

const RECIPIENT_STATUS: Record<RecipientStatusKey, PillTone> = {
  pending:  { label: 'Pending',  bg: '#ece8e1', fg: '#75716c' }, // warm gray
  viewed:   { label: 'Viewed',   bg: '#dde6f3', fg: '#3b5a8a' }, // blue-slate
  signed:   { label: 'Signed',   bg: '#dceae0', fg: '#326e4a' }, // sage
  declined: { label: 'Declined', bg: '#f1dcdd', fg: '#8b3a45' }, // clay
};

interface StatusPillProps {
  kind?: 'envelope' | 'recipient';
  status: string;
  size?: 'sm' | 'md';
  className?: string;
}

const FALLBACK: PillTone = { label: '—', bg: '#ece8e1', fg: '#75716c' };

export function StatusPill({ kind = 'envelope', status, size = 'md', className = '' }: StatusPillProps) {
  const map: Record<string, PillTone> = kind === 'envelope' ? ENVELOPE_STATUS : RECIPIENT_STATUS;
  const cfg = map[status] ?? { ...FALLBACK, label: status };

  const sizing = size === 'sm'
    ? 'text-[10px] px-2 py-[2px]'
    : 'text-[11px] px-2.5 py-[3px]';

  return (
    <span
      className={`inline-flex items-center rounded-full font-semibold whitespace-nowrap ${sizing} ${className}`}
      style={{ background: cfg.bg, color: cfg.fg }}
      aria-label={`Status: ${cfg.label}`}
    >
      {cfg.label}
    </span>
  );
}

