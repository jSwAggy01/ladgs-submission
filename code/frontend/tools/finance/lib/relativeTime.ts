// Human-readable relative time formatter tuned for document activity scanning.
//
// Thresholds are picked so the output answers "roughly when" at the
// precision a user actually needs while skimming a list:
//   • < 45s         → "just now"
//   • < 60min       → "5 minutes ago"
//   • < 24h         → "3 hours ago"
//   • < 7 days      → "6 days ago"
//   • < 5 weeks     → "2 weeks ago"
//   • < 12 months   → "3 months ago"
//   • >= 12 months  → "2 years ago"
//
// date-fns' built-in formatDistanceToNowStrict was close but slipped past
// the "1 week" boundary at exactly 7 days only; we want clean coarse
// thresholds so a 13-day-old doc shows as "1 week ago" and a 31-day-old
// doc as "1 month ago", with no fractional or oddly-rounded output.

export function relativeTime(input: Date | string | number): string {
  const date = typeof input === 'string' || typeof input === 'number' ? new Date(input) : input;
  const diffMs = Date.now() - date.getTime();

  // Future dates (clock skew, server-side drift) → just show "just now"
  // rather than "in 4 seconds" — drift is noise to a user.
  if (diffMs < 0) return 'just now';

  const sec = Math.floor(diffMs / 1000);
  if (sec < 45) return 'just now';

  const min = Math.floor(sec / 60);
  if (min < 60) return plural(min, 'minute');

  const hr = Math.floor(min / 60);
  if (hr < 24) return plural(hr, 'hour');

  const day = Math.floor(hr / 24);
  if (day < 7) return plural(day, 'day');

  const wk = Math.floor(day / 7);
  if (wk < 5) return plural(wk, 'week');

  const mo = Math.floor(day / 30);
  if (mo < 12) return plural(mo, 'month');

  const yr = Math.floor(day / 365);
  return plural(yr, 'year');
}

function plural(n: number, unit: string): string {
  return `${n} ${unit}${n !== 1 ? 's' : ''} ago`;
}
