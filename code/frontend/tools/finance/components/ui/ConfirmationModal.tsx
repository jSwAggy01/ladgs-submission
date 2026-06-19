import { useEffect, useRef, type ReactNode } from 'react';
import { ShieldWarning, Warning } from '@phosphor-icons/react';
import { B } from '@/theme/hybrid';
import { Button } from './Button';
import { ModalPortal } from './ModalPortal';

interface ConfirmationModalProps {
  open: boolean;
  title: string;
  body: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  variant?: 'danger' | 'warning';
  loading?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmationModal({
  open, title, body, confirmLabel = 'Confirm', cancelLabel = 'Cancel',
  variant = 'warning', loading, onConfirm, onCancel,
}: ConfirmationModalProps) {
  // Same drag-out guard as ReviewAndSendModal: dismiss only when BOTH
  // mousedown and mouseup land on the backdrop, so a text-selection drag
  // that releases past the modal edge doesn't accidentally close it.
  // Declared before the conditional return so the hook order stays stable.
  const downOnBackdropRef = useRef(false);

  useEffect(() => {
    if (!open) return;
    function onKey(e: KeyboardEvent) { if (e.key === 'Escape' && !loading) onCancel(); }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, loading, onCancel]);

  if (!open) return null;
  const isDanger = variant === 'danger';
  const Icon = isDanger ? ShieldWarning : Warning;
  const iconBg = isDanger ? '#fee2e2' : '#fef3c7';
  const iconFg = isDanger ? '#dc2626' : '#b45309';

  return (
    <ModalPortal>
    <div
      className="absolute inset-0 z-50 flex items-center justify-center p-4"
      style={{ background: 'rgba(0,0,0,0.45)', animation: 'fadeIn 0.15s ease-out' }}
      onMouseDown={(e) => { downOnBackdropRef.current = e.target === e.currentTarget; }}
      onMouseUp={(e) => {
        const down = downOnBackdropRef.current;
        downOnBackdropRef.current = false;
        if (!loading && down && e.target === e.currentTarget) onCancel();
      }}
    >
      <div
        className="rounded-2xl max-w-md w-full p-6 flex flex-col gap-3"
        style={{ background: '#fff', animation: 'fadeInScale 0.18s ease-out' }}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2.5">
          <div className="w-9 h-9 rounded-full flex items-center justify-center" style={{ background: iconBg }}>
            <Icon size={18} weight="bold" style={{ color: iconFg }} />
          </div>
          <h3 className="text-[16px] font-bold" style={{ color: B.text }}>{title}</h3>
        </div>
        <div className="text-[13px]" style={{ color: B.textMid, lineHeight: 1.5 }}>{body}</div>
        <div className="flex justify-end gap-2 mt-2">
          <Button onClick={onCancel} variant="secondary" size="sm" disabled={loading}>{cancelLabel}</Button>
          <Button
            onClick={onConfirm}
            variant={isDanger ? 'danger' : 'primary'}
            size="sm"
            disabled={loading}
            leadingIcon={isDanger ? <ShieldWarning size={13} weight="bold" /> : undefined}
          >
            {loading ? 'Working…' : confirmLabel}
          </Button>
        </div>
      </div>
    </div>
    </ModalPortal>
  );
}
