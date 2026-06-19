// [STANDALONE-WEB ADAPTATION]
// The desktop build persisted the Supabase session to disk through an Electron
// IPC storage adapter. The web build uses the browser's localStorage (the
// supabase-js default) and detects the OAuth session in the redirect URL.
import { createClient, type Session } from '@supabase/supabase-js';

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL as string;
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY as string;

if (!supabaseUrl || !supabaseAnonKey) {
  console.warn('Missing VITE_SUPABASE_URL or VITE_SUPABASE_ANON_KEY — Supabase client will not work.');
}

export const supabase = createClient(supabaseUrl ?? '', supabaseAnonKey ?? '', {
  auth: {
    autoRefreshToken: true,
    persistSession: true,
    detectSessionInUrl: true,
  },
});

const TOKEN_EXPIRY_BUFFER_S = 120;

function isSessionExpired(session: Session): boolean {
  if (!session.expires_at) return true;
  return session.expires_at - TOKEN_EXPIRY_BUFFER_S < Date.now() / 1000;
}

/** Returns a session with a valid (non-expired) access token, refreshing if needed. */
export async function getValidSession(): Promise<Session | null> {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) return null;
  if (!isSessionExpired(session)) return session;
  const { data: { session: refreshed } } = await supabase.auth.refreshSession();
  return refreshed;
}

// No-ops kept so imports elsewhere (AuthContext) stay source-compatible with the
// desktop build; the browser's supabase-js handles refresh on its own timer.
export function startSessionKeepAlive(): void {}
export function stopSessionKeepAlive(): void {}
