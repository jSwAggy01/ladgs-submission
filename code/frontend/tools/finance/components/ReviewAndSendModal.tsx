import { useEffect, useMemo, useRef, useState } from 'react';
import { CaretDown, CaretRight, PaperPlaneTilt, CircleNotch, X } from '@phosphor-icons/react';
import { B, A } from '@/theme/hybrid';
import { Button } from './ui/Button';
import { ModalPortal } from './ui/ModalPortal';
import { RECIPIENT_COLORS } from '../constants';

interface RecipientSummary {
  id: string;
  name: string;
  email: string;
  role: string;
}

export interface ReviewAndSendValues {
  invite_subject: string;
  message: string | null;
  completion_subject: string;
  // Optional custom intro paragraph that replaces the canned
  // "X has sent you Y for your signature" line in the invite/reminder
  // email body. null = use the system default.
  body_text: string | null;
}

interface Props {
  open: boolean;
  envelopeTitle: string;
  senderName: string;
  recipients: RecipientSummary[];
  initialInviteSubject: string | null;
  initialMessage: string | null;
  initialCompletionSubject: string | null;
  initialBodyText: string | null;
  sending: boolean;
  onCancel: () => void;
  onSend: (values: ReviewAndSendValues) => void;
}

// Header-injection guard: refuse newlines / control characters in subject
// inputs. Emails encode the Subject as a header value and most clients
// sanitize, but we keep this client-side as a belt-and-braces measure.
function sanitizeSubject(s: string): string {
  return s.replace(/[\r\n\t\x00-\x1f\x7f]/g, ' ').slice(0, 200);
}

function defaultInviteSubject(senderName: string, title: string): string {
  return `${senderName} sent you "${title}" to sign`;
}

function defaultCompletionSubject(title: string): string {
  return `✓ "${title}" has been fully signed`;
}

function defaultBodyPlaceholder(senderName: string, title: string): string {
  // Mirror the canned line the email uses by default so the sender sees
  // what they're overriding when they fill in a custom intro.
  return `${senderName} has sent you "${title}" for your signature.`;
}

// Body text gets a permissive sanitizer — keeps newlines (paragraphs work
// in email bodies) but strips control characters and caps length at 500.
function sanitizeBody(s: string): string {
  return s.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').slice(0, 500);
}

