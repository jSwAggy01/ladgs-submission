import { useState } from 'react';
import { B, A } from '@/theme/hybrid';

export interface TabItem<V extends string = string> {
  value: V;
  label: string;
  count?: number;
}

interface TabsProps<V extends string = string> {
  items: TabItem<V>[];
  value: V;
  onChange: (next: V) => void;
  className?: string;
}

// DocuSign-style underline tabs. Active tab gets a 2px orange underline + dark
// text; inactive tabs are muted. No pills, no rainbow.
export function Tabs<V extends string = string>({ items, value, onChange, className = '' }: TabsProps<V>) {
  const [hover, setHover] = useState<V | null>(null);
  return (
    <div
      className={`flex items-center gap-1 ${className}`}
      style={{ borderBottom: `1px solid ${B.border}` }}
      role="tablist"
    >
      {items.map((item) => {
        const active = item.value === value;
        const isHover = hover === item.value;
        return (
          <button
            key={item.value}
            role="tab"
            aria-selected={active}
            onClick={() => onChange(item.value)}
            onMouseEnter={() => setHover(item.value)}
            onMouseLeave={() => setHover(null)}
            className="relative flex items-center gap-2 px-3 py-2.5 text-[13px] font-semibold cursor-pointer transition-colors"
            style={{
              color: active ? B.text : isHover ? B.textMid : B.textFade,
              background: 'transparent',
            }}
          >
            {item.label}
            {typeof item.count === 'number' && item.count > 0 && (
              <span
                className="text-[11px] font-bold px-1.5 py-0.5 rounded-md"
                style={{
                  background: active ? A.soft : B.warm,
                  color: active ? A.text : B.textFade,
                }}
              >
                {item.count}
              </span>
            )}
            <span
              aria-hidden
              style={{
                position: 'absolute',
                left: 8,
                right: 8,
                bottom: -1,
                height: 2,
                background: active ? A.main : 'transparent',
                borderRadius: 1,
                transition: 'background 0.15s',
              }}
            />
          </button>
        );
      })}
    </div>
  );
}
