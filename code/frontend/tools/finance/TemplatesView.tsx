import { useState, useCallback, useEffect, useRef } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  Plus, MagnifyingGlass, Scales, Receipt, House,
  IdentificationCard, Handshake, ShieldCheck, Warning, Bank,
  CloudArrowUp, X, Trash, FileText, Check, Folder, Funnel,
} from '@phosphor-icons/react';
import { supabase } from '@/lib/supabase';
import { useAuth } from '@/context/AuthContext';
import { toast } from 'sonner';
import { B, A, CARD_SHADOW, CARD_SHADOW_HOVER } from '@/theme/hybrid';
import {
  Badge, Button, IconButton, ConfirmationModal, ModalPortal, EmptyState, FilterChip, Popover,
} from './components/ui';
import {
  BUILT_IN_TEMPLATES, CATEGORY_LABELS,
  getCustomTemplates, saveCustomTemplate, deleteCustomTemplate,
  type BuiltInTemplate, type CustomTemplate,
} from './templates';
import { TemplateThumbnail } from './components/TemplateThumbnail';

export type TemplateSource = 'all' | 'mine' | 'builtin';
type CategoryFilter = BuiltInTemplate['category'] | 'all';

const ICON_MAP: Record<BuiltInTemplate['iconKey'], typeof Scales> = {
  Scales, Receipt, House, IdentificationCard, Handshake, ShieldCheck, Warning, Bank,
};

const SOURCE_OPTIONS: { value: TemplateSource; label: string }[] = [
  { value: 'all',     label: 'All' },
  { value: 'mine',    label: 'My templates' },
  { value: 'builtin', label: 'Library' },
];
const ALL_SOURCE_KEYS: TemplateSource[] = SOURCE_OPTIONS.map(o => o.value);

const CATEGORY_OPTIONS: { value: CategoryFilter; label: string }[] = [
  { value: 'all', label: 'All categories' },
  ...((Object.keys(CATEGORY_LABELS) as BuiltInTemplate['category'][]).map(cat => ({
    value: cat as CategoryFilter,
    label: CATEGORY_LABELS[cat],
  }))),
];

