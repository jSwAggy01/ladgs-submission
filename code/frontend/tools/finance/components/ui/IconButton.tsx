import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { B } from '@/theme/hybrid';

type Variant = 'ghost' | 'soft' | 'danger';
type Size = 'sm' | 'md';

interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  size?: Size;
  label: string;
  children: ReactNode;
}

const SIZE: Record<Size, string> = {
  sm: 'w-7 h-7 rounded-lg',
  md: 'w-9 h-9 rounded-xl',
};

export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { variant = 'ghost', size = 'md', label, children, className = '', disabled, style, onMouseEnter, onMouseLeave, ...rest },
  ref,
) {
  const base = `inline-flex items-center justify-center cursor-pointer transition-colors duration-150 disabled:opacity-40 disabled:cursor-not-allowed ${SIZE[size]} ${className}`;

  let baseStyle: React.CSSProperties = {};
  if (variant === 'ghost')   baseStyle = { background: 'transparent', color: B.textFade };
  if (variant === 'soft')    baseStyle = { background: B.warm,        color: B.textMid };
  if (variant === 'danger')  baseStyle = { background: 'transparent', color: '#a05050' };

  return (
    <button
      ref={ref}
      type="button"
      title={label}
      aria-label={label}
      disabled={disabled}
      className={base}
      style={{ ...baseStyle, ...style }}
      onMouseEnter={(e) => {
        if (!disabled) {
          if (variant === 'ghost')  { e.currentTarget.style.background = 'rgba(0,0,0,0.04)'; e.currentTarget.style.color = B.text; }
          if (variant === 'soft')   { e.currentTarget.style.background = B.warmDeep; }
          if (variant === 'danger') { e.currentTarget.style.background = 'rgba(160,80,80,0.08)'; }
        }
        onMouseEnter?.(e);
      }}
      onMouseLeave={(e) => {
        if (!disabled) {
          if (variant === 'ghost')  { e.currentTarget.style.background = 'transparent'; e.currentTarget.style.color = B.textFade; }
          if (variant === 'soft')   { e.currentTarget.style.background = B.warm; }
          if (variant === 'danger') { e.currentTarget.style.background = 'transparent'; }
        }
        onMouseLeave?.(e);
      }}
      {...rest}
    >
      {children}
    </button>
  );
});
