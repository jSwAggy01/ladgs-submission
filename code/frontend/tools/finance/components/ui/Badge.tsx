import type { ReactNode } from 'react';
import { B, A } from '@/theme/hybrid';

type Variant = 'neutral' | 'accent';

interface BadgeProps {
  variant?: Variant;
  children: ReactNode;
  className?: string;
  uppercase?: boolean;
}

export function Badge({ variant = 'neutral', children, className = '', uppercase = false }: BadgeProps) {
  let style: React.CSSProperties;
  if (variant === 'accent') {
    style = { background: A.soft, color: A.text, border: `1px solid ${A.med}` };
  } else {
    style = { background: B.warm, color: B.textMid, border: `1px solid ${B.border}` };
  }
  return (
    <span
      className={`inline-flex items-center gap-1 text-[11px] font-bold px-2 py-0.5 rounded-full whitespace-nowrap ${uppercase ? 'uppercase tracking-wider' : ''} ${className}`}
      style={style}
    >
      {children}
    </span>
  );
}
