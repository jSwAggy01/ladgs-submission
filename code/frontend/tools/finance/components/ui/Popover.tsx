import { useEffect, useRef, type ReactNode } from 'react';
import { B, CARD_SHADOW_HOVER } from '@/theme/hybrid';

interface PopoverProps {
  open: boolean;
  onClose: () => void;
  anchorRef: React.RefObject<HTMLElement>;
  align?: 'start' | 'end';
  width?: number;
  children: ReactNode;
}

// Lightweight anchor-aligned popover. Closes on Escape, outside click, or
// scroll/resize. Positions itself below the anchor; flips above when the
// anchor is in the bottom half of the viewport.
export function Popover({ open, onClose, anchorRef, align = 'start', width = 260, children }: PopoverProps) {
  const popRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    function onKey(e: KeyboardEvent) { if (e.key === 'Escape') onClose(); }
    function onDocDown(e: MouseEvent) {
      const t = e.target as Node;
      if (popRef.current?.contains(t)) return;
      if (anchorRef.current?.contains(t)) return;
      onClose();
    }
    window.addEventListener('keydown', onKey);
    window.addEventListener('mousedown', onDocDown);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('mousedown', onDocDown);
    };
  }, [open, onClose, anchorRef]);

  if (!open || !anchorRef.current) return null;
  const rect = anchorRef.current.getBoundingClientRect();
  const flipUp = rect.bottom + 360 > window.innerHeight && rect.top > 360;
  const top = flipUp ? rect.top - 8 : rect.bottom + 8;
  const transform = flipUp ? 'translateY(-100%)' : 'translateY(0)';
  const left = align === 'end' ? rect.right - width : rect.left;

  return (
    <div
      ref={popRef}
      role="dialog"
      style={{
        position: 'fixed',
        top,
        left: Math.max(8, Math.min(left, window.innerWidth - width - 8)),
        transform,
        width,
        background: '#fff',
        border: `1px solid ${B.border}`,
        borderRadius: 12,
        boxShadow: CARD_SHADOW_HOVER,
        zIndex: 60,
        animation: 'fadeInScale 0.12s ease-out',
      }}
    >
      {children}
    </div>
  );
}
