import { useLocation, useNavigate } from 'react-router-dom';
import { House, FolderOpen, FileText, PencilLine, type Icon } from '@phosphor-icons/react';
import { B, A } from '@/theme/hybrid';
import { PageHeader } from './components/PageHeader';
import { GmailConnectionChip } from './components/GmailConnectionChip';
import { GmailSendPermissionBanner } from './components/GmailSendPermissionBanner';
import DashboardView from './DashboardView';
import DocumentsView from './DocumentsView';
import TemplatesView from './TemplatesView';

type Section = 'dashboard' | 'documents' | 'templates';

function sectionFromPath(pathname: string): Section {
  if (pathname.startsWith('/finance/templates')) return 'templates';
  if (pathname.startsWith('/finance/documents')) return 'documents';
  return 'dashboard';
}

const PAGE_TITLES: Record<Section, string> = {
  dashboard: 'Dashboard',
  documents: 'Documents',
  templates: 'Templates',
};

// ─── Shell ───────────────────────────────────────────────────────────────────
// Three regions, each with a clear job:
//   • Sidebar (B.warm, full-height) — persistent chrome, "where am I"
//   • PageHeader (white, content-level) — page identity, "what am I doing"
//   • Content body (B.bg) — the actual figure
//
// Views own their state, URL sync, counts, and toolbars. The shell only
// arranges layout, drives the active section from the URL, and supplies the
// page title to PageHeader.
export default function FinanceShell() {
  const navigate = useNavigate();
  const location = useLocation();
  const activeSection = sectionFromPath(location.pathname);

  return (
    <div className="absolute inset-0 flex" style={{ background: B.bg }}>
      {/* ── Sidebar (full-height, contains brand + nav) ─────────────── */}
      <aside
        className="flex-shrink-0 flex flex-col"
        style={{ width: 220, background: B.warm, borderRight: `1px solid ${B.sand}` }}
      >
        {/* Brand — no divider; the warm bg flows continuously into the nav.
            Height matches the content-side PageHeader so the top edges align. */}
        <div className="flex items-center gap-2.5 px-4 h-[64px]">
          <div
            className="flex items-center justify-center rounded-[10px] shrink-0"
            style={{ width: 32, height: 32, background: A.gradient, boxShadow: '0 3px 10px rgba(224,119,46,0.28)' }}
          >
            <PencilLine size={17} weight="fill" color="#fff" />
          </div>
          <span
            className="text-[18px] font-extrabold truncate"
            style={{ color: B.text, letterSpacing: '-0.025em' }}
          >
            E-Signatures
          </span>
        </div>

        {/* Gmail connection — directly under the brand. A divider below it
            sets it apart from the nav so it reads as connection status, not a
            fourth tab (the chip otherwise looked like a nav item). */}
        <div className="px-2 pt-3 pb-3" style={{ borderBottom: `1px solid ${B.sand}` }}>
          <GmailConnectionChip />
        </div>

        {/* Nav */}
        <nav className="flex flex-col gap-0.5 pt-3 px-2">
          <SidebarNavItem
            label="Dashboard"
            icon={House}
            active={activeSection === 'dashboard'}
            onClick={() => navigate('/finance/dashboard')}
          />
          <SidebarNavItem
            label="Documents"
            icon={FolderOpen}
            active={activeSection === 'documents'}
            onClick={() => navigate('/finance/documents')}
          />
          <SidebarNavItem
            label="Templates"
            icon={FileText}
            active={activeSection === 'templates'}
            onClick={() => navigate('/finance/templates')}
          />
        </nav>

        <div className="flex-1" />
      </aside>

      {/* ── Content column ──────────────────────────────────────────── */}
      <div className="flex-1 min-w-0 flex flex-col">
        <PageHeader title={PAGE_TITLES[activeSection]} />
        {/* Gmail "linked but can't send" notice — surfaced on every main page,
            not just the place-fields screen, so the permission gap isn't easy
            to miss (mirrors the Email tool). */}
        <GmailSendPermissionBanner />
        <main
          className="flex-1 overflow-y-auto scrollbar-none relative"
          style={{
            backgroundImage:
              'radial-gradient(ellipse 90% 50% at 50% 0%, rgba(224,119,46,0.045) 0%, rgba(224,119,46,0) 60%)',
          }}
        >
          {activeSection === 'dashboard' && <DashboardView />}
          {activeSection === 'documents' && <DocumentsView />}
          {activeSection === 'templates' && <TemplatesView />}
        </main>
      </div>
    </div>
  );
}

// ─── Sidebar nav item ────────────────────────────────────────────────────────

interface SidebarNavItemProps {
  label: string;
  icon: Icon;
  active: boolean;
  onClick: () => void;
}

function SidebarNavItem({ label, icon: Icon, active, onClick }: SidebarNavItemProps) {
  return (
    <button
      onClick={onClick}
      className="flex items-center gap-2.5 cursor-pointer transition-all duration-150 text-left relative active:scale-[0.98] rounded-[8px]"
      style={{
        padding: '8px 12px',
        background: active ? '#fff' : 'transparent',
        color: active ? A.text : B.textMid,
        fontSize: 13,
        fontWeight: 600,
        border: 'none',
        boxShadow: active
          ? '0 1px 2px rgba(0,0,0,0.04), 0 4px 14px rgba(224,119,46,0.06)'
          : 'none',
      }}
      onMouseEnter={(e) => { if (!active) e.currentTarget.style.background = 'rgba(255,255,255,0.55)'; }}
      onMouseLeave={(e) => { if (!active) e.currentTarget.style.background = 'transparent'; }}
    >
      <Icon
        size={15}
        weight={active ? 'fill' : 'regular'}
        style={{ color: active ? A.main : B.textFade, flexShrink: 0 }}
      />
      <span className="flex-1 truncate">{label}</span>
    </button>
  );
}
