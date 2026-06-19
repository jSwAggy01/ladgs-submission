import { useEffect, useState } from 'react';
import { Check, CaretRight, X } from '@phosphor-icons/react';
import { B, A } from '@/theme/hybrid';

const DISMISS_KEY = 'onekit:esig:getstarted:dismissed';

export interface GetStartedStep {
  key: string;
  label: string;
  done: boolean;
  onClick?: () => void;
}

interface GetStartedBandProps {
  steps: GetStartedStep[];
  // When true, the parent's milestone data hasn't loaded yet — render nothing
  // so a fully-onboarded user doesn't see the band briefly flash before it
  // auto-hides. The previous version mounted with all-steps-false defaults
  // and then unmounted milliseconds later when async data came back with
  // every step actually complete, which looked like a bug.
  loading?: boolean;
}

// DocuSign-style onboarding band: thin sticky-feel row at the top of the
// E-Signatures shell with an inline progress bar and a small "what's next"
// hint. Dismissible — once hidden, doesn't return unless localStorage is
// cleared. Also auto-hides once every step is complete.
export function GetStartedBand({ steps, loading }: GetStartedBandProps) {
  const [dismissed, setDismissed] = useState(true); // start hidden; effect promotes
  useEffect(() => {
    setDismissed(localStorage.getItem(DISMISS_KEY) === '1');
  }, []);

  const completed = steps.filter(s => s.done).length;
  const total = steps.length;
  const allDone = total > 0 && completed === total;
  const nextStep = steps.find(s => !s.done);

  if (loading || dismissed || allDone || total === 0) return null;

  function dismiss() {
    localStorage.setItem(DISMISS_KEY, '1');
    setDismissed(true);
  }

  return (
    <div
      className="flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-3 rounded-2xl"
      style={{
        background: 'linear-gradient(135deg, rgba(224,119,46,0.06) 0%, rgba(224,119,46,0.02) 100%)',
        border: `1px solid ${A.med}`,
      }}
    >
      {/* Title + counter — always on the leading edge */}
      <div className="flex items-baseline gap-2 shrink-0">
        <span className="text-[14px] font-extrabold" style={{ color: A.text, letterSpacing: '-0.01em' }}>
          Get started
        </span>
        <span className="text-[11.5px] font-bold tabular-nums" style={{ color: B.textFade }}>
          {completed}/{total}
        </span>
      </div>

      {/* Progress bar + "Next" call-to-action. Min-width keeps the bar from
          collapsing into nothing when the step pills are present, and the
          row can wrap below the title when the parent is too narrow. */}
      <div
        className="flex items-center gap-2 min-w-0"
        style={{ flex: '1 1 240px' }}
      >
        <div
          className="flex-1 min-w-[80px] rounded-full overflow-hidden"
          style={{ height: 4, background: 'rgba(224,119,46,0.10)' }}
        >
          <div
            style={{
              height: '100%',
              width: `${(completed / total) * 100}%`,
              background: A.gradient,
              transition: 'width 0.3s ease',
            }}
          />
        </div>
        {nextStep && (
          <button
            onClick={nextStep.onClick}
            className="inline-flex items-center gap-1 text-[12px] font-bold cursor-pointer transition-colors px-2 py-1 rounded-md shrink-0 max-w-[220px]"
            style={{ color: A.text, background: 'transparent' }}
            onMouseEnter={(e) => (e.currentTarget.style.background = A.soft)}
            onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
          >
            <span className="truncate">Next: {nextStep.label}</span>
            <CaretRight size={11} weight="bold" />
          </button>
        )}
      </div>

      {/* Per-step pill row. Bumped to xl (≥1280px) so it doesn't squeeze the
          progress bar at medium window widths — most of OneKit's content
          fits comfortably from ~900px upward but the step pills are pure
          flair, safe to hide below xl. */}
      <div className="hidden xl:flex items-center gap-3 shrink-0">
        {steps.map((s) => (
          <span
            key={s.key}
            className="inline-flex items-center gap-1.5 text-[11.5px] font-semibold"
            style={{ color: s.done ? A.text : B.textFade }}
          >
            <span
              className="inline-flex items-center justify-center rounded-full"
              style={{
                width: 14, height: 14,
                background: s.done ? A.main : 'transparent',
                border: s.done ? 'none' : `1.5px solid ${B.textFaint}`,
              }}
            >
              {s.done && <Check size={9} weight="bold" style={{ color: '#fff' }} />}
            </span>
            {s.label}
          </span>
        ))}
      </div>

      <button
        type="button"
        aria-label="Dismiss"
        title="Dismiss"
        onClick={dismiss}
        className="inline-flex items-center justify-center w-6 h-6 rounded-md cursor-pointer transition-colors shrink-0 ml-auto"
        style={{ color: B.textFade }}
        onMouseEnter={(e) => { e.currentTarget.style.background = 'rgba(0,0,0,0.04)'; e.currentTarget.style.color = B.text; }}
        onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent'; e.currentTarget.style.color = B.textFade; }}
      >
        <X size={12} weight="bold" />
      </button>
    </div>
  );
}