export function ReviewAndSendModal({
  open, envelopeTitle, senderName, recipients,
  initialInviteSubject, initialMessage, initialCompletionSubject, initialBodyText,
  sending, onCancel, onSend,
}: Props) {
  const inviteFallback = useMemo(
    () => defaultInviteSubject(senderName, envelopeTitle),
    [senderName, envelopeTitle],
  );
  const completionFallback = useMemo(
    () => defaultCompletionSubject(envelopeTitle),
    [envelopeTitle],
  );
  const bodyPlaceholder = useMemo(
    () => defaultBodyPlaceholder(senderName, envelopeTitle),
    [senderName, envelopeTitle],
  );

  const [inviteSubject, setInviteSubject] = useState<string>(initialInviteSubject ?? inviteFallback);
  const [message, setMessage] = useState<string>(initialMessage ?? '');
  const [bodyText, setBodyText] = useState<string>(initialBodyText ?? '');
  const [completionSubject, setCompletionSubject] = useState<string>(initialCompletionSubject ?? completionFallback);
  const [advancedOpen, setAdvancedOpen] = useState<boolean>(!!initialCompletionSubject || !!initialBodyText);

  // Reset whenever the modal opens — defaults track the live envelope title
  // / sender name if the user renames before re-opening.
  useEffect(() => {
    if (!open) return;
    setInviteSubject(initialInviteSubject ?? inviteFallback);
    setMessage(initialMessage ?? '');
    setBodyText(initialBodyText ?? '');
    setCompletionSubject(initialCompletionSubject ?? completionFallback);
    setAdvancedOpen(!!initialCompletionSubject || !!initialBodyText);
  }, [open, initialInviteSubject, initialMessage, initialCompletionSubject, initialBodyText, inviteFallback, completionFallback]);

  useEffect(() => {
    if (!open) return;
    function onKey(e: KeyboardEvent) { if (e.key === 'Escape' && !sending) onCancel(); }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, sending, onCancel]);

  // Dismiss only when BOTH mousedown and mouseup land on the backdrop. This
  // stops the modal from closing when the user selects text inside an input
  // (mousedown inside) and accidentally releases the cursor past the modal
  // edge (mouseup outside). MUST be declared before the conditional return
  // so the hook order stays stable across the open/closed states (React's
  // "Rendered more hooks than during the previous render" rule).
  const downOnBackdropRef = useRef(false);

  if (!open) return null;

  const signers = recipients.filter(r => r.role === 'signer');
  const ccs = recipients.filter(r => r.role === 'cc');
  const trimmedSubject = sanitizeSubject(inviteSubject).trim();
  const trimmedCompletion = sanitizeSubject(completionSubject).trim();
  const canSend = !sending && signers.length > 0 && trimmedSubject.length > 0 && trimmedCompletion.length > 0;

  function handleSend() {
    if (!canSend) return;
    // Persist null when the user left the field at the default — keeps the
    // DB clean and lets the system upgrade defaults in the future without
    // every old envelope sticking to its captured copy.
    const inviteOut = trimmedSubject === inviteFallback ? null : trimmedSubject;
    const completionOut = trimmedCompletion === completionFallback ? null : trimmedCompletion;
    const trimmedBody = sanitizeBody(bodyText).trim();
    onSend({
      invite_subject: inviteOut ?? trimmedSubject,
      message: message.trim() ? message.trim() : null,
      completion_subject: completionOut ?? trimmedCompletion,
      body_text: trimmedBody ? trimmedBody : null,
    });
  }

  return (
    <ModalPortal>
    <div
      className="absolute inset-0 z-50 flex items-center justify-center p-4"
      style={{ background: 'rgba(0,0,0,0.45)', animation: 'fadeIn 0.15s ease-out' }}
      onMouseDown={(e) => { downOnBackdropRef.current = e.target === e.currentTarget; }}
      onMouseUp={(e) => {
        const down = downOnBackdropRef.current;
        downOnBackdropRef.current = false;
        if (!sending && down && e.target === e.currentTarget) onCancel();
      }}
    >
      <div
        className="rounded-2xl max-w-xl w-full flex flex-col"
        style={{ background: '#fff', animation: 'fadeInScale 0.18s ease-out', maxHeight: 'calc(100vh - 64px)' }}
        onMouseDown={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start justify-between px-6 pt-5 pb-3 shrink-0">
          <div>
            <h3 className="text-[16px] font-bold" style={{ color: B.text }}>Review &amp; Send</h3>
            <p className="text-[12.5px] mt-0.5" style={{ color: B.textFade }}>
              Confirm recipients and the email they&rsquo;ll receive.
            </p>
          </div>
          <button
            onClick={() => !sending && onCancel()}
            className="p-1 -mr-1 -mt-1 rounded transition-colors cursor-pointer"
            style={{ color: B.textFade }}
            onMouseEnter={e => (e.currentTarget.style.background = 'rgba(0,0,0,0.05)')}
            onMouseLeave={e => (e.currentTarget.style.background = 'transparent')}
            aria-label="Close"
          >
            <X size={16} weight="bold" />
          </button>
        </div>

        {/* Body */}
        <div className="px-6 py-2 flex flex-col gap-5 overflow-y-auto">
          {/* Recipients */}
          <section>
            <p className="text-[11px] font-bold uppercase tracking-wider mb-2" style={{ color: B.textFade }}>
              Recipients ({signers.length} signer{signers.length !== 1 ? 's' : ''}{ccs.length > 0 ? ` · ${ccs.length} CC` : ''})
            </p>
            <div className="flex flex-wrap gap-1.5">
              {signers.map((r, idx) => (
                <div
                  key={r.id}
                  className="flex items-center gap-1.5 pl-1.5 pr-2 py-1 rounded-full text-[12px]"
                  style={{ background: B.warm, border: `1px solid ${B.border}`, color: B.textMid }}
                  title={r.email}
                >
                  <span
                    className="w-2 h-2 rounded-full shrink-0"
                    style={{ backgroundColor: RECIPIENT_COLORS[idx % RECIPIENT_COLORS.length] }}
                  />
                  <span className="font-semibold" style={{ color: B.text }}>{r.name}</span>
                  <span style={{ color: B.textFade }}>· {r.email}</span>
                </div>
              ))}
              {ccs.map(r => (
                <div
                  key={r.id}
                  className="flex items-center gap-1.5 px-2 py-1 rounded-full text-[12px]"
                  style={{ background: 'transparent', border: `1px dashed ${B.border}`, color: B.textFade }}
                  title={r.email}
                >
                  <span className="text-[10px] font-bold uppercase tracking-wider">CC</span>
                  <span>{r.name}</span>
                </div>
              ))}
            </div>
          </section>

          {/* Invite subject */}
          <section>
            <label className="text-[11px] font-bold uppercase tracking-wider block mb-1.5" style={{ color: B.textFade }}>
              Invite subject
            </label>
            <input
              type="text"
              value={inviteSubject}
              onChange={e => setInviteSubject(sanitizeSubject(e.target.value))}
              maxLength={200}
              placeholder={inviteFallback}
              disabled={sending}
              className="w-full text-[13px] rounded-lg px-3 py-2 outline-none transition-colors"
              style={{
                background: '#fafaf9',
                border: `1px solid ${B.border}`,
                color: B.text,
              }}
              onFocus={e => (e.currentTarget.style.borderColor = A.main)}
              onBlur={e => (e.currentTarget.style.borderColor = B.border)}
            />
            <p className="text-[11px] mt-1" style={{ color: B.textFade }}>
              Shown in each recipient&rsquo;s inbox as the email subject line.
            </p>
          </section>

          {/* Message */}
          <section>
            <label className="text-[11px] font-bold uppercase tracking-wider block mb-1.5" style={{ color: B.textFade }}>
              Message <span className="font-normal normal-case tracking-normal" style={{ color: B.textFaint }}>(optional)</span>
            </label>
            <textarea
              value={message}
              onChange={e => setMessage(e.target.value.slice(0, 1000))}
              placeholder="Add a short note for your recipients — context, deadline, who to contact with questions."
              disabled={sending}
              rows={3}
              className="w-full text-[13px] rounded-lg px-3 py-2 outline-none transition-colors resize-none"
              style={{
                background: '#fafaf9',
                border: `1px solid ${B.border}`,
                color: B.text,
                lineHeight: 1.5,
              }}
              onFocus={e => (e.currentTarget.style.borderColor = A.main)}
              onBlur={e => (e.currentTarget.style.borderColor = B.border)}
            />
            <p className="text-[11px] mt-1 flex justify-between" style={{ color: B.textFade }}>
              <span>Appears as an italic quote in the invite body.</span>
              <span>{message.length} / 1000</span>
            </p>
          </section>

          {/* Advanced */}
          <section>
            <button
              type="button"
              onClick={() => setAdvancedOpen(o => !o)}
              className="flex items-center gap-1.5 text-[12px] font-semibold cursor-pointer rounded transition-colors px-1 py-0.5 -ml-1"
              style={{ color: B.textMid }}
              onMouseEnter={e => (e.currentTarget.style.color = B.text)}
              onMouseLeave={e => (e.currentTarget.style.color = B.textMid)}
            >
              {advancedOpen ? <CaretDown size={11} weight="bold" /> : <CaretRight size={11} weight="bold" />}
              Advanced
            </button>
            {advancedOpen && (
              <div className="mt-3 flex flex-col gap-4">
                <div>
                  <label className="text-[11px] font-bold uppercase tracking-wider block mb-1.5" style={{ color: B.textFade }}>
                    Custom intro <span className="font-normal normal-case tracking-normal" style={{ color: B.textFaint }}>(optional)</span>
                  </label>
                  <textarea
                    value={bodyText}
                    onChange={e => setBodyText(sanitizeBody(e.target.value))}
                    maxLength={500}
                    placeholder={bodyPlaceholder}
                    disabled={sending}
                    rows={3}
                    className="w-full text-[13px] rounded-lg px-3 py-2 outline-none transition-colors resize-none"
                    style={{
                      background: '#fafaf9',
                      border: `1px solid ${B.border}`,
                      color: B.text,
                      lineHeight: 1.5,
                    }}
                    onFocus={e => (e.currentTarget.style.borderColor = A.main)}
                    onBlur={e => (e.currentTarget.style.borderColor = B.border)}
                  />
                  <p className="text-[11px] mt-1 flex justify-between" style={{ color: B.textFade }}>
                    <span>Replaces the default body line above the message.</span>
                    <span>{bodyText.length} / 500</span>
                  </p>
                </div>
                <div>
                  <label className="text-[11px] font-bold uppercase tracking-wider block mb-1.5" style={{ color: B.textFade }}>
                    Completion email subject
                  </label>
                  <input
                    type="text"
                    value={completionSubject}
                    onChange={e => setCompletionSubject(sanitizeSubject(e.target.value))}
                    maxLength={200}
                    placeholder={completionFallback}
                    disabled={sending}
                    className="w-full text-[13px] rounded-lg px-3 py-2 outline-none transition-colors"
                    style={{
                      background: '#fafaf9',
                      border: `1px solid ${B.border}`,
                      color: B.text,
                    }}
                    onFocus={e => (e.currentTarget.style.borderColor = A.main)}
                    onBlur={e => (e.currentTarget.style.borderColor = B.border)}
                  />
                  <p className="text-[11px] mt-1" style={{ color: B.textFade }}>
                    Sent to you and the signers once everyone has signed.
                  </p>
                </div>
              </div>
            )}
          </section>
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 px-6 pt-3 pb-5 shrink-0" style={{ borderTop: `1px solid ${B.border}`, marginTop: 8 }}>
          <Button onClick={onCancel} variant="secondary" size="sm" disabled={sending}>Cancel</Button>
          <Button
            onClick={handleSend}
            variant="primary"
            size="md"
            disabled={!canSend}
            leadingIcon={sending
              ? <CircleNotch size={14} weight="bold" className="animate-spin" />
              : <PaperPlaneTilt size={14} weight="bold" />}
          >
            {sending ? 'Sending…' : `Send to ${signers.length} signer${signers.length !== 1 ? 's' : ''}`}
          </Button>
        </div>
      </div>
    </div>
    </ModalPortal>
  );
}
