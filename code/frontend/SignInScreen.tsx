// Minimal email magic-link sign-in. Supabase sends an OTP link; clicking it
// redirects back here and AuthContext picks up the session.
import { useState } from 'react';
import { useAuth } from '@/context/AuthContext';

export default function SignInScreen() {
  const { signInWithEmail } = useAuth();
  const [email, setEmail] = useState('');
  const [sent, setSent] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setErr(null);
    const { error } = await signInWithEmail(email.trim());
    if (error) setErr(error);
    else setSent(true);
  }

  return (
    <div style={{ display: 'grid', placeItems: 'center', height: '100vh', fontFamily: 'system-ui' }}>
      <form onSubmit={submit} style={{ width: 320, display: 'grid', gap: 12 }}>
        <h1 style={{ fontSize: 22, margin: 0 }}>OneKit E-Signatures</h1>
        <p style={{ color: '#666', margin: 0 }}>Sign in with a magic link.</p>
        <input
          type="email"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder="you@example.com"
          style={{ padding: 10, border: '1px solid #ddd', borderRadius: 8 }}
        />
        <button type="submit" style={{ padding: 10, borderRadius: 8, background: '#e0772e', color: '#fff', border: 0 }}>
          Send magic link
        </button>
        {sent && <p style={{ color: '#2a7' }}>Check your email for the sign-in link.</p>}
        {err && <p style={{ color: '#c33' }}>{err}</p>}
      </form>
    </div>
  );
}
