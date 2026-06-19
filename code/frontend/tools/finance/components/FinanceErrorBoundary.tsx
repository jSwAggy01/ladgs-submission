import { Component, type ErrorInfo, type ReactNode } from 'react';
import { ArrowLeft, Warning } from '@phosphor-icons/react';
import { B, A } from '@/theme/hybrid';

// Last-resort safety net for the E-Signatures tool. Without an error
// boundary, any uncaught React render error unmounts the whole tree and
// leaves the Electron window visibly blank — symptom users describe as
// "the app crashed but the window is still there, just invisible." This
// catches those errors, surfaces the message so QA can screenshot it,
// and offers a one-click recovery back to the document list.
//
// Scope is intentionally narrow: this wraps the finance/* routes only.
// A renderer-wide boundary would sit at App.tsx but that lives outside
// the finance-tool sandbox (CLAUDE.local.md). Wrapping at the tool level
// catches every crash inside Documents / Templates / Envelope flows
// without touching the parent shell.

interface Props {
  children: ReactNode;
}

interface State {
  error: Error | null;
  info: ErrorInfo | null;
}

export class FinanceErrorBoundary extends Component<Props, State> {
  state: State = { error: null, info: null };

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    // Log to the renderer console so DevTools picks it up with full
    // stack trace + component stack. The componentStack in info is
    // especially useful for narrowing the source component.
    console.error('[FinanceErrorBoundary] caught render error', error, info);
    this.setState({ info });
  }

  private handleReset = () => {
    this.setState({ error: null, info: null });
  };

  private handleBackToDocuments = () => {
    this.setState({ error: null, info: null });
    // Hard hash navigation so any in-flight Promises in the broken
    // route get a clean slate. HashRouter, not BrowserRouter.
    window.location.hash = '#/finance/documents';
  };

  render(): ReactNode {
    if (!this.state.error) return this.props.children;

    const err = this.state.error;
    const message = err.message || 'Unknown error';
    const stack = err.stack ?? '';
    const componentStack = this.state.info?.componentStack ?? '';

    return (
      <div
        className="absolute inset-0 overflow-y-auto p-8 flex items-start justify-center"
        style={{ background: B.bg }}
      >
        <div
          className="w-full max-w-2xl rounded-2xl p-8 flex flex-col gap-5 mt-6"
          style={{ background: '#fff', border: `1px solid ${B.borderCard}` }}
        >
          <div className="flex items-center gap-3">
            <div
              className="w-11 h-11 rounded-full flex items-center justify-center shrink-0"
              style={{ background: 'rgba(160,80,80,0.10)', border: '1px solid rgba(160,80,80,0.22)' }}
            >
              <Warning size={20} weight="bold" style={{ color: '#a05050' }} />
            </div>
            <div>
              <h1 className="text-[18px] font-extrabold" style={{ color: B.text, letterSpacing: '-0.01em' }}>
                Something went wrong
              </h1>
              <p className="text-[13px] mt-0.5" style={{ color: B.textFade }}>
                The E-Signatures view hit an unexpected error. Your data was not lost.
              </p>
            </div>
          </div>

          <div
            className="rounded-xl p-3 text-[12.5px] font-mono"
            style={{
              background: '#fafaf9',
              border: `1px solid ${B.border}`,
              color: B.text,
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
            }}
          >
            {message}
          </div>

          {stack && (
            <details className="text-[11.5px]" style={{ color: B.textFade }}>
              <summary className="cursor-pointer font-semibold" style={{ color: B.textMid }}>
                Stack trace (share with engineering)
              </summary>
              <pre
                className="mt-2 rounded-lg p-3 overflow-x-auto"
                style={{ background: '#fafaf9', border: `1px solid ${B.border}`, color: B.textMid, fontSize: 11, lineHeight: 1.5 }}
              >{stack}{componentStack ? `\n\nComponent stack:${componentStack}` : ''}</pre>
            </details>
          )}

          <div className="flex items-center gap-2 mt-2">
            <button
              type="button"
              onClick={this.handleBackToDocuments}
              className="flex items-center gap-2 px-4 py-2.5 rounded-lg text-[13px] font-semibold cursor-pointer transition-colors"
              style={{ background: A.main, color: '#fff', border: `1px solid ${A.main}` }}
              onMouseEnter={e => (e.currentTarget.style.opacity = '0.92')}
              onMouseLeave={e => (e.currentTarget.style.opacity = '1')}
            >
              <ArrowLeft size={14} weight="bold" /> Back to Documents
            </button>
            <button
              type="button"
              onClick={this.handleReset}
              className="px-4 py-2.5 rounded-lg text-[13px] font-semibold cursor-pointer transition-colors"
              style={{ background: 'transparent', color: B.textMid, border: `1px solid ${B.border}` }}
              onMouseEnter={e => (e.currentTarget.style.background = 'rgba(0,0,0,0.04)')}
              onMouseLeave={e => (e.currentTarget.style.background = 'transparent')}
            >
              Try again
            </button>
          </div>
        </div>
      </div>
    );
  }
}
