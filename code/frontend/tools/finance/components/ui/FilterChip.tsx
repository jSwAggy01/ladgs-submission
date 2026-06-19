import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { CaretDown, X } from '@phosphor-icons/react';
import { B, A } from '@/theme/hybrid';

interface FilterChipProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children' | 'value'> {
  label: string;
  value?: string | null;
  active?: boolean;
  leadingIcon?: ReactNode;
  onClear?: () => void;
}

// Filter chip used in the inline filter row. Renders label only when idle,
// "Label: value" when active. Clear-x appears only when active + onClear set.
export const FilterChip = forwardRef<HTMLButtonElement, FilterChipProps>(function FilterChip(
  { label, value, active, leadingIcon, onClear, onMouseEnter, onMouseLeave, style, ...rest },
  ref,
) {
  const isActive = active ?? !!value;
  const baseBg = isActive ? A.soft : B.warm;
  const borderColor = isActive ? A.med : B.border;
  const textColor = isActive ? A.text : B.textMid;

  return (
    <button
      ref={ref}
      type="button"
      className="inline-flex items-center gap-1.5 px-3 h-9 rounded-xl text-[12.5px] font-semibold cursor-pointer transition-colors"
      style={{
        background: baseBg,
        border: `1px solid ${borderColor}`,
        color: textColor,
        ...style,
      }}
      onMouseEnter={(e) => {
        e.currentTarget.style.background = isActive ? A.med : B.warmDeep;
        onMouseEnter?.(e);
      }}
      onMouseLeave={(e) => {
        e.currentTarget.style.background = baseBg;
        onMouseLeave?.(e);
      }}
      {...rest}
    >
      {leadingIcon}
      <span className="truncate max-w-[200px]">
        {value ? <><span style={{ color: B.textFade }}>{label}:</span> {value}</> : label}
      </span>
      {isActive && onClear ? (
        <span
          role="button"
          aria-label={`Clear ${label}`}
          onClick={(e) => { e.stopPropagation(); onClear(); }}
          onMouseDown={(e) => e.stopPropagation()}
          className="inline-flex items-center justify-center w-4 h-4 rounded -mr-1"
          style={{ color: A.text }}
        >
          <X size={11} weight="bold" />
        </span>
      ) : (
        <CaretDown size={11} weight="bold" style={{ opacity: 0.7 }} />
      )}
    </button>
  );
});
