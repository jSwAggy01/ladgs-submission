import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { B, A } from '@/theme/hybrid';

type Variant = 'primary' | 'secondary' | 'ghost' | 'danger';
type Size = 'sm' | 'md';

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  size?: Size;
  leadingIcon?: ReactNode;
  trailingIcon?: ReactNode;
  fullWidth?: boolean;
}

const SIZE: Record<Size, { padX: string; padY: string; text: string; gap: string; radius: string }> = {
  sm: { padX: 'px-3',   padY: 'py-1.5', text: 'text-[12px]', gap: 'gap-1.5', radius: 'rounded-lg'  },
  md: { padX: 'px-4',   padY: 'py-2.5', text: 'text-[13px]', gap: 'gap-1.5', radius: 'rounded-xl'  },
};

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'primary', size = 'md', leadingIcon, trailingIcon, fullWidth, children, className = '', disabled, style, onMouseEnter, onMouseLeave, ...rest },
  ref,
) {
  const s = SIZE[size];
  const base = `inline-flex items-center justify-center font-bold cursor-pointer transition-all duration-150 disabled:opacity-40 disabled:cursor-not-allowed ${s.padX} ${s.padY} ${s.text} ${s.gap} ${s.radius} ${fullWidth ? 'w-full' : ''} ${className}`;

  let baseStyle: React.CSSProperties = {};
  if (variant === 'primary') {
    baseStyle = { background: A.gradient, color: '#fff', boxShadow: '0 4px 14px rgba(224,119,46,0.22)' };
  } else if (variant === 'secondary') {
    baseStyle = { background: B.warm, color: B.textMid, border: `1px solid ${B.border}` };
  } else if (variant === 'ghost') {
    baseStyle = { background: 'transparent', color: B.textMid };
  } else if (variant === 'danger') {
    baseStyle = { background: 'transparent', color: '#a05050', border: '1px solid rgba(160,80,80,0.18)' };
  }

  return (
    <button
      ref={ref}
      disabled={disabled}
      className={base}
      style={{ ...baseStyle, ...style }}
      onMouseEnter={(e) => {
        if (!disabled) {
          if (variant === 'secondary') e.currentTarget.style.background = B.warmDeep;
          else if (variant === 'ghost') e.currentTarget.style.background = 'rgba(0,0,0,0.04)';
          else if (variant === 'danger') e.currentTarget.style.background = 'rgba(160,80,80,0.08)';
        }
        onMouseEnter?.(e);
      }}
      onMouseLeave={(e) => {
        if (!disabled) {
          if (variant === 'secondary') e.currentTarget.style.background = B.warm;
          else if (variant === 'ghost') e.currentTarget.style.background = 'transparent';
          else if (variant === 'danger') e.currentTarget.style.background = 'transparent';
        }
        onMouseLeave?.(e);
      }}
      {...rest}
    >
      {leadingIcon}
      {children}
      {trailingIcon}
    </button>
  );
});
