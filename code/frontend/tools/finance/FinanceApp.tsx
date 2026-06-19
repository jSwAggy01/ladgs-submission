import { useEffect } from 'react';
import { Routes, Route, Navigate } from 'react-router-dom';
import FinanceShell from './FinanceShell';
import TemplateDetail from './TemplateDetail';
import TemplateEditor from './template-editor/TemplateEditor';
import TemplateFill from './template-editor/TemplateFill';
import EnvelopeNew from './EnvelopeNew';
import EnvelopePrepare from './EnvelopePrepare';
import EnvelopeDetail from './EnvelopeDetail';
import { FinanceErrorBoundary } from './components/FinanceErrorBoundary';

// Routing model:
//   /finance              → /finance/dashboard (redirect)
//   /finance/home         → /finance/dashboard (legacy bookmark redirect)
//   /finance/dashboard    → FinanceShell (Dashboard section)
//   /finance/documents    → FinanceShell (Documents section)
//   /finance/templates    → FinanceShell (Templates section)
//   /finance/envelopes/*  → flow screens (own chrome)
//   /finance/templates/:id/*  → template detail/editor/fill (own chrome)
export default function FinanceApp() {
  // Pre-launch safety net: forward any uncaught async errors that escape
  // a try/catch in the tool's code paths to the renderer console with a
  // distinctive tag so QA can screenshot them. React's ErrorBoundary
  // (below) only catches render errors — unhandled Promise rejections
  // from things like handleSend slip past it and historically just left
  // the window in an inconsistent state.
  useEffect(() => {
    function onUnhandledRejection(e: PromiseRejectionEvent) {
      console.error('[FinanceApp] unhandled promise rejection:', e.reason);
    }
    function onWindowError(e: ErrorEvent) {
      console.error('[FinanceApp] window error:', e.message, e.error);
    }
    window.addEventListener('unhandledrejection', onUnhandledRejection);
    window.addEventListener('error', onWindowError);
    return () => {
      window.removeEventListener('unhandledrejection', onUnhandledRejection);
      window.removeEventListener('error', onWindowError);
    };
  }, []);

  return (
    <FinanceErrorBoundary>
      <Routes>
        <Route index element={<Navigate to="/finance/dashboard" replace />} />
        <Route path="home" element={<Navigate to="/finance/dashboard" replace />} />
        <Route path="dashboard" element={<FinanceShell />} />
        <Route path="documents" element={<FinanceShell />} />
        <Route path="templates" element={<FinanceShell />} />
        <Route path="templates/:templateId" element={<TemplateDetail />} />
        <Route path="templates/:templateId/edit" element={<TemplateEditor />} />
        <Route path="templates/:templateId/fill" element={<TemplateFill />} />
        <Route path="envelopes/new" element={<EnvelopeNew />} />
        <Route path="envelopes/:id/prepare" element={<EnvelopePrepare />} />
        <Route path="envelopes/:id" element={<EnvelopeDetail />} />
        <Route path="*" element={<Navigate to="/finance/dashboard" replace />} />
      </Routes>
    </FinanceErrorBoundary>
  );
}
