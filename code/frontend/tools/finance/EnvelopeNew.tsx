import { useState, useCallback, useRef, useEffect } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import {
  ArrowLeft, ArrowRight, CloudArrowUp, X, Plus, Trash,
  CircleNotch, FileText, FilePdf, EnvelopeSimple, UsersThree, PencilLine,
} from '@phosphor-icons/react';
import { supabase } from '@/lib/supabase';
import { useAuth } from '@/context/AuthContext';
import { useOrg } from '@/context/OrgContext';
import { toast } from 'sonner';
import { B, A, CARD_SHADOW } from '@/theme/hybrid';
import { Button, IconButton } from './components/ui';
import { clearTemplateEditorCache } from './template-editor/editorCache';

interface Recipient {
  id: string;
  name: string;
  email: string;
  role: 'signer' | 'cc';
}

const STEPS = [
  { num: 1, label: 'Document', icon: FilePdf },
  { num: 2, label: 'Recipients', icon: UsersThree },
  { num: 3, label: 'Place fields', icon: PencilLine },
] as const;

function isValidEmail(s: string) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s.trim());
}

export default function EnvelopeNew() {
  const navigate = useNavigate();
  const location = useLocation();
  const { user } = useAuth();
  const { currentOrg } = useOrg();

  const templateState = location.state as {
    templateId?: string;
    templateTitle?: string;
    templateMessage?: string;
    templateFile?: File;
    templateFileName?: string;
    templatePdfBytes?: Uint8Array;
  } | null;

  const fromDocxTemplate = !!templateState?.templatePdfBytes;

  // When arriving from the DOCX editor, synthesize a File so the rest of the
  // flow (upload, sign_documents, EnvelopePrepare) works unchanged.
  const initialFile: File | null = (() => {
    if (templateState?.templatePdfBytes) {
      const blob = new Blob([templateState.templatePdfBytes as BlobPart], { type: 'application/pdf' });
      return new File([blob], templateState.templateFileName || 'template.pdf', { type: 'application/pdf' });
    }
    return templateState?.templateFile ?? null;
  })();

  const [step, setStep] = useState<1 | 2>(fromDocxTemplate ? 2 : 1);
  const [title, setTitle] = useState(templateState?.templateTitle ?? '');
  const [message, setMessage] = useState(templateState?.templateMessage ?? '');
  const [file, setFile] = useState<File | null>(initialFile);
  const [dragging, setDragging] = useState(false);
  const [recipients, setRecipients] = useState<Recipient[]>([
    { id: crypto.randomUUID(), name: '', email: '', role: 'signer' },
  ]);
  const [saving, setSaving] = useState(false);
  // Per-stage label shown on the submit button so the user sees what's
  // happening during the (network-bound) create — the PDF upload in
  // particular can take a few seconds and a bare "Creating…" reads as stuck.
  const [createStage, setCreateStage] = useState('');
  const [touched, setTouched] = useState<Record<string, { name?: boolean; email?: boolean }>>({});
  const fileInputRef = useRef<HTMLInputElement>(null);

  // ── Contacts autocomplete (parity with the Email tool) ──────────────────
  // Recipient name/email fields suggest existing org contacts; picking one
  // cross-fills the paired field. Loaded once per org, capped for safety.
  const [contacts, setContacts] = useState<{ name: string; email: string }[]>([]);
  useEffect(() => {
    if (!currentOrg) return;
    let cancelled = false;
    (async () => {
      const { data, error } = await supabase
        .from('kit_contacts')
        .select('email, first_name, last_name')
        .eq('org_id', currentOrg.id)
        .order('created_at', { ascending: false })
        .limit(1000);
      if (cancelled || error || !data) return;
      const list = (data as { email: string | null; first_name: string | null; last_name: string | null }[])
        .filter(c => !!c.email)
        .map(c => ({
          email: c.email as string,
          name: [c.first_name, c.last_name].filter(Boolean).join(' ').trim(),
        }));
      setContacts(list);
    })();
    return () => { cancelled = true; };
  }, [currentOrg]);

  const onDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setDragging(false);
    const dropped = e.dataTransfer.files[0];
    if (dropped?.type === 'application/pdf') {
      setFile(dropped);
      // Auto-fill title from the filename if empty (drops the extension + cleans separators).
      if (!title.trim()) {
        const base = dropped.name.replace(/\.pdf$/i, '').replace(/[-_]+/g, ' ').trim();
        if (base) setTitle(base);
      }
    } else toast.error('Please upload a PDF file');
  }, [title]);

  function pickFile(f: File | null) {
    setFile(f);
    if (f && !title.trim()) {
      const base = f.name.replace(/\.pdf$/i, '').replace(/[-_]+/g, ' ').trim();
      if (base) setTitle(base);
    }
  }

  function addRecipient() {
    setRecipients(r => [...r, { id: crypto.randomUUID(), name: '', email: '', role: 'signer' }]);
  }
  function removeRecipient(id: string) {
    if (recipients.length === 1) return;
    setRecipients(r => r.filter(rec => rec.id !== id));
  }
  function updateRecipient(id: string, field: keyof Recipient, value: string) {
    setRecipients(r => r.map(rec => rec.id === id ? { ...rec, [field]: value } : rec));
  }
  // When the typed/selected email matches a known contact, auto-fill the name
  // (only if the name is still blank, so we never clobber what the user typed).
  function handleEmailChange(id: string, value: string) {
    const match = contacts.find(c => c.email.toLowerCase() === value.trim().toLowerCase());
    setRecipients(r => r.map(rec =>
      rec.id === id
        ? { ...rec, email: value, name: match && match.name && !rec.name.trim() ? match.name : rec.name }
        : rec));
  }
  // Symmetric: selecting a contact by name fills the email if blank.
  function handleNameChange(id: string, value: string) {
    const match = contacts.find(c => c.name && c.name.toLowerCase() === value.trim().toLowerCase());
    setRecipients(r => r.map(rec =>
      rec.id === id
        ? { ...rec, name: value, email: match && !rec.email.trim() ? match.email : rec.email }
        : rec));
  }
  function markTouched(id: string, field: 'name' | 'email') {
    setTouched(t => ({ ...t, [id]: { ...(t[id] ?? {}), [field]: true } }));
  }

  function canProceedStep1() {
    return title.trim() && file;
  }
  function canProceedStep2() {
    return recipients.every(r => r.name.trim() && isValidEmail(r.email));
  }

  async function handleCreate() {
    if (!user || !file || !currentOrg) return;
    setSaving(true);
    setCreateStage('Creating document…');
    // Track which step we were on when something blew up so the surfaced
    // error tells the user (and us, in console logs) where to look. The
    // raw "TypeError: Failed to fetch" message that surfaces during a
    // network error is otherwise context-free.
    let step: 'envelope insert' | 'PDF upload' | 'document insert' | 'recipients insert' | 'audit log' = 'envelope insert';
    try {
      const { data: env, error: envErr } = await supabase
        .from('sign_envelopes')
        .insert({ user_id: user.id, org_id: currentOrg.id, title, message: message || null, status: 'draft' })
        .select()
        .single();
      if (envErr || !env) throw new Error(`Document creation failed: ${envErr?.message ?? 'unknown'}`);

      step = 'PDF upload';
      setCreateStage('Uploading PDF…');
      const filePath = `${user.id}/${env.id}/original.pdf`;
      const { error: uploadErr } = await supabase.storage
        .from('sign-documents')
        .upload(filePath, file, { contentType: 'application/pdf', upsert: true });
      if (uploadErr) throw new Error(`PDF upload failed: ${uploadErr.message}`);

      step = 'document insert';
      setCreateStage('Saving details…');
      const { data: doc, error: docErr } = await supabase
        .from('sign_documents')
        .insert({ envelope_id: env.id, org_id: currentOrg.id, name: file.name, storage_path: filePath, order_index: 0 })
        .select()
        .single();
      if (docErr || !doc) throw new Error(`Document record failed: ${docErr?.message ?? 'unknown'}`);

      step = 'recipients insert';
      const recipientRows = recipients.map((r, idx) => ({
        envelope_id: env.id,
        org_id: currentOrg.id,
        name: r.name,
        email: r.email,
        role: r.role,
        order_index: idx,
        token: crypto.randomUUID().replace(/-/g, ''),
      }));
      const { error: recErr } = await supabase.from('sign_recipients').insert(recipientRows);
      if (recErr) throw new Error(`Recipients failed: ${recErr.message}`);

      // Audit log is best-effort — fire-and-forget so it doesn't add a
      // network round-trip before we navigate to the prepare screen.
      step = 'audit log';
      supabase.from('sign_audit_log').insert({
        envelope_id: env.id,
        org_id: currentOrg.id,
        actor_email: user.email,
        action: 'envelope_created',
        metadata: {
          title,
          recipient_count: recipients.length,
          source: fromDocxTemplate ? 'docx_template' : 'manual',
        },
      }).then(({ error }) => { if (error) console.warn('audit log insert failed:', error.message); });

      if (templateState?.templateId) clearTemplateEditorCache(templateState.templateId);

      toast.success('Document created!');
      navigate(`/finance/envelopes/${env.id}/prepare`);
    } catch (err) {
      // "TypeError: Failed to fetch" surfaces from the browser/Electron when
      // the underlying network request never completes — usually corporate
      // VPN/firewall, offline, or a misconfigured Supabase URL. The raw
      // error is opaque to users, so translate it to something actionable.
      const isNetworkErr =
        err instanceof TypeError && /failed to fetch|network|load failed/i.test(err.message);
      const msg = isNetworkErr
        ? `Couldn't reach the server during ${step}. Check your internet connection (and VPN/firewall, if any) and try again. If this keeps happening, share the browser console with the team.`
        : err instanceof Error ? err.message : 'Failed to create document';
      console.error('[envelope-new] create failed', {
        step,
        supabaseUrl: import.meta.env.VITE_SUPABASE_URL,
        hasUser: !!user,
        hasOrg: !!currentOrg,
        err,
      });
      toast.error(msg, isNetworkErr ? { duration: 10000 } : undefined);
    } finally {
      setSaving(false);
      setCreateStage('');
    }
  }

  const inputStyle: React.CSSProperties = {
    background: B.warm,
    border: `1px solid ${B.border}`,
    color: B.text,
  };
  const inputFocusClass = 'outline-none transition-all duration-150';

  // ── Active step for the progress indicator. From the DOCX path we land
  //    directly at step 2 with step 1 already complete.
  const activeStep = step;

  return (
    <div
      className="absolute inset-0 overflow-y-auto px-9 py-8 scrollbar-none"
      style={{ animation: 'fadeUp 0.5s ease-out' }}
    >
      <div className="max-w-[680px] mx-auto flex flex-col gap-5">
        {/* Back */}
        <button
          onClick={() => {
            if (fromDocxTemplate) navigate(-1);
            else if (step === 1) navigate(-1);
            else setStep(1);
          }}
          className="flex items-center gap-2 text-[13px] font-semibold cursor-pointer transition-colors w-fit"
          style={{ color: B.textFade, background: 'transparent', border: 'none' }}
          onMouseEnter={(e) => (e.currentTarget.style.color = B.text)}
          onMouseLeave={(e) => (e.currentTarget.style.color = B.textFade)}
        >
          <ArrowLeft size={14} weight="bold" />
          {fromDocxTemplate ? 'Back to Editor' : step === 1 ? 'Back' : 'Back to Document'}
        </button>

        {/* 3-step progress indicator. Step 3 (Place Fields) is shown here
            but lives on EnvelopePrepare — we surface it so the user knows
            one more step is coming. The DOCX path renders the same indicator
            with step 1 already complete. */}
        <div
          className="flex items-center gap-2 rounded-2xl px-4 py-3"
          style={{ background: '#fff', border: `1px solid ${B.borderCard}`, boxShadow: CARD_SHADOW }}
        >
          {STEPS.map((s, i) => {
            const done = s.num < activeStep || (fromDocxTemplate && s.num === 1);
            const current = s.num === activeStep;
            const StepIcon = s.icon;
            return (
              <div key={s.num} className="flex items-center gap-2 flex-1 min-w-0">
                <div
                  className="w-8 h-8 rounded-full flex items-center justify-center text-[12px] font-bold shrink-0 transition-all"
                  style={{
                    background: done ? A.main : current ? '#fff' : B.warm,
                    color: done ? '#fff' : current ? A.text : B.textFaint,
                    border: current ? `1.5px solid ${A.main}` : done ? 'none' : `1px solid ${B.border}`,
                    boxShadow: current ? `0 0 0 3px ${A.glow}` : 'none',
                  }}
                >
                  {done ? '✓' : <StepIcon size={14} weight={current ? 'fill' : 'bold'} />}
                </div>
                <div className="flex flex-col min-w-0">
                  <span className="text-[10px] font-bold uppercase tracking-wider" style={{ color: B.textFaint }}>
                    Step {s.num}
                  </span>
                  <span
                    className="text-[12.5px] font-bold truncate"
                    style={{ color: current ? B.text : done ? A.text : B.textFade }}
                  >
                    {s.label}
                  </span>
                </div>
                {i < STEPS.length - 1 && (
                  <div className="flex-1 h-px mx-1 hidden sm:block"
                    style={{ background: done ? A.med : B.border }} />
                )}
              </div>
            );
          })}
        </div>

        {step === 1 ? (
          <div
            className="rounded-[18px] p-6 flex flex-col gap-5"
            style={{ background: '#fff', border: `1px solid ${B.borderCard}`, boxShadow: CARD_SHADOW }}
          >
            <div className="flex items-start gap-3">
              <div className="w-10 h-10 rounded-xl flex items-center justify-center shrink-0"
                style={{ background: A.soft, border: `1px solid ${A.med}` }}>
                <EnvelopeSimple size={20} weight="duotone" style={{ color: A.main }} />
              </div>
              <div>
                <h2 className="text-[18px] font-extrabold leading-tight" style={{ color: B.text }}>
                  Upload your document
                </h2>
                <p className="text-[12.5px] mt-0.5" style={{ color: B.textSoft }}>
                  PDF only. We'll prep it for signing in the next step.
                </p>
              </div>
            </div>

            <div>
              <label className="text-[12px] font-bold uppercase tracking-wide" style={{ color: B.textFade }}>
                Document title <span style={{ color: '#a05050' }}>*</span>
              </label>
              <input
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="e.g. Contractor Agreement — June 2025"
                className={`w-full mt-1.5 px-3.5 py-2.5 rounded-xl text-[13px] ${inputFocusClass}`}
                style={inputStyle}
                onFocus={(e) => (e.currentTarget.style.borderColor = A.main)}
                onBlur={(e) => (e.currentTarget.style.borderColor = B.border)}
              />
              {file && !title.trim() && (
                <p className="text-[11.5px] mt-1" style={{ color: B.textFade }}>
                  Tip: we usually pull this from the filename when you upload — feel free to edit.
                </p>
              )}
            </div>

            <div>
              <label className="text-[12px] font-bold uppercase tracking-wide" style={{ color: B.textFade }}>
                Message to recipients <span className="font-normal normal-case text-[11px]" style={{ color: B.textFaint }}>(optional)</span>
              </label>
              <textarea
                value={message}
                onChange={(e) => setMessage(e.target.value)}
                placeholder="Please review and sign this document at your earliest convenience."
                rows={3}
                className={`w-full mt-1.5 px-3.5 py-2.5 rounded-xl text-[13px] resize-none ${inputFocusClass}`}
                style={inputStyle}
                onFocus={(e) => (e.currentTarget.style.borderColor = A.main)}
                onBlur={(e) => (e.currentTarget.style.borderColor = B.border)}
              />
            </div>

            <div>
              <label className="text-[12px] font-bold uppercase tracking-wide" style={{ color: B.textFade }}>
                PDF document <span style={{ color: '#a05050' }}>*</span>
              </label>
              <div
                onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
                onDragLeave={() => setDragging(false)}
                onDrop={onDrop}
                onClick={() => !file && fileInputRef.current?.click()}
                className="mt-1.5 border-2 border-dashed rounded-xl p-8 text-center transition-all duration-200 cursor-pointer"
                style={{
                  borderColor: file ? A.main : dragging ? A.main : B.sand,
                  background: file ? A.soft : dragging ? A.soft : 'transparent',
                }}
              >
                {file ? (
                  <div className="flex items-center justify-center gap-3">
                    <FilePdf size={24} weight="duotone" style={{ color: A.main }} />
                    <div className="text-left">
                      <p className="text-[13px] font-semibold" style={{ color: B.text }}>{file.name}</p>
                      <p className="text-[12px]" style={{ color: B.textFade }}>{(file.size / 1024 / 1024).toFixed(2)} MB</p>
                    </div>
                    <span className="ml-auto">
                      <IconButton label="Remove file" variant="ghost" size="sm"
                        onClick={(e) => { e.stopPropagation(); pickFile(null); }}>
                        <X size={14} weight="bold" />
                      </IconButton>
                    </span>
                  </div>
                ) : (
                  <>
                    <CloudArrowUp size={32} weight="duotone" style={{ color: B.textFaint, margin: '0 auto' }} />
                    <p className="text-[13px] font-semibold mt-2" style={{ color: B.textMid }}>Drag & drop your PDF here</p>
                    <p className="text-[12px] mt-0.5" style={{ color: B.textFaint }}>or click to browse</p>
                  </>
                )}
              </div>
              <input ref={fileInputRef} type="file" accept=".pdf" className="hidden" onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) pickFile(f);
              }} />
            </div>

            {/* "Or start from a template" affordance — secondary path. */}
            <button
              onClick={() => navigate('/finance/templates')}
              className="flex items-center gap-3 px-4 py-3 rounded-xl cursor-pointer transition-colors text-left"
              style={{ background: B.warm, border: `1px dashed ${B.border}` }}
              onMouseEnter={(e) => (e.currentTarget.style.background = B.warmDeep)}
              onMouseLeave={(e) => (e.currentTarget.style.background = B.warm)}
            >
              <div className="w-9 h-9 rounded-lg flex items-center justify-center shrink-0"
                style={{ background: '#fff', border: `1px solid ${B.border}` }}>
                <FileText size={16} weight="duotone" style={{ color: B.textMid }} />
              </div>
              <div className="flex-1 min-w-0">
                <div className="text-[13px] font-bold" style={{ color: B.text }}>Or start from a template</div>
                <div className="text-[11.5px]" style={{ color: B.textFade }}>
                  Reuse an NDA, invoice, lease, and more — pre-filled fields included.
                </div>
              </div>
              <ArrowRight size={14} weight="bold" style={{ color: B.textFade }} />
            </button>

            <Button
              disabled={!canProceedStep1()}
              onClick={() => setStep(2)}
              variant="primary"
              fullWidth
              trailingIcon={<ArrowRight size={14} weight="bold" />}
            >
              Continue to Recipients
            </Button>
            {!canProceedStep1() && (
              <p className="text-[11.5px] -mt-3 text-center" style={{ color: B.textFade }}>
                {!title.trim() ? 'Add a title to continue.' : 'Upload a PDF to continue.'}
              </p>
            )}
          </div>
        ) : (
          <div
            className="rounded-[18px] p-6 flex flex-col gap-5"
            style={{ background: '#fff', border: `1px solid ${B.borderCard}`, boxShadow: CARD_SHADOW }}
          >
            <div className="flex items-start gap-3">
              <div className="w-10 h-10 rounded-xl flex items-center justify-center shrink-0"
                style={{ background: A.soft, border: `1px solid ${A.med}` }}>
                <UsersThree size={20} weight="duotone" style={{ color: A.main }} />
              </div>
              <div>
                <h2 className="text-[18px] font-extrabold leading-tight" style={{ color: B.text }}>
                  Who needs to sign?
                </h2>
                <p className="text-[12.5px] mt-0.5" style={{ color: B.textSoft }}>
                  All signers receive the document at the same time (parallel signing).
                </p>
              </div>
            </div>

            <div className="flex flex-col gap-2.5">
              {recipients.map((r, idx) => {
                const t = touched[r.id] ?? {};
                const emailInvalid = t.email && r.email.trim().length > 0 && !isValidEmail(r.email);
                return (
                  <div
                    key={r.id}
                    className="rounded-xl p-3 flex flex-col gap-2"
                    style={{ background: B.warm, border: `1px solid ${B.border}` }}
                  >
                    <div className="flex items-center gap-2">
                      <span
                        className="inline-flex items-center justify-center w-6 h-6 rounded-full text-[11px] font-bold shrink-0"
                        style={{ background: A.soft, color: A.text, border: `1px solid ${A.med}` }}
                      >
                        {idx + 1}
                      </span>
                      <input
                        type="text"
                        placeholder="Full name"
                        value={r.name}
                        list={contacts.length ? 'esign-contact-names' : undefined}
                        onChange={(e) => handleNameChange(r.id, e.target.value)}
                        onBlur={() => markTouched(r.id, 'name')}
                        className={`flex-1 px-3 py-2 rounded-lg text-[13px] ${inputFocusClass}`}
                        style={{ ...inputStyle, background: '#fff' }}
                        onFocus={(e) => (e.currentTarget.style.borderColor = A.main)}
                      />
                      <input
                        type="email"
                        placeholder="Email address"
                        value={r.email}
                        list={contacts.length ? 'esign-contact-emails' : undefined}
                        onChange={(e) => handleEmailChange(r.id, e.target.value)}
                        onBlur={() => markTouched(r.id, 'email')}
                        className={`flex-1 px-3 py-2 rounded-lg text-[13px] ${inputFocusClass}`}
                        style={{
                          ...inputStyle,
                          background: '#fff',
                          borderColor: emailInvalid ? '#a05050' : B.border,
                        }}
                        onFocus={(e) => (e.currentTarget.style.borderColor = A.main)}
                      />
                      <select
                        value={r.role}
                        onChange={(e) => updateRecipient(r.id, 'role', e.target.value)}
                        className="px-2 py-2 rounded-lg text-[12px] font-bold cursor-pointer outline-none"
                        style={{ background: '#fff', border: `1px solid ${B.border}`, color: B.textMid }}
                      >
                        <option value="signer">Signer</option>
                        <option value="cc">CC (copy)</option>
                      </select>
                      {recipients.length > 1 ? (
                        <IconButton label="Remove recipient" variant="danger" size="sm"
                          onClick={() => removeRecipient(r.id)}>
                          <Trash size={14} weight="bold" />
                        </IconButton>
                      ) : (
                        <span className="w-7" />
                      )}
                    </div>
                    {emailInvalid && (
                      <p className="text-[11.5px] pl-8" style={{ color: '#a05050' }}>
                        That email doesn't look right.
                      </p>
                    )}
                  </div>
                );
              })}
            </div>

            {/* Contact suggestions — mirror the Email tool so senders can pick
                an existing contact instead of retyping name + email. */}
            {contacts.length > 0 && (
              <>
                <datalist id="esign-contact-names">
                  {contacts.filter(c => c.name).map((c, i) => (
                    <option key={`n${i}`} value={c.name} />
                  ))}
                </datalist>
                <datalist id="esign-contact-emails">
                  {contacts.map((c, i) => (
                    <option key={`e${i}`} value={c.email}>{c.name}</option>
                  ))}
                </datalist>
              </>
            )}

            <button
              onClick={addRecipient}
              className="w-full flex items-center justify-center gap-2 py-2.5 rounded-xl text-[13px] font-medium cursor-pointer transition-colors border-2 border-dashed"
              style={{ color: B.textSoft, borderColor: B.sand }}
              onMouseEnter={(e) => (e.currentTarget.style.borderColor = B.textFade)}
              onMouseLeave={(e) => (e.currentTarget.style.borderColor = B.sand)}
            >
              <Plus size={14} weight="bold" /> Add another recipient
            </button>

            <Button
              disabled={!canProceedStep2() || saving}
              onClick={handleCreate}
              variant="primary"
              fullWidth
              leadingIcon={saving ? <CircleNotch size={14} weight="bold" className="animate-spin" /> : undefined}
              trailingIcon={!saving ? <ArrowRight size={14} weight="bold" /> : undefined}
            >
              {saving ? (createStage || 'Creating…') : 'Continue to Place Fields'}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
