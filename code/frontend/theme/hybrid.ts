/**
 * HYBRID Design System — Shared tokens
 *
 * Warm, premium palette with layered shadows and orange accent.
 * Extracted from ConceptHybrid so every page/component shares one source of truth.
 */

// ─── Base palette ───
export const B = {
  bg: '#f8f6f2',
  bgGradient: 'radial-gradient(ellipse at 30% 20%, #faf8f5 0%, #f4f1ec 40%, #eee9e2 100%)',
  white: '#ffffff',
  warm: '#f3efe9',
  warmDeep: '#ebe6de',
  sand: '#e2ddd4',
  text: '#1a1816',
  textMid: '#4a453f',
  textSoft: '#6d675f',
  textFade: '#9b958c',
  textFaint: '#c4bfb6',
  border: 'rgba(0,0,0,0.05)',
  borderCard: 'rgba(0,0,0,0.04)',
}

// ─── Accent (warm orange) ───
export const A = {
  main: '#e0772e',
  hover: '#d06a24',
  soft: 'rgba(224,119,46,0.07)',
  med: 'rgba(224,119,46,0.14)',
  glow: 'rgba(224,119,46,0.12)',
  text: '#c46521',
  gradient: 'linear-gradient(135deg, #e8843a 0%, #d4691f 100%)',
  gradientSoft: 'linear-gradient(135deg, rgba(224,119,46,0.10) 0%, rgba(224,119,46,0.04) 100%)',
}

// ─── Shadows ───
export const CARD_SHADOW = '0 1px 2px rgba(0,0,0,0.04), 0 4px 16px rgba(0,0,0,0.03), 0 12px 40px rgba(0,0,0,0.02)'
export const CARD_SHADOW_HOVER = '0 2px 4px rgba(0,0,0,0.06), 0 8px 24px rgba(0,0,0,0.05), 0 20px 60px rgba(0,0,0,0.03)'
export const INPUT_SHADOW = 'inset 0 1px 3px rgba(0,0,0,0.04), 0 1px 0 rgba(255,255,255,0.8)'
export const BUTTON_SHADOW = '0 1px 2px rgba(0,0,0,0.08), 0 4px 12px rgba(224,119,46,0.20)'

// ─── Rail dimensions ───
export const RAIL_COLLAPSED = 52
export const RAIL_EXPANDED = 220

// ─── CSS injected once at shell level ───
export const HYBRID_CSS = `
  .scrollbar-none::-webkit-scrollbar { display: none; }
  @keyframes fadeUp { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: translateY(0); } }
  @keyframes fadeIn { from { opacity: 0; } to { opacity: 1; } }
  @keyframes fadeInScale { from { opacity: 0; transform: scale(0.96); } to { opacity: 1; transform: scale(1); } }
  @keyframes slideInLeft { from { opacity: 0; transform: translateX(-8px); } to { opacity: 1; transform: translateX(0); } }
  @keyframes pulse-ring { 0% { transform: scale(1); opacity: 0.35; } 100% { transform: scale(2); opacity: 0; } }
  @keyframes wavebar { 0%, 100% { transform: scaleY(0.25); } 50% { transform: scaleY(1); } }
  .card-premium {
    background: #ffffff;
    border: 1px solid rgba(0,0,0,0.04);
    border-radius: 18px;
    box-shadow: ${CARD_SHADOW};
    transition: box-shadow 0.3s ease, transform 0.3s ease;
  }
  .card-premium:hover {
    box-shadow: ${CARD_SHADOW_HOVER};
    transform: translateY(-1px);
  }
  .grain-overlay {
    background-image: url("data:image/svg+xml,%3Csvg viewBox='0 0 256 256' xmlns='http://www.w3.org/2000/svg'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.85' numOctaves='4' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)'/%3E%3C/svg%3E");
    background-size: 128px;
  }
`
