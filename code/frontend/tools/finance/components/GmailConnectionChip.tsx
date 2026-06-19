import { useEffect, useRef, useState } from 'react';
import { CaretDown, SignOut, WarningCircle } from '@phosphor-icons/react';
import { useAuth } from '@/context/AuthContext';
import { B } from '@/theme/hybrid';
import { useGmailConnection } from '../hooks/useGmailConnection';

// Gmail connection control for the E-Signatures sidebar.
//
// Placement (per design): sits directly below the sidebar brand title and
// above the nav tabs, with a divider beneath it so it reads as connection
// status rather than a fourth nav tab. Self-contained: reads the current user
// itself so the shell only has to drop it in.
//
// Renders full-width to fill the 220px sidebar; the three states (checking /
// connected / disconnected) reuse the chip color language (green = connected,
// amber = action needed).
export function GmailConnectionChip() {
  const { user } = useAuth();
  const { connection, connecting, connected, connect, disconnect, loading, needsSendPermission } =
    useGmailConnection(user?.id ?? null);
  const [menuOpen, setMenuOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  // Close the disconnect menu on any click/escape outside the chip. Using a
  // ref containment check (rather than stopPropagation on the trigger) keeps
  // the trigger's own onClick fully functional — the previous mousedown +
  // stopPropagation pattern could swallow the click and make the chip feel
  // dead.
  useEffect(() => {
    if (!menuOpen) return;
    const onPointer = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuOpen(false);
    };
    window.addEventListener('mousedown', onPointer);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onPointer);
      window.removeEventListener('keydown', onKey);
    };
  }, [menuOpen]);

  const baseChip =
    'w-full flex items-center gap-2 h-9 px-3 rounded-[8px] transition-colors text-left';

  return (
    <div className="relative" ref={rootRef}>
      {loading && !connection ? (
        <div
          className={baseChip}
          style={{ background: B.warm, border: `1px solid ${B.border}` }}
          aria-busy
        >
          <span className="rounded-full shrink-0" style={{ width: 7, height: 7, background: B.textFaint }} />
          <span className="text-[12px] font-semibold" style={{ color: B.textFade }}>
            Checking…
          </span>
        </div>
      ) : connected && connection && needsSendPermission ? (
        // Linked, but Google's send permission wasn't granted. Clicking
        // reconnects requesting the send scope only (send_only=1).
        <button
          type="button"
          onClick={connect}
          disabled={connecting}
          className={`${baseChip} cursor-pointer`}
          style={{ background: 'rgba(217,119,6,0.06)', border: '1px solid rgba(217,119,6,0.18)' }}
          onMouseEnter={(e) => { if (!connecting) e.currentTarget.style.background = 'rgba(217,119,6,0.10)'; }}
          onMouseLeave={(e) => (e.currentTarget.style.background = 'rgba(217,119,6,0.06)')}
          title={`Signed in as ${connection.email_address} — send permission not granted`}
        >
          <WarningCircle size={13} weight="fill" style={{ color: '#d97706', flexShrink: 0 }} />
          <span className="text-[12px] font-bold truncate flex-1" style={{ color: '#b45309' }}>
            {connecting ? 'Opening Google…' : 'Finish Gmail setup'}
          </span>
        </button>
      ) : connected && connection ? (
        <>
          <button
            type="button"
            onClick={() => setMenuOpen((v) => !v)}
            className={`${baseChip} cursor-pointer`}
            style={{ background: 'rgba(16,185,129,0.06)', border: '1px solid rgba(16,185,129,0.18)' }}
            onMouseEnter={(e) => (e.currentTarget.style.background = 'rgba(16,185,129,0.10)')}
            onMouseLeave={(e) => (e.currentTarget.style.background = 'rgba(16,185,129,0.06)')}
            title={`Gmail connected · ${connection.email_address}`}
          >
            <span className="relative flex items-center justify-center shrink-0" style={{ width: 7, height: 7 }}>
              <span className="absolute inset-0 rounded-full" style={{ background: '#10b981', animation: 'pulse-ring 2s ease-out infinite' }} />
              <span className="relative rounded-full" style={{ width: 7, height: 7, background: '#10b981' }} />
            </span>
            <span className="text-[12px] font-semibold truncate flex-1" style={{ color: '#047857' }}>
              {connection.email_address}
            </span>
            <CaretDown size={11} style={{ color: '#059669' }} className="shrink-0" />
          </button>
          {menuOpen && (
            <div
              className="absolute left-0 right-0 mt-1.5 rounded-[10px] overflow-hidden z-50"
              style={{ background: '#fff', border: `1px solid ${B.sand}`, boxShadow: '0 10px 30px rgba(0,0,0,0.10)' }}
            >
              <button
                type="button"
                onClick={() => { setMenuOpen(false); disconnect(); }}
                className="w-full flex items-center gap-2 px-3 py-2.5 text-[12px] font-semibold cursor-pointer transition-colors text-left"
                style={{ color: '#dc2626' }}
                onMouseEnter={(e) => (e.currentTarget.style.background = '#fef2f2')}
                onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
              >
                <SignOut size={13} weight="bold" />
                Disconnect Gmail
              </button>
            </div>
          )}
        </>
      ) : (
        <button
          type="button"
          onClick={connect}
          disabled={connecting}
          className={`${baseChip} cursor-pointer`}
          style={{ background: 'rgba(217,119,6,0.06)', border: '1px solid rgba(217,119,6,0.18)' }}
          onMouseEnter={(e) => { if (!connecting) e.currentTarget.style.background = 'rgba(217,119,6,0.10)'; }}
          onMouseLeave={(e) => (e.currentTarget.style.background = 'rgba(217,119,6,0.06)')}
        >
          <span className="rounded-full shrink-0" style={{ width: 7, height: 7, background: '#d97706' }} />
          <span className="text-[12px] font-bold" style={{ color: '#b45309' }}>
            {connecting ? 'Connecting…' : 'Connect Gmail'}
          </span>
        </button>
      )}
    </div>
  );
}
