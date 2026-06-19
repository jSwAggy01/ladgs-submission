// Finance-tool-wide constants.
// Recipient palette is desaturated (DocuSign-strict) but still hue-distinct so
// signers remain visually distinguishable in the field placer. Pair the color
// with the recipient's index/name so identity isn't color-dependent.
export const RECIPIENT_COLORS = [
  '#5b8a72', // sage
  '#7a6b9a', // lavender
  '#5b7fa8', // slate-blue
  '#b08a52', // mustard
  '#a37070', // clay
  '#a37090', // rose
] as const;
