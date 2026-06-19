// [STANDALONE-WEB ADAPTATION]
// Root of the standalone web app. In the desktop build, FinanceApp was mounted
// as one tool inside the OneKit shell. Here it IS the app: providers + an auth
// gate + the finance router mounted under /finance/*.
import { HashRouter, Routes, Route, Navigate } from 'react-router-dom';
import { Toaster } from 'sonner';
import { AuthProvider, useAuth } from '@/context/AuthContext';
import { OrgProvider } from '@/context/OrgContext';
import FinanceApp from '@/tools/finance/FinanceApp';
import SignInScreen from './SignInScreen';

function Gate() {
  const { user, loading } = useAuth();
  if (loading) return <div style={{ padding: 40 }}>Loading…</div>;
  if (!user) return <SignInScreen />;
  return (
    <OrgProvider>
      <Routes>
        <Route path="/finance/*" element={<FinanceApp />} />
        <Route path="*" element={<Navigate to="/finance/dashboard" replace />} />
      </Routes>
    </OrgProvider>
  );
}

export default function App() {
  return (
    <AuthProvider>
      <HashRouter>
        <Gate />
        <Toaster richColors position="bottom-right" />
      </HashRouter>
    </AuthProvider>
  );
}
