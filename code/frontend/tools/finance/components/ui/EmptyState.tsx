import type { ReactNode } from 'react';
import { B, A } from '@/theme/hybrid';

interface EmptyStateProps {
  icon: ReactNode;
  title: string;
  body?: ReactNode;
  primary?: ReactNode;
  secondary?: ReactNode;
  className?: string;
}

export function EmptyState({ icon, title, body, primary, secondary, className = '' }: EmptyStateProps) {
  return (
    <div className={`flex flex-col items-center gap-3 py-16 text-center ${className}`}>
      <div
        className="w-16 h-16 rounded-2xl flex items-center justify-center"
        style={{ background: A.soft, border: `1px solid ${A.med}`, color: A.main }}
      >
        {icon}
      </div>
      <div className="text-[16px] font-bold" style={{ color: B.text }}>{title}</div>
      {body && <div className="text-[13.5px] max-w-md" style={{ color: B.textFade }}>{body}</div>}
      {(primary || secondary) && (
        <div className="flex items-center gap-2 mt-1">
          {primary}
          {secondary}
        </div>
      )}
    </div>
  );
}
