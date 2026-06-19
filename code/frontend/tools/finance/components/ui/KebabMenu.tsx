import { useRef, useState, type ReactNode } from 'react';
import { DotsThreeVertical } from '@phosphor-icons/react';
import { B } from '@/theme/hybrid';
import { Popover } from './Popover';

export interface KebabAction {
  label: string;
  icon?: ReactNode;
  onClick: () => void;
  danger?: boolean;
  divider?: boolean;
  disabled?: boolean;
}

interface KebabMenuProps {
  actions: KebabAction[];
  size?: 'sm' | 'md';
}

export function KebabMenu({ actions, size = 'sm' }: KebabMenuProps) {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const sz = size === 'sm' ? 'w-7 h-7' : 'w-9 h-9';
  const iconSize = size === 'sm' ? 14 : 16;

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        aria-label="More actions"
        title="More actions"
        onClick={(e) => { e.stopPropagation(); setOpen((v) => !v); }}
        onMouseDown={(e) => e.stopPropagation()}
        className={`inline-flex items-center justify-center rounded-lg cursor-pointer transition-colors ${sz}`}
        style={{ background: open ? 'rgba(0,0,0,0.05)' : 'transparent', color: B.textFade }}
        onMouseEnter={(e) => { if (!open) e.currentTarget.style.background = 'rgba(0,0,0,0.04)'; e.currentTarget.style.color = B.text; }}
        onMouseLeave={(e) => { if (!open) e.currentTarget.style.background = 'transparent'; e.currentTarget.style.color = B.textFade; }}
      >
        <DotsThreeVertical size={iconSize} weight="bold" />
      </button>
      <Popover open={open} onClose={() => setOpen(false)} anchorRef={anchorRef} align="end" width={200}>
        <div className="py-1" onClick={(e) => e.stopPropagation()}>
          {actions.map((a, i) => (
            <div key={i}>
              {a.divider && i > 0 && <div className="my-1 mx-2" style={{ height: 1, background: B.border }} />}
              <button
                type="button"
                disabled={a.disabled}
                onClick={() => { if (!a.disabled) { a.onClick(); setOpen(false); } }}
                className="w-full flex items-center gap-2.5 px-3 py-2 text-[12.5px] font-semibold cursor-pointer transition-colors text-left disabled:opacity-40 disabled:cursor-not-allowed"
                style={{ color: a.danger ? '#a05050' : B.textMid, background: 'transparent' }}
                onMouseEnter={(e) => { if (!a.disabled) e.currentTarget.style.background = a.danger ? 'rgba(160,80,80,0.06)' : 'rgba(0,0,0,0.04)'; }}
                onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent'; }}
              >
                {a.icon && <span className="inline-flex items-center justify-center w-4">{a.icon}</span>}
                {a.label}
              </button>
            </div>
          ))}
        </div>
      </Popover>
    </>
  );
}