export default function TemplatesView() {
  const navigate = useNavigate();
  const { user } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();
  const [search, setSearch] = useState('');
  const [searchFocused, setSearchFocused] = useState(false);

  // ── Source filter (URL-synced) ────────────────────────────────────
  const initialSource = (searchParams.get('source') as TemplateSource) || 'all';
  const [source, setSource] = useState<TemplateSource>(
    ALL_SOURCE_KEYS.includes(initialSource) ? initialSource : 'all',
  );
  const [sourceOpen, setSourceOpen] = useState(false);
  const sourceBtnRef = useRef<HTMLButtonElement>(null);

  const [category, setCategory] = useState<CategoryFilter>('all');
  const [categoryOpen, setCategoryOpen] = useState(false);
  const categoryBtnRef = useRef<HTMLButtonElement>(null);
  const [customTemplates, setCustomTemplates] = useState<CustomTemplate[]>(getCustomTemplates);
  const [showCreate, setShowCreate] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<CustomTemplate | null>(null);

  // Sync ?source= so deep links and refresh round-trip the user's choice.
  useEffect(() => {
    const next = new URLSearchParams(searchParams);
    if (source === 'all') next.delete('source');
    else next.set('source', source);
    setSearchParams(next, { replace: true });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source]);

  const [newTitle, setNewTitle] = useState('');
  const [newDesc, setNewDesc] = useState('');
  const [newFile, setNewFile] = useState<File | null>(null);
  const [saving, setSaving] = useState(false);
  const [dragging, setDragging] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    function onCreate() { setShowCreate(true); }
    window.addEventListener('esig:create-template', onCreate);
    return () => window.removeEventListener('esig:create-template', onCreate);
  }, []);

  // Filter pipeline
  const lowerSearch = search.toLowerCase();
  const matchesSearch = (title: string, description: string, categoryLabel?: string) =>
    !lowerSearch ||
    title.toLowerCase().includes(lowerSearch) ||
    description.toLowerCase().includes(lowerSearch) ||
    (categoryLabel ? categoryLabel.toLowerCase().includes(lowerSearch) : false);

  const filteredBuiltIn = BUILT_IN_TEMPLATES.filter(t => {
    if (source === 'mine') return false;
    if (category !== 'all' && t.category !== category) return false;
    return matchesSearch(t.title, t.description, CATEGORY_LABELS[t.category]);
  });
  const filteredCustom = customTemplates.filter(t => {
    if (source === 'builtin') return false;
    return matchesSearch(t.title, t.description || t.pdfName);
  });

  function handleUseTemplate(id: string) {
    navigate(`/finance/templates/${id}`);
  }

  const isAcceptedFile = (f: File): 'docx' | 'pdf' | null => {
    const lower = f.name.toLowerCase();
    if (lower.endsWith('.docx')) return 'docx';
    if (f.type === 'application/pdf' || lower.endsWith('.pdf')) return 'pdf';
    return null;
  };

  const onDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setDragging(false);
    const f = e.dataTransfer.files[0];
    if (!f) return;
    if (isAcceptedFile(f)) setNewFile(f);
    else toast.error('Please upload a .docx or .pdf file');
  }, []);

  async function handleSaveTemplate() {
    if (!newTitle.trim() || !newFile || !user) return;
    const kind = isAcceptedFile(newFile);
    if (!kind) { toast.error('Unsupported file type — use .docx or .pdf'); return; }
    setSaving(true);
    try {
      const id = crypto.randomUUID();
      const ext = kind === 'docx' ? 'docx' : 'pdf';
      const contentType = kind === 'docx'
        ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
        : 'application/pdf';
      const storagePath = `templates/${user.id}/${id}/template.${ext}`;
      const { error } = await supabase.storage
        .from('sign-documents')
        .upload(storagePath, newFile, { contentType, upsert: true });
      if (error) throw new Error(error.message);
      const template: CustomTemplate = {
        id,
        title: newTitle.trim(),
        description: newDesc.trim(),
        pdfName: newFile.name,
        storagePath,
        kind,
        createdAt: new Date().toISOString(),
      };
      saveCustomTemplate(template);
      setCustomTemplates(getCustomTemplates());
      setShowCreate(false);
      setNewTitle(''); setNewDesc(''); setNewFile(null);
      toast.success('Template saved!');
      window.dispatchEvent(new CustomEvent('esig:templates-changed'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save template');
    } finally {
      setSaving(false);
    }
  }

  function runDeleteCustom() {
    if (!confirmDelete) return;
    deleteCustomTemplate(confirmDelete.id);
    setCustomTemplates(getCustomTemplates());
    setConfirmDelete(null);
    toast.success('Template deleted');
    window.dispatchEvent(new CustomEvent('esig:templates-changed'));
  }

  const showCustom = filteredCustom.length > 0 && source !== 'builtin';
  const showBuiltIn = filteredBuiltIn.length > 0 && source !== 'mine';

  const customCount = customTemplates.length;
  const builtInCount = BUILT_IN_TEMPLATES.length;
  const allCount = customCount + builtInCount;
  const sourceCount = (s: TemplateSource) =>
    s === 'mine' ? customCount : s === 'builtin' ? builtInCount : allCount;

  const searchFilterActive = search.trim().length > 0;
  const sourceFilterActive = source !== 'all';
  const categoryFilterActive = category !== 'all';
  const anyInlineFilterActive = searchFilterActive || sourceFilterActive || categoryFilterActive;

  function clearInlineFilters() {
    setSearch('');
    setSource('all');
    setCategory('all');
  }

  return (
    <div className="px-7 py-5 flex flex-col gap-4">
      <p
        className="text-[13px] font-medium leading-snug"
        style={{ color: B.textSoft, animation: 'fadeUp 0.3s ease-out' }}
      >
        Reusable document templates — pick one to send, or upload your own.
      </p>

      {/* Toolbar: search + source + category */}
      <div className="flex items-center gap-3">
        <div
          className="flex-1 flex items-center gap-2 px-3 h-9 rounded-xl transition-all duration-150"
          style={{
            background: searchFocused ? '#fff' : B.warm,
            border: searchFocused ? `1.5px solid ${A.main}` : `1px solid ${B.border}`,
            boxShadow: searchFocused ? `0 0 0 3px ${A.glow}` : 'none',
            maxWidth: 420,
          }}
        >
          <MagnifyingGlass size={14} style={{ color: searchFocused ? A.main : B.textFaint }} />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onFocus={() => setSearchFocused(true)}
            onBlur={() => setSearchFocused(false)}
            placeholder="Search templates by name or category…"
            className="flex-1 bg-transparent text-[13px] outline-none placeholder:text-[#b4b9c6]"
            style={{ color: B.text }}
          />
          {search && (
            <button
              onClick={() => setSearch('')}
              className="inline-flex items-center justify-center w-4 h-4 rounded cursor-pointer"
              aria-label="Clear search"
              style={{ color: B.textFade }}
            >
              <X size={11} weight="bold" />
            </button>
          )}
        </div>

        <FilterChip
          ref={sourceBtnRef}
          label="Source"
          leadingIcon={<Funnel size={12} weight="bold" />}
          value={source === 'all' ? null : (SOURCE_OPTIONS.find(o => o.value === source)?.label ?? null)}
          onClick={() => setSourceOpen(true)}
          onClear={source !== 'all' ? () => setSource('all') : undefined}
        />
        <Popover open={sourceOpen} onClose={() => setSourceOpen(false)} anchorRef={sourceBtnRef} width={220}>
          <div className="py-1">
            {SOURCE_OPTIONS.map(opt => {
              const isActive = opt.value === source;
              const c = sourceCount(opt.value);
              return (
                <button
                  key={opt.value}
                  onClick={() => { setSource(opt.value); setSourceOpen(false); }}
                  className="w-full flex items-center justify-between gap-2 px-3 py-2 text-[13px] font-semibold cursor-pointer transition-colors text-left"
                  style={{ color: isActive ? A.text : B.textMid }}
                  onMouseEnter={(e) => (e.currentTarget.style.background = 'rgba(0,0,0,0.04)')}
                  onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
                >
                  <span className="flex items-center gap-2">
                    {opt.label}
                    {c > 0 && (
                      <span
                        className="text-[11px] font-bold tabular-nums px-1.5 py-0.5 rounded-md"
                        style={{
                          background: isActive ? A.soft : B.warm,
                          color: isActive ? A.text : B.textFade,
                        }}
                      >
                        {c}
                      </span>
                    )}
                  </span>
                  {isActive && <Check size={12} weight="bold" style={{ color: A.main }} />}
                </button>
              );
            })}
          </div>
        </Popover>

        {source !== 'mine' && (
          <>
            <FilterChip
              ref={categoryBtnRef}
              label="Category"
              leadingIcon={<Folder size={12} weight="bold" />}
              value={category === 'all' ? null : (CATEGORY_LABELS[category] ?? null)}
              onClick={() => setCategoryOpen(true)}
              onClear={category !== 'all' ? () => setCategory('all') : undefined}
            />
            <Popover open={categoryOpen} onClose={() => setCategoryOpen(false)} anchorRef={categoryBtnRef} width={200}>
              <div className="py-1">
                {CATEGORY_OPTIONS.map(opt => (
                  <button
                    key={opt.value}
                    onClick={() => { setCategory(opt.value); setCategoryOpen(false); }}
                    className="w-full flex items-center justify-between gap-2 px-3 py-2 text-[13px] font-semibold cursor-pointer transition-colors text-left"
                    style={{ color: opt.value === category ? A.text : B.textMid }}
                    onMouseEnter={(e) => (e.currentTarget.style.background = 'rgba(0,0,0,0.04)')}
                    onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
                  >
                    {opt.label}
                    {opt.value === category && <Check size={12} weight="bold" style={{ color: A.main }} />}
                  </button>
                ))}
              </div>
            </Popover>
          </>
        )}

        {anyInlineFilterActive && (
          <button
            onClick={clearInlineFilters}
            className="text-[12.5px] font-semibold cursor-pointer transition-colors px-2 h-9 rounded-lg"
            style={{ color: B.textFade, background: 'transparent', border: 'none' }}
            onMouseEnter={(e) => (e.currentTarget.style.color = B.text)}
            onMouseLeave={(e) => (e.currentTarget.style.color = B.textFade)}
          >
            Clear
          </button>
        )}
      </div>

      {/* ── My Templates (rendered first) ─── */}
      {showCustom && (
        <>
          <div className="flex items-center justify-between mt-1">
            <span className="text-[11px] font-bold uppercase tracking-wide" style={{ color: B.textFaint }}>
              My templates
            </span>
            <span className="text-[11px] font-bold tabular-nums" style={{ color: B.textFaint }}>
              {filteredCustom.length}
            </span>
          </div>
          <div className="grid gap-3" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))' }}>
            {filteredCustom.map(t => (
              <button
                key={t.id}
                type="button"
                onClick={() => handleUseTemplate(t.id)}
                className="rounded-[16px] overflow-hidden text-left transition-all duration-300 cursor-pointer"
                style={{
                  background: '#fff',
                  border: `1px solid ${B.borderCard}`,
                  boxShadow: CARD_SHADOW,
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.boxShadow = CARD_SHADOW_HOVER;
                  e.currentTarget.style.transform = 'translateY(-2px)';
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.boxShadow = CARD_SHADOW;
                  e.currentTarget.style.transform = 'translateY(0)';
                }}
              >
                <div className="p-3 pb-0">
                  <TemplateThumbnail template={{ custom: t }} />
                </div>
                <div className="p-3 flex flex-col gap-1">
                  <div className="flex items-start justify-between gap-2">
                    <h3 className="text-[13.5px] font-bold leading-tight truncate" style={{ color: B.text }}>
                      {t.title}
                    </h3>
                    <span onClick={(e) => e.stopPropagation()} className="shrink-0">
                      <IconButton label="Delete template" variant="danger" size="sm"
                        onClick={(e) => { e.stopPropagation(); setConfirmDelete(t); }}>
                        <Trash size={13} weight="bold" />
                      </IconButton>
                    </span>
                  </div>
                  <p className="text-[11.5px] line-clamp-2" style={{ color: B.textFade }}>
                    {t.description || t.pdfName}
                  </p>
                  <div className="flex items-center gap-1.5 mt-1">
                    <Badge variant="neutral" uppercase className="text-[10px]">
                      {t.kind === 'docx' ? 'DOCX' : 'PDF'}
                    </Badge>
                    <Badge variant="accent" uppercase className="text-[10px]">Custom</Badge>
                  </div>
                </div>
              </button>
            ))}
          </div>
        </>
      )}

      {/* ── Built-in templates ─── */}
      {showBuiltIn && (
        <>
          <div className="flex items-center justify-between mt-1">
            <span className="text-[11px] font-bold uppercase tracking-wide" style={{ color: B.textFaint }}>
              Template library
            </span>
            <span className="text-[11px] font-bold tabular-nums" style={{ color: B.textFaint }}>
              {filteredBuiltIn.length}
            </span>
          </div>
          <div className="grid gap-3" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))' }}>
            {filteredBuiltIn.map(t => {
              const Icon = ICON_MAP[t.iconKey];
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => handleUseTemplate(t.id)}
                  className="rounded-[16px] overflow-hidden text-left transition-all duration-300 cursor-pointer"
                  style={{
                    background: '#fff',
                    border: `1px solid ${B.borderCard}`,
                    boxShadow: CARD_SHADOW,
                  }}
                  onMouseEnter={(e) => {
                    e.currentTarget.style.boxShadow = CARD_SHADOW_HOVER;
                    e.currentTarget.style.transform = 'translateY(-2px)';
                  }}
                  onMouseLeave={(e) => {
                    e.currentTarget.style.boxShadow = CARD_SHADOW;
                    e.currentTarget.style.transform = 'translateY(0)';
                  }}
                >
                  <div className="p-3 pb-0">
                    <TemplateThumbnail template={{ builtIn: t }} />
                  </div>
                  <div className="p-3 flex flex-col gap-1">
                    <div className="flex items-center gap-2">
                      <Icon size={14} weight="duotone" style={{ color: B.textMid }} />
                      <h3 className="text-[13.5px] font-bold leading-tight truncate" style={{ color: B.text }}>
                        {t.title}
                      </h3>
                    </div>
                    <p className="text-[11.5px] line-clamp-2" style={{ color: B.textFade }}>
                      {t.description}
                    </p>
                    <div className="flex items-center gap-1.5 mt-1">
                      <Badge variant="neutral" uppercase className="text-[10px]">
                        {CATEGORY_LABELS[t.category]}
                      </Badge>
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        </>
      )}

      {/* Empty state */}
      {!showCustom && !showBuiltIn && (
        <EmptyState
          icon={<FileText size={28} weight="duotone" />}
          title="No templates found"
          body={search
            ? 'Try a different search.'
            : source === 'mine'
              ? "You haven't saved any custom templates yet."
              : 'No templates match these filters.'}
          primary={source === 'mine' || !search ? (
            <Button onClick={() => setShowCreate(true)} variant="primary" size="sm"
              leadingIcon={<Plus size={13} weight="bold" />}>
              Create Template
            </Button>
          ) : (
            <Button onClick={() => setSearch('')} variant="secondary" size="sm">
              Clear search
            </Button>
          )}
        />
      )}

      {/* Create modal */}
      {showCreate && (
        <ModalPortal>
        <div className="absolute inset-0 z-50 flex items-center justify-center p-4"
          style={{ background: 'rgba(0,0,0,0.45)', animation: 'fadeIn 0.15s ease-out' }}
          onClick={() => setShowCreate(false)}
        >
          <div
            className="rounded-2xl p-6 w-full max-w-lg flex flex-col gap-4"
            style={{
              background: B.bg,
              border: `1px solid ${B.border}`,
              boxShadow: '0 24px 80px rgba(0,0,0,0.15)',
              animation: 'fadeInScale 0.18s ease-out',
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h2 className="text-[20px] font-extrabold" style={{ color: B.text }}>Create Template</h2>
              <IconButton label="Close" variant="ghost" size="sm"
                onClick={() => { setShowCreate(false); setNewTitle(''); setNewDesc(''); setNewFile(null); }}>
                <X size={16} weight="bold" />
              </IconButton>
            </div>

            <div>
              <label className="text-[12px] font-bold uppercase tracking-wide" style={{ color: B.textFade }}>
                Template Name <span style={{ color: '#a05050' }}>*</span>
              </label>
              <input
                type="text"
                value={newTitle}
                onChange={(e) => setNewTitle(e.target.value)}
                placeholder="e.g. My Custom NDA"
                className="w-full mt-1.5 px-3.5 py-2.5 rounded-xl text-[13px] outline-none transition-all"
                style={{ background: B.warm, border: `1px solid ${B.border}`, color: B.text }}
              />
            </div>

            <div>
              <label className="text-[12px] font-bold uppercase tracking-wide" style={{ color: B.textFade }}>
                Description
              </label>
              <textarea
                value={newDesc}
                onChange={(e) => setNewDesc(e.target.value)}
                placeholder="Brief description of what this template is for…"
                rows={3}
                className="w-full mt-1.5 px-3.5 py-2.5 rounded-xl text-[13px] outline-none transition-all resize-none"
                style={{ background: B.warm, border: `1px solid ${B.border}`, color: B.text }}
              />
            </div>

            <div>
              <label className="text-[12px] font-bold uppercase tracking-wide" style={{ color: B.textFade }}>
                Document File <span style={{ color: '#a05050' }}>*</span>
              </label>
              <div
                onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
                onDragLeave={() => setDragging(false)}
                onDrop={onDrop}
                onClick={() => !newFile && fileRef.current?.click()}
                className="mt-1.5 border-2 border-dashed rounded-xl p-6 text-center transition-all duration-200 cursor-pointer"
                style={{
                  borderColor: newFile ? A.main : dragging ? A.main : B.sand,
                  background: newFile ? A.soft : dragging ? A.soft : 'transparent',
                }}
              >
                {newFile ? (
                  <div className="flex items-center justify-center gap-2">
                    <FileText size={18} style={{ color: A.main }} />
                    <span className="text-[13px] font-medium" style={{ color: B.text }}>{newFile.name}</span>
                    <IconButton label="Remove file" variant="ghost" size="sm"
                      onClick={(e) => { e.stopPropagation(); setNewFile(null); }}>
                      <X size={14} weight="bold" />
                    </IconButton>
                  </div>
                ) : (
                  <>
                    <CloudArrowUp size={28} style={{ color: B.textFaint }} />
                    <p className="text-[13px] font-medium mt-1" style={{ color: B.textMid }}>
                      Drag &amp; drop a .docx or .pdf, or click to browse
                    </p>
                    <p className="text-[11px] mt-0.5" style={{ color: B.textFaint }}>
                      DOCX opens in the editor; PDF goes straight to field placement
                    </p>
                  </>
                )}
              </div>
              <input ref={fileRef} type="file" accept=".docx,.pdf" className="hidden" onChange={(e) => {
                const f = e.target.files?.[0];
                if (!f) return;
                if (isAcceptedFile(f)) setNewFile(f);
                else toast.error('Please upload a .docx or .pdf file');
              }} />
            </div>

            <Button
              disabled={!newTitle.trim() || !newFile || saving}
              onClick={handleSaveTemplate}
              variant="primary"
              fullWidth
            >
              {saving ? 'Saving…' : 'Save Template'}
            </Button>
          </div>
        </div>
        </ModalPortal>
      )}

      <ConfirmationModal
        open={!!confirmDelete}
        title="Delete this template?"
        body={<>This will remove <strong>{confirmDelete?.title}</strong> from your custom templates. The underlying file in Storage is kept; existing documents are unaffected.</>}
        confirmLabel="Delete template"
        variant="danger"
        onConfirm={runDeleteCustom}
        onCancel={() => setConfirmDelete(null)}
      />
    </div>
  );
}
