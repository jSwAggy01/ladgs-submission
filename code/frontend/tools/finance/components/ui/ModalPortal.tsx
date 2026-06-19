import { useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

// Finance modals must center within the OneKit *content area* (the region to
// the right of the app sidebar and below the top bar), not the whole window.
// A bare `fixed inset-0` overlay covers the entire viewport — including
// OneKit's left sidebar — which makes the dialog look shifted left within the
// tool (the "centered for the entire OneKit app instead" report).
//
// Portaling into `#onekit-main` (the positioned container that *is* the
// content area, see components/layout/MainContent.tsx) and using
// `absolute inset-0` on the overlay confines the backdrop + centering to the
// tool's own region. Falls back to <body> in contexts where `#onekit-main`
// is absent (e.g. the pop-out window), where `absolute inset-0` behaves like
// `fixed inset-0` because the app root fills the viewport.
//
// Overlays rendered through this portal should use `absolute inset-0` (not
// `fixed inset-0`) so they resolve against the portal target.
export function ModalPortal({ children }: { children: ReactNode }) {
  const [target] = useState<HTMLElement | null>(() => {
    if (typeof document === 'undefined') return null;
    return document.getElementById('onekit-main') ?? document.body;
  });
  if (!target) return null;
  return createPortal(children, target);
}
