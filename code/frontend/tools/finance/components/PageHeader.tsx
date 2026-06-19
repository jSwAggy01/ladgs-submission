import { useLocation, useNavigate } from 'react-router-dom';
import { Plus } from '@phosphor-icons/react';
import { B } from '@/theme/hybrid';
import { Button } from './ui';

// Per-page chrome that lives at the top of the content area, to the right of
// the sidebar. Holds the active page title on the left, and the contextual
// default CTA on the right. App-level branding and the Gmail connection chip
// both live inside the sidebar (see FinanceShell), not here.
interface PageHeaderProps {
  title: string;
  ctaSlot?: React.ReactNode;
}

function activeTabFromPath(pathname: string): 'documents' | 'templates' | 'other' {
  if (pathname.startsWith('/finance/templates')) return 'templates';
  if (pathname.startsWith('/finance/documents') || pathname.startsWith('/finance/envelopes')) return 'documents';
  return 'other';
}

export function PageHeader({ title, ctaSlot }: PageHeaderProps) {
  const location = useLocation();
  const navigate = useNavigate();

  const active = activeTabFromPath(location.pathname);

  const defaultCta = (() => {
    if (active === 'documents') {
      return (
        <Button
          onClick={() => navigate('/finance/envelopes/new')}
          variant="primary"
          size="sm"
          leadingIcon={<Plus size={13} weight="bold" />}
        >
          Send for signature
        </Button>
      );
    }
    if (active === 'templates') {
      return (
        <Button
          onClick={() => window.dispatchEvent(new CustomEvent('esig:create-template'))}
          variant="primary"
          size="sm"
          leadingIcon={<Plus size={13} weight="bold" />}
        >
          Create template
        </Button>
      );
    }
    return null;
  })();

  return (
    <header
      className="flex-shrink-0 flex items-center gap-4 px-7 h-[64px]"
      style={{ background: B.bg, borderBottom: `1px solid ${B.sand}` }}
    >
      <h1
        className="text-[24px] font-extrabold leading-none"
        style={{ color: B.text, letterSpacing: '-0.03em' }}
      >
        {title}
      </h1>

      <div className="flex-1" />

      {(ctaSlot ?? defaultCta) && (
        <div className="flex items-center">{ctaSlot ?? defaultCta}</div>
      )}
    </header>
  );
}
